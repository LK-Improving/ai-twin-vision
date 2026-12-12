<script setup lang="ts">
/**
 * 模型资产选择器。按共享 ModelAssetItem 从 GET /model-assets 做服务端搜索与分页，
 * 选中后仍回传 pick(url, name)，name 取 assetName。
 * 只允许 GLB/GLTF/FBX/OBJ 写入 MODEL_3D；3D Tiles 不能被 ModelLoader 加载。
 */
import { computed, ref, watch } from 'vue';
import { ModelAssetType, type ModelAssetItem, type ModelAssetQuery } from '@dt/shared-types';
import BaseModal from '@/components/ui/BaseModal.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseSelect from '@/components/ui/BaseSelect.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import SpinnerBox from '@/components/ui/SpinnerBox.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import { useDebounce } from '@/composables/useDebounce';
import { usePagination } from '@/composables/usePagination';
import { getModelAssetsApi } from '@/services/api/file';
import ModelPreviewer from '@/components/ModelPreviewer.vue';

const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{
  'update:visible': [v: boolean];
  pick: [url: string, name: string];
}>();

const keyword = ref('');
const filterType = ref('');
const loading = ref(false);
const error = ref<string | null>(null);
const list = ref<ModelAssetItem[]>([]);
const { page, limit, total, onChangePage, onChangeLimit } = usePagination({ limit: 12 });
let requestSeq = 0;

/** 能写入 MODEL_3D.modelUrl 并由 ModelLoader 加载的格式 */
const MODEL_URL_TYPES = new Set<string>([
  ModelAssetType.GLB,
  ModelAssetType.GLTF,
  ModelAssetType.FBX,
  ModelAssetType.OBJ,
]);

const typeOptions = [
  { label: '全部类型', value: '' },
  { label: 'GLB', value: ModelAssetType.GLB },
  { label: 'GLTF', value: ModelAssetType.GLTF },
  { label: 'FBX', value: ModelAssetType.FBX },
  { label: 'OBJ', value: ModelAssetType.OBJ },
];

const selectable = computed(() => list.value.filter((item) => MODEL_URL_TYPES.has(item.assetType)));

const { run: runSearch } = useDebounce(() => {
  page.value = 1;
  void fetchList();
}, 300);

function assetTypeLabel(type: string): string {
  return type || '模型';
}

async function fetchList(): Promise<void> {
  if (!props.visible) return;
  const seq = ++requestSeq;
  loading.value = true;
  error.value = null;
  try {
    const params: ModelAssetQuery = {
      page: page.value,
      limit: limit.value,
      keyword: keyword.value.trim() || undefined,
      assetType: filterType.value || undefined,
      // 让服务端只统计可选格式，避免 Tiles 占满一页后分页总数与可选项不一致。
      assetTypes: filterType.value ? undefined : Array.from(MODEL_URL_TYPES).join(','),
    };
    const res = await getModelAssetsApi(params);
    if (seq !== requestSeq) return;
    list.value = res.dataList ?? [];
    total.value = res.total ?? 0;
  } catch (e) {
    if (seq !== requestSeq) return;
    error.value = e instanceof Error ? e.message : '加载模型资产失败';
    list.value = [];
    total.value = 0;
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

watch(
  () => props.visible,
  (visible) => {
    if (!visible) return;
    keyword.value = '';
    filterType.value = '';
    page.value = 1;
    void fetchList();
  },
  { immediate: true },
);

function onSearch(value: string): void {
  keyword.value = value;
  runSearch();
}

function onTypeChange(value: string | number | null): void {
  filterType.value = String(value ?? '');
  page.value = 1;
  void fetchList();
}

function close(): void {
  emit('update:visible', false);
}

const previewAsset = ref<ModelAssetItem | null>(null);

function pick(asset: ModelAssetItem): void {
  if (!MODEL_URL_TYPES.has(asset.assetType)) return;
  emit('pick', asset.url, asset.assetName);
}

function openPreview(asset: ModelAssetItem): void {
  previewAsset.value = asset;
}
</script>

<template>
  <BaseModal
    :visible="visible"
    title="选择模型资产"
    width="760px"
    hide-footer
    @update:visible="emit('update:visible', $event)"
    @cancel="close"
  >
    <div class="picker">
      <div class="picker-toolbar">
        <BaseInput
          :model-value="keyword"
          placeholder="搜索模型资产"
          size="sm"
          clearable
          class="picker-search"
          @update:model-value="onSearch"
        />
        <div class="picker-type">
          <BaseSelect
            :model-value="filterType"
            :options="typeOptions"
            size="sm"
            @update:model-value="onTypeChange"
          />
        </div>
      </div>
      <p class="picker-hint">
        只能选择 GLB、GLTF、FBX、OBJ 写入精细模型。完整 3D Tiles 请在资产库用 Cesium
        预览，不能从这里选入。
      </p>

      <div v-if="loading && list.length === 0" class="picker-state">
        <SpinnerBox text="正在加载模型" />
      </div>
      <div v-else-if="error" class="picker-state">
        <EmptyState text="加载失败" :description="error" />
        <BaseButton class="mt-3" type="primary" size="sm" @click="void fetchList()">
          重试
        </BaseButton>
      </div>
      <div v-else-if="selectable.length" class="asset-grid">
        <div v-for="asset in selectable" :key="asset.id" class="asset-item">
          <button type="button" class="asset-card" @click="pick(asset)">
            <div class="asset-thumb">
              <img v-if="asset.thumbnailUrl" :src="asset.thumbnailUrl" alt="" />
              <span v-else class="asset-ph">无预览</span>
            </div>
            <div class="asset-name">{{ asset.assetName }}</div>
            <div class="asset-type">{{ assetTypeLabel(asset.assetType) }}</div>
          </button>
          <button type="button" class="preview-link" @click="openPreview(asset)">预览</button>
        </div>
      </div>
      <EmptyState
        v-else
        text="暂无可选模型"
        description="GLB、GLTF、FBX、OBJ 可写入精细模型。3D Tiles 不会出现在这里。"
      />

      <div v-if="total > 0" class="picker-page">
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
  </BaseModal>
  <BaseModal
    :visible="previewAsset !== null"
    :title="previewAsset ? `预览 ${previewAsset.assetName}` : '预览'"
    width="860px"
    hide-footer
    @update:visible="
      (v) => {
        if (!v) previewAsset = null;
      }
    "
    @cancel="previewAsset = null"
  >
    <ModelPreviewer
      v-if="previewAsset"
      :key="previewAsset.id"
      :url="previewAsset.url"
      :asset-type="previewAsset.assetType"
    />
  </BaseModal>
</template>

<style scoped>
.picker {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.picker-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
}
.picker-search {
  max-width: 260px;
}
.picker-type {
  width: 140px;
}
.picker-hint {
  margin: 0;
  font-size: 12px;
  color: #94a3b8;
}
.picker-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 28px 0;
}
.asset-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
  max-height: 360px;
  overflow-y: auto;
}
.asset-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.preview-link {
  border: 0;
  background: transparent;
  color: #1677ff;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.asset-card {
  border: 1px solid #eef1f5;
  border-radius: 8px;
  padding: 8px;
  text-align: left;
  background: #fff;
  cursor: pointer;
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
.asset-card:hover {
  border-color: #00b8d9;
  box-shadow: 0 2px 8px rgba(0, 184, 217, 0.15);
}
.asset-thumb {
  height: 72px;
  border-radius: 6px;
  background: #f1f3f5;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  margin-bottom: 6px;
}
.asset-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.asset-ph {
  font-size: 12px;
  color: #adb5bd;
}
.asset-name {
  font-size: 13px;
  color: #1f2d3d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.asset-type {
  font-size: 11px;
  color: #adb5bd;
}
.picker-page {
  margin-top: 4px;
}
</style>
