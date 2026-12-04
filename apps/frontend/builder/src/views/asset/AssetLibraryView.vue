<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  ALLOWED_UPLOAD_EXTENSIONS,
  MAX_UPLOAD_SIZE,
  ModelAssetType,
  type ModelAssetItem,
  type ModelAssetQuery,
} from '@dt/shared-types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseSelect from '@/components/ui/BaseSelect.vue';
import BaseTable, { type TableColumn } from '@/components/ui/BaseTable.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import SpinnerBox from '@/components/ui/SpinnerBox.vue';
import IconBase from '@/components/ui/IconBase.vue';
import BaseTooltip from '@/components/ui/BaseTooltip.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import ModelPreviewer from '@/components/ModelPreviewer.vue';
import { inspectLocalFile, previewSessionBusy } from '@/components/model-preview-session';
import { useToast } from '@/composables/useToast';
import { useConfirm } from '@/composables/useConfirm';
import { useDebounce } from '@/composables/useDebounce';
import { usePagination } from '@/composables/usePagination';
import {
  completeMultipartApi,
  deleteModelAssetApi,
  getModelAssetsApi,
  updateModelAssetApi,
  initMultipartApi,
  uploadChunkApi,
  uploadFileApi,
} from '@/services/api/file';
import { formatDateTime, formatFileSize } from '@/utils/format';
import type { ModelPreviewSourceResult } from '@dt/rendering-engine';
import {
  guessAssetType,
  isGlbOrGltf,
  isTilesAsset,
  registerUploadedModel,
  shouldParseBeforeRegister,
  toStoredBoundingBox,
  uploadPngBlob,
} from './model-asset-flow';

const toast = useToast();
const { confirm } = useConfirm();
const { page, limit, total, onChangePage, onChangeLimit } = usePagination({ limit: 20 });

const loading = ref(false);
const error = ref<string | null>(null);
const list = ref<ModelAssetItem[]>([]);
const filterType = ref('');
const keyword = ref('');
const viewMode = ref<'card' | 'list'>('card');
let requestSeq = 0;

/** 超过该大小走分片上传 */
const CHUNK_THRESHOLD = 10 * 1024 * 1024;
/** 默认分片大小 5MB */
const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;

const typeOptions = [
  { label: '全部类型', value: '' },
  { label: 'GLTF', value: ModelAssetType.GLTF },
  { label: 'GLB', value: ModelAssetType.GLB },
  { label: 'FBX', value: ModelAssetType.FBX },
  { label: 'OBJ', value: ModelAssetType.OBJ },
  { label: '3D Tiles', value: ModelAssetType.TILES_3D },
];

const columns: TableColumn[] = [
  { key: 'thumbnail', title: '缩略图', width: 72, align: 'center' },
  { key: 'assetName', title: '资产名称' },
  { key: 'assetType', title: '类型', width: 110, align: 'center' },
  { key: 'polygonCount', title: '面数', width: 110, align: 'right' },
  { key: 'url', title: '访问地址' },
  { key: 'createdAt', title: '上传时间', width: 170 },
  { key: 'actions', title: '操作', width: 90, align: 'center' },
];

const { run: runSearch } = useDebounce(() => {
  page.value = 1;
  void fetchList();
}, 350);

function onSearch(value: string): void {
  keyword.value = value;
  runSearch();
}

function assetTypeLabel(type: string): string {
  return type === ModelAssetType.TILES_3D ? '3D Tiles' : type;
}

function formatPolygon(count: number | null | undefined): string {
  return count == null ? '-' : count.toLocaleString();
}

async function fetchList(): Promise<void> {
  const seq = ++requestSeq;
  loading.value = true;
  error.value = null;
  try {
    const params: ModelAssetQuery = {
      page: page.value,
      limit: limit.value,
      keyword: keyword.value.trim() || undefined,
      assetType: filterType.value || undefined,
    };
    const res = await getModelAssetsApi(params);
    if (seq !== requestSeq) return;
    list.value = res.dataList;
    total.value = res.total;
  } catch (e) {
    if (seq !== requestSeq) return;
    error.value = e instanceof Error ? e.message : '加载资产失败';
    list.value = [];
    total.value = 0;
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

/* ------------------------------ 上传 ------------------------------ */

interface UploadTask {
  name: string;
  size: number;
  percent: number;
  status: 'uploading' | 'success' | 'error' | 'instant';
  message?: string;
  parseNote?: string;
  thumbNote?: string;
  registerError?: string;
}
const tasks = ref<UploadTask[]>([]);
const dragging = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

/** 文件后缀白名单校验 */
function validateFile(file: File): string | null {
  const lower = file.name.toLowerCase();
  const ok = ALLOWED_UPLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext));
  if (!ok) {
    return `不支持的文件类型，仅允许：${ALLOWED_UPLOAD_EXTENSIONS.join('、')}`;
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    return `文件超过 ${formatFileSize(MAX_UPLOAD_SIZE)} 上限`;
  }
  return null;
}

/**
 * 极简 md5：仅用于秒传与完整性校验的弱指纹。
 * 说明：浏览器端无原生 md5，这里用「名称+大小+修改时间+采样字节」组合出稳定串，
 * 生产环境可替换为 spark-md5 做真实摘要。
 */
async function fingerprint(file: File): Promise<string> {
  const head = await file.slice(0, 64 * 1024).arrayBuffer();
  const tail = await file.slice(Math.max(0, file.size - 64 * 1024)).arrayBuffer();
  const raw = `${file.name}|${file.size}|${file.lastModified}|${head.byteLength}|${tail.byteLength}`;
  const bytes = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 直传、分片、秒传汇合：解析和缩略图失败都不阻断登记。 */
async function registerAsset(
  file: File,
  fileId: string,
  url: string,
  task: UploadTask,
): Promise<void> {
  if (guessAssetType(file.name) === 'OTHER') return;
  let polygonCount: number | undefined;
  let textureCount: number | undefined;
  let boundingBox: ReturnType<typeof toStoredBoundingBox> | undefined;
  let thumbnailUrl: string | undefined;
  if (shouldParseBeforeRegister(file.name, file.size)) {
    if (previewSessionBusy()) {
      task.parseNote = '预览窗占用中，已跳过解析，可稍后生成预览';
    } else {
      try {
        const inspected = await inspectLocalFile(file);
        polygonCount = inspected.meta.polygonCount;
        textureCount = inspected.meta.textureCount;
        boundingBox = toStoredBoundingBox(inspected.meta);
        try {
          thumbnailUrl = await uploadPngBlob(
            inspected.png,
            `${file.name.replace(/\.[^.]+$/, '')}.png`,
          );
        } catch (error) {
          task.thumbNote = error instanceof Error ? error.message : '缩略图上传失败';
        }
      } catch (error) {
        task.parseNote = error instanceof Error ? error.message : '模型解析失败，已跳过';
      }
    }
  } else if (isGlbOrGltf(file.name)) {
    task.parseNote = '超过 30MB，已跳过上传前解析，可稍后生成预览';
  }
  const registered = await registerUploadedModel({
    fileName: file.name,
    fileId,
    url,
    polygonCount,
    textureCount,
    boundingBox,
    thumbnailUrl,
  });
  if (!registered.ok) task.registerError = registered.message;
}

/** 小文件直传 */
async function uploadDirect(file: File, md5: string, task: UploadTask): Promise<void> {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('md5', md5);
  const item = await uploadFileApi(fd, (p) => {
    task.percent = p;
  });
  task.status = 'success';
  task.percent = 100;
  await registerAsset(file, item.id, item.url, task);
}

/** 大文件分片上传（支持断点续传：跳过已上传分片） */
async function uploadByChunk(file: File, md5: string, task: UploadTask): Promise<void> {
  const init = await initMultipartApi({
    fileName: file.name,
    fileSize: file.size,
    md5,
    chunkSize: DEFAULT_CHUNK_SIZE,
  });

  if (init.existed) {
    task.status = 'instant';
    task.percent = 100;
    task.message = '秒传完成';
    await registerAsset(file, init.existed.id, init.existed.url, task);
    return;
  }

  const done = new Set(init.uploadedChunks);
  for (let i = 0; i < init.totalChunks; i += 1) {
    if (done.has(i)) {
      task.percent = Math.round(((i + 1) / init.totalChunks) * 100);
      continue;
    }
    const start = i * init.chunkSize;
    const blob = file.slice(start, Math.min(start + init.chunkSize, file.size));
    const fd = new FormData();
    fd.append('chunk', blob, file.name);
    fd.append('uploadId', init.uploadId);
    fd.append('index', String(i));
    await uploadChunkApi(fd);
    task.percent = Math.round(((i + 1) / init.totalChunks) * 100);
  }

  const fileItem = await completeMultipartApi({
    uploadId: init.uploadId,
    fileName: file.name,
    md5,
    totalChunks: init.totalChunks,
  });
  task.status = 'success';
  task.percent = 100;
  await registerAsset(file, fileItem.id, fileItem.url, task);
}

async function handleFiles(files: FileList | null): Promise<void> {
  if (!files || files.length === 0) return;
  for (const file of Array.from(files)) {
    const invalid = validateFile(file);
    if (invalid) {
      toast.error(`${file.name}：${invalid}`);
      continue;
    }
    const task: UploadTask = {
      name: file.name,
      size: file.size,
      percent: 0,
      status: 'uploading',
    };
    tasks.value.unshift(task);
    try {
      const md5 = await fingerprint(file);
      if (file.size > CHUNK_THRESHOLD) {
        await uploadByChunk(file, md5, task);
      } else {
        await uploadDirect(file, md5, task);
      }
      if (task.registerError) {
        toast.success(`${file.name} 文件已上传`);
        toast.error(`资产登记失败：${task.registerError}`);
      } else {
        toast.success(`${file.name} 上传成功`);
      }
    } catch (e) {
      task.status = 'error';
      task.message = e instanceof Error ? e.message : '上传失败';
      toast.error(`${file.name} 上传失败：${task.message}`);
    }
  }
  await fetchList();
}

function onPickFile(e: Event): void {
  const target = e.target as HTMLInputElement;
  void handleFiles(target.files);
  target.value = '';
}

function onDrop(e: DragEvent): void {
  dragging.value = false;
  void handleFiles(e.dataTransfer?.files ?? null);
}

async function onDelete(row: ModelAssetItem): Promise<void> {
  const ok = await confirm({
    title: '删除资产',
    message: `确定删除资产「${row.assetName}」吗？关联的底层文件将一并移除。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await deleteModelAssetApi(row.id);
    toast.success('资产已删除');
    await fetchList();
  } catch (e) {
    toast.error(e instanceof Error ? e.message : '删除失败');
  }
}

const showEmpty = computed(() => !loading.value && list.value.length === 0);
const activeTasks = computed(() => tasks.value.slice(0, 6));
const previewAsset = ref<ModelAssetItem | null>(null);
const previewRef = ref<{
  captureThumbnail: () => Promise<Blob>;
  getMeta: () => ModelPreviewSourceResult | null;
} | null>(null);
const writingPreview = ref(false);

function openPreview(asset: ModelAssetItem): void {
  previewAsset.value = asset;
}

function closePreview(): void {
  previewAsset.value = null;
}

async function writePreview(): Promise<void> {
  const asset = previewAsset.value;
  const preview = previewRef.value;
  if (!asset || !preview || isTilesAsset(asset.assetType)) return;
  writingPreview.value = true;
  let thumbNote = '';
  try {
    const ready = preview.getMeta();
    if (!ready) throw new Error('模型尚未就绪，不能写入');
    const png = await preview.captureThumbnail();
    let thumbnailUrl: string | undefined;
    try {
      thumbnailUrl = await uploadPngBlob(png, `${asset.assetName}.png`);
    } catch (error) {
      thumbNote = error instanceof Error ? error.message : '缩略图上传失败';
    }
    await updateModelAssetApi(asset.id, {
      polygonCount: ready.polygonCount,
      textureCount: ready.textureCount,
      boundingBox: toStoredBoundingBox(ready),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
    });
    if (thumbNote) toast.warning(`面数和包围盒已写入，缩略图失败：${thumbNote}`);
    else toast.success('预览已写入资产');
    await fetchList();
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '写入预览失败');
  } finally {
    writingPreview.value = false;
  }
}

onMounted(() => {
  void fetchList();
});
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div>
        <h2 class="page-title">资产库</h2>
        <p class="page-desc">管理 3D 模型、贴图与 3D Tiles 等渲染资产</p>
      </div>
      <BaseButton type="primary" icon="upload" @click="fileInput?.click()">上传资产</BaseButton>
    </header>

    <input
      ref="fileInput"
      type="file"
      multiple
      class="hidden-input"
      :accept="ALLOWED_UPLOAD_EXTENSIONS.join(',')"
      @change="onPickFile"
    />

    <!-- 拖拽上传区 -->
    <div
      class="dropzone"
      :class="{ dragging }"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
      @click="fileInput?.click()"
    >
      <IconBase name="upload" :size="26" />
      <p class="drop-title">拖拽文件到此处，或点击选择文件</p>
      <p class="drop-hint">
        支持 {{ ALLOWED_UPLOAD_EXTENSIONS.length }} 种格式，单文件最大
        {{ formatFileSize(MAX_UPLOAD_SIZE) }}； 超过
        {{ formatFileSize(CHUNK_THRESHOLD) }} 自动启用分片上传与断点续传
      </p>
    </div>

    <!-- 上传队列 -->
    <ul v-if="activeTasks.length > 0" class="task-list">
      <li v-for="(t, i) in activeTasks" :key="`${t.name}-${i}`" class="task-item">
        <div class="task-head">
          <span class="task-name" :title="t.name">{{ t.name }}</span>
          <span class="task-size">{{ formatFileSize(t.size) }}</span>
          <span class="task-status" :class="t.status">
            {{
              t.status === 'uploading'
                ? `${t.percent}%`
                : t.status === 'instant'
                  ? '秒传'
                  : t.status === 'success'
                    ? '完成'
                    : '失败'
            }}
          </span>
        </div>
        <div class="progress">
          <div class="progress-bar" :class="t.status" :style="{ width: `${t.percent}%` }" />
        </div>
        <p v-if="t.message" class="task-msg">{{ t.message }}</p>
        <p v-if="t.parseNote" class="task-note">{{ t.parseNote }}</p>
        <p v-if="t.thumbNote" class="task-note">缩略图：{{ t.thumbNote }}</p>
        <p v-if="t.registerError" class="task-msg">登记失败：{{ t.registerError }}</p>
      </li>
    </ul>

    <div class="toolbar">
      <div class="search-input">
        <BaseInput
          :model-value="keyword"
          placeholder="搜索资产名称"
          size="sm"
          clearable
          @update:model-value="onSearch"
        />
      </div>
      <div class="w-44">
        <BaseSelect
          :model-value="filterType"
          :options="typeOptions"
          @update:model-value="
            (v) => {
              filterType = String(v ?? '');
              page = 1;
              void fetchList();
            }
          "
        />
      </div>
      <div class="view-switch" role="group" aria-label="资产展示方式">
        <button
          type="button"
          class="view-btn"
          :class="{ active: viewMode === 'card' }"
          :aria-pressed="viewMode === 'card'"
          @click="viewMode = 'card'"
        >
          卡片
        </button>
        <button
          type="button"
          class="view-btn"
          :class="{ active: viewMode === 'list' }"
          :aria-pressed="viewMode === 'list'"
          @click="viewMode = 'list'"
        >
          列表
        </button>
      </div>
      <div class="flex-1" />
      <BaseButton icon="refresh" @click="void fetchList()">刷新</BaseButton>
    </div>

    <div v-if="error" class="state-box">
      <EmptyState text="加载失败" :description="error" />
      <BaseButton class="mt-3" type="primary" @click="void fetchList()">重试</BaseButton>
    </div>

    <div v-else-if="viewMode === 'card'" class="card-wrap">
      <div v-if="loading && list.length === 0" class="state-box">
        <SpinnerBox text="正在加载资产" />
      </div>
      <EmptyState
        v-else-if="showEmpty"
        text="暂无模型资产"
        description="上传 GLTF / GLB / FBX 等模型文件后即可在编辑器中引用"
      />
      <div v-else class="card-grid">
        <article v-for="item in list" :key="item.id" class="asset-card">
          <div class="card-thumb">
            <img
              v-if="item.thumbnailUrl"
              :src="item.thumbnailUrl"
              :alt="`${item.assetName} 缩略图`"
            />
            <span v-else class="thumb-ph">
              <IconBase name="cube" :size="22" />
              无预览
            </span>
          </div>
          <div class="card-body">
            <div class="card-title" :title="item.assetName">{{ item.assetName }}</div>
            <div class="card-meta">
              <span class="type-tag">{{ assetTypeLabel(item.assetType) }}</span>
              <span>面数 {{ formatPolygon(item.polygonCount) }}</span>
            </div>
            <div class="card-foot">
              <span>{{ formatDateTime(item.createdAt) }}</span>
              <span class="card-actions">
                <button class="text-btn" type="button" @click="openPreview(item)">预览</button>
                <button
                  class="icon-btn danger"
                  type="button"
                  title="删除"
                  @click="void onDelete(item)"
                >
                  <IconBase name="trash" :size="15" />
                </button>
              </span>
            </div>
          </div>
        </article>
      </div>
      <div v-if="total > 0" class="mt-4 flex justify-end">
        <BasePagination
          :page="page"
          :limit="limit"
          :total="total"
          @update:page="
            (v) => {
              onChangePage(v);
              void fetchList();
            }
          "
          @update:limit="
            (v) => {
              onChangeLimit(v);
              void fetchList();
            }
          "
        />
      </div>
    </div>

    <div v-else class="table-wrap">
      <BaseTable :columns="columns" :data="list" :loading="loading" row-key="id">
        <template #cell-thumbnail="{ row }">
          <img
            v-if="(row as ModelAssetItem).thumbnailUrl"
            class="list-thumb"
            :src="(row as ModelAssetItem).thumbnailUrl!"
            alt=""
          />
          <span v-else class="list-thumb ph">无</span>
        </template>
        <template #cell-assetName="{ row }">
          <div class="cell-name">
            <IconBase name="cube" :size="15" />
            <span :title="(row as ModelAssetItem).assetName">
              {{ (row as ModelAssetItem).assetName }}
            </span>
          </div>
        </template>
        <template #cell-assetType="{ row }">
          <span class="type-tag">{{ assetTypeLabel((row as ModelAssetItem).assetType) }}</span>
        </template>
        <template #cell-polygonCount="{ row }">
          <span>{{ formatPolygon((row as ModelAssetItem).polygonCount) }}</span>
        </template>
        <template #cell-url="{ row }">
          <BaseTooltip :content="(row as ModelAssetItem).url" placement="top">
            <span class="cell-url">{{ (row as ModelAssetItem).url }}</span>
          </BaseTooltip>
        </template>
        <template #cell-createdAt="{ row }">
          <span>{{ formatDateTime((row as ModelAssetItem).createdAt) }}</span>
        </template>
        <template #cell-actions="{ row }">
          <button class="text-btn" type="button" @click="openPreview(row as ModelAssetItem)">
            预览
          </button>
          <button
            class="icon-btn danger"
            title="删除"
            @click="void onDelete(row as ModelAssetItem)"
          >
            <IconBase name="trash" :size="15" />
          </button>
        </template>
      </BaseTable>

      <EmptyState
        v-if="showEmpty"
        text="暂无模型资产"
        description="上传 GLTF / GLB / FBX 等模型文件后即可在编辑器中引用"
      />

      <div class="mt-4 flex justify-end">
        <BasePagination
          :page="page"
          :limit="limit"
          :total="total"
          @update:page="
            (v) => {
              onChangePage(v);
              void fetchList();
            }
          "
          @update:limit="
            (v) => {
              onChangeLimit(v);
              void fetchList();
            }
          "
        />
      </div>
    </div>

    <BaseModal
      :visible="previewAsset !== null"
      :title="previewAsset ? `预览 ${previewAsset.assetName}` : '预览'"
      width="860px"
      hide-footer
      @update:visible="
        (v) => {
          if (!v) closePreview();
        }
      "
      @cancel="closePreview"
    >
      <ModelPreviewer
        v-if="previewAsset"
        ref="previewRef"
        :key="previewAsset.id"
        :url="previewAsset.url"
        :asset-type="previewAsset.assetType"
      />
      <div v-if="previewAsset && !isTilesAsset(previewAsset.assetType)" class="preview-actions">
        <BaseButton type="primary" :loading="writingPreview" @click="void writePreview()">
          {{
            previewAsset.polygonCount == null && !previewAsset.thumbnailUrl
              ? '生成预览'
              : '重新生成预览'
          }}
        </BaseButton>
      </div>
    </BaseModal>
  </div>
</template>

<style scoped>
.page {
  padding: 24px 28px 32px;
}
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  color: #1f2937;
}
.page-desc {
  margin: 4px 0 0;
  font-size: 13px;
  color: #6b7280;
}
.hidden-input {
  display: none;
}
.dropzone {
  margin-top: 18px;
  border: 1.5px dashed #cbd5e1;
  border-radius: 12px;
  padding: 26px 20px;
  text-align: center;
  color: #64748b;
  cursor: pointer;
  transition:
    border-color 0.18s,
    background 0.18s;
}
.dropzone:hover {
  border-color: #1677ff;
  background: #f7faff;
}
.dropzone.dragging {
  border-color: #1677ff;
  background: #eaf2ff;
}
.drop-title {
  margin: 8px 0 4px;
  font-size: 14px;
  color: #334155;
}
.drop-hint {
  margin: 0;
  font-size: 12px;
  color: #94a3b8;
}
.task-list {
  list-style: none;
  margin: 14px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.task-item {
  background: #ffffff;
  border: 1px solid #e8ecf3;
  border-radius: 10px;
  padding: 10px 14px;
}
.task-head {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}
.task-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #334155;
}
.task-size {
  color: #9ca3af;
  font-size: 12px;
}
.task-status.uploading {
  color: #1677ff;
}
.task-status.success,
.task-status.instant {
  color: #0f9d76;
}
.task-status.error {
  color: #dc2626;
}
.progress {
  margin-top: 6px;
  height: 4px;
  border-radius: 2px;
  background: #eef2f7;
  overflow: hidden;
}
.progress-bar {
  height: 100%;
  background: #1677ff;
  transition: width 0.2s;
}
.progress-bar.success,
.progress-bar.instant {
  background: #0f9d76;
}
.progress-bar.error {
  background: #dc2626;
}
.task-msg {
  margin: 4px 0 0;
  font-size: 12px;
  color: #dc2626;
}
.task-note {
  margin: 4px 0 0;
  font-size: 12px;
  color: #b45309;
}
.card-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.text-btn {
  border: 0;
  background: transparent;
  color: #1677ff;
  font-size: 12px;
  cursor: pointer;
}
.preview-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 20px 0 12px;
}
.search-input {
  width: 240px;
}
.view-switch {
  display: inline-flex;
  border: 1px solid #e5e9f0;
  border-radius: 8px;
  overflow: hidden;
  background: #fff;
}
.view-btn {
  height: 32px;
  padding: 0 12px;
  font-size: 12px;
  color: #64748b;
}
.view-btn.active {
  background: #eaf2ff;
  color: #1677ff;
}
.card-wrap,
.table-wrap {
  background: #ffffff;
  border: 1px solid #e8ecf3;
  border-radius: 12px;
  padding: 12px 14px 14px;
}
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 12px;
}
.asset-card {
  border: 1px solid #e8ecf3;
  border-radius: 10px;
  overflow: hidden;
  background: #fff;
}
.card-thumb {
  height: 132px;
  background: #f4f7fb;
  display: flex;
  align-items: center;
  justify-content: center;
}
.card-thumb img,
.list-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.thumb-ph {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  color: #94a3b8;
  font-size: 12px;
}
.card-body {
  padding: 10px 12px 12px;
}
.card-title {
  font-size: 14px;
  color: #1f2937;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.card-meta,
.card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  font-size: 12px;
  color: #94a3b8;
}
.list-thumb {
  width: 40px;
  height: 40px;
  border-radius: 6px;
  display: inline-block;
}
.list-thumb.ph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #f4f7fb;
  color: #94a3b8;
  font-size: 12px;
}
.state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 60px 0;
}
.cell-name {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #1f2937;
}
.cell-url {
  display: inline-block;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #6b7280;
  font-size: 12.5px;
}
.type-tag {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 4px;
  background: #eaf2ff;
  color: #1677ff;
  font-size: 12px;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  color: #6b7280;
}
.icon-btn.danger:hover {
  background: #fef2f2;
  color: #dc2626;
}
</style>
