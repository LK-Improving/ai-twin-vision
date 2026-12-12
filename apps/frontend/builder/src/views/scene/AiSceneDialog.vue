<script setup lang="ts">
import { computed, nextTick, reactive, ref, onBeforeUnmount, watch } from 'vue';
import { WidgetRenderer } from '@dt/widgets';
import { useRouter } from 'vue-router';
import SpinnerBox from '@/components/ui/SpinnerBox.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import BaseTextarea from '@/components/ui/BaseTextarea.vue';
import { useToast } from '@/composables/useToast';
import {
  startAiSceneTaskApi,
  startAiSceneReferenceTaskApi,
  getAiSceneTaskApi,
  publishSceneApi,
} from '@/services/api/scene';
import { getModelAssetsApi } from '@/services/api/file';
import type {
  AiSceneModuleKey,
  AiSceneStrategy,
  AiSceneTaskItem,
  GenerateSceneResult,
  ModelAssetItem,
} from '@dt/shared-types';
import { BizCode, SceneType } from '@dt/shared-types';
import { ApiError } from '@/services/request';

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: false });
const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'generated', sceneId: string): void;
}>();

const router = useRouter();
const toast = useToast();

const STRATEGY_OPTIONS: { value: AiSceneStrategy; label: string }[] = [
  { value: 'auto', label: '自动（程序化生成，零依赖）' },
  { value: 'off', label: '关闭三维生成' },
  { value: 'procedural', label: '程序化生成' },
  { value: 'text3d', label: '文生 3D · Tripo（未配置将自动降级）' },
  { value: 'gaussianSplat', label: '3DGS 高斯泼溅（未配置将自动降级）' },
  { value: 'amapEarth', label: '高德 ABot-Earth（未配置将自动降级）' },
];

const MODULE_OPTIONS: { value: AiSceneModuleKey; label: string }[] = [
  { value: 'topbar', label: '顶部标题栏' },
  { value: 'kpi', label: '核心 KPI' },
  { value: 'charts', label: '数据图表' },
  { value: 'alerts', label: '告警列表' },
  { value: 'bottom', label: '底部统计' },
];
const ALL_MODULE_KEYS: AiSceneModuleKey[] = MODULE_OPTIONS.map((m) => m.value);

const form = reactive<{
  prompt: string;
  name: string;
  autoPublish: boolean;
  strategy: AiSceneStrategy;
  planner: 'auto' | 'off' | 'llm' | 'rule';
  modelAssetId: string;
  modules: AiSceneModuleKey[];
}>({
  prompt: '',
  name: '',
  autoPublish: true,
  strategy: 'auto',
  planner: 'auto',
  modelAssetId: '',
  modules: [...ALL_MODULE_KEYS],
});

const modelAssets = ref<ModelAssetItem[]>([]);
const loadingAssets = ref(false);

async function loadModelAssets(): Promise<void> {
  loadingAssets.value = true;
  try {
    const res = await getModelAssetsApi({ page: 1, limit: 50 });
    modelAssets.value = Array.isArray(res?.dataList) ? res.dataList : [];
  } catch {
    modelAssets.value = [];
  } finally {
    loadingAssets.value = false;
  }
}

function toggleModule(key: AiSceneModuleKey): void {
  const idx = form.modules.indexOf(key);
  if (idx >= 0) {
    if (form.modules.length <= 1) return;
    form.modules.splice(idx, 1);
  } else {
    form.modules.push(key);
  }
}
const referenceImage = ref<File | null>(null);
const imageUrl = ref('');
const imageInput = ref<HTMLInputElement | null>(null);
const imageError = ref('');
const imagePreviewOpen = ref(false);
const imagePreviewButton = ref<HTMLButtonElement | null>(null);
const imagePreviewClose = ref<HTMLButtonElement | null>(null);

async function showImagePreview(): Promise<void> {
  if (!imageUrl.value) return;
  imagePreviewOpen.value = true;
  await nextTick();
  imagePreviewClose.value?.focus();
}

function closeImagePreview(restoreFocus = true): void {
  imagePreviewOpen.value = false;
  if (restoreFocus) void nextTick(() => imagePreviewButton.value?.focus());
}

function removeImage(): void {
  closeImagePreview(false);
  imageError.value = '';
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value);
  imageUrl.value = '';
  referenceImage.value = null;
  if (imageInput.value) imageInput.value.value = '';
}
function selectImage(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
    !file.size ||
    file.size > 3 * 1024 * 1024
  ) {
    imageError.value = '请选择不超过 3 MiB 的 PNG、JPEG 或 WebP 图片，或移除参考图后继续';
    input.value = '';
    return;
  }
  removeImage();
  referenceImage.value = file;
  imageUrl.value = URL.createObjectURL(file);
}
const loading = ref(false);
function openImagePicker(): void {
  if (!loading.value) imageInput.value?.click();
}
const publishing = ref(false);
const result = ref<GenerateSceneResult | null>(null);
const errorMsg = ref('');
const task = ref<AiSceneTaskItem | null>(null);
const generationActive = computed(
  () =>
    loading.value || (!!task.value && task.value.stage !== 'FAILED' && task.value.stage !== 'DONE'),
);
const taskUsesReference = ref(false);
const referenceScope =
  '根据参考图识别布局、配色和组件数据，生成可编辑画布；效果取决于模型识别，不保证精确复刻。中央航拍/实景不会重建，需要另行配置独立底图。';
const stageLabel = computed(() => {
  switch (task.value?.stage) {
    case 'PARSING':
      return taskUsesReference.value
        ? '正在识别参考图布局、配色和组件数据'
        : form.planner === 'llm' || form.planner === 'auto'
          ? '正在请求真实模型规划'
          : '正在构建规则布局';
    case 'GENERATING':
      return form.strategy === 'off' ? '布局已构建，跳过三维生成' : '布局已构建，正在生成模型';
    case 'PERSISTING':
      return taskUsesReference.value
        ? '正在保存可编辑画布'
        : form.strategy === 'off'
          ? '三维生成已关闭，正在保存场景'
          : '模型已生成，正在保存场景';
    case 'FAILED':
      return '生成失败';
    default:
      return taskUsesReference.value ? '可编辑画布已生成' : '生成完成';
  }
});
const preview = ref<HTMLElement | null>(null);
const previewWidth = ref(0);
const previewCanvas = computed(
  () => task.value?.canvas ?? { width: 1920, height: 1080, background: '#040c1a' },
);
const previewScale = computed(() => previewWidth.value / previewCanvas.value.width);
const previewHeight = computed(() => previewCanvas.value.height * previewScale.value);
let observer: ResizeObserver | undefined;
let resizeFrame = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

watch(
  preview,
  (element) => {
    observer?.disconnect();
    observer = undefined;
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = 0;
    previewWidth.value = element?.clientWidth ?? 0;
    if (!element) return;
    if (typeof ResizeObserver !== 'undefined') {
      let pendingWidth = previewWidth.value;
      const currentObserver = new ResizeObserver(([entry]) => {
        if (observer !== currentObserver || preview.value !== element) return;
        pendingWidth = entry?.contentRect.width ?? element.clientWidth;
        if (resizeFrame || pendingWidth === previewWidth.value) return;
        // 宽度会决定被观察元素的高度，不能在 ResizeObserver 投递期间直接回写布局。
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0;
          if (observer === currentObserver && preview.value === element)
            previewWidth.value = pendingWidth;
        });
      });
      observer = currentObserver;
      observer.observe(element);
    }
  },
  { flush: 'post' },
);
watch(
  () => props.visible,
  (visible) => {
    if (visible) void loadModelAssets();
    else removeImage();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  generation++;
  clearTimeout(timer);
  observer?.disconnect();
  observer = undefined;
  if (resizeFrame) cancelAnimationFrame(resizeFrame);
  resizeFrame = 0;
  removeImage();
});

/** 公开演示令牌：autoPublish 成功时由生成结果带回，否则由「发布为演示大屏」按钮补齐 */
const pubToken = ref('');
/** 公开演示大屏绝对地址（前端路由 /screen/:token，免登录） */
const screenUrl = computed(() =>
  pubToken.value ? `${window.location.origin}/screen/${pubToken.value}` : '',
);

const EXAMPLES = [
  '生成一个大型智慧产业园区，包含商业综合体、研发办公楼、学校和地铁站，夜晚灯光效果',
  '一个以住宅小区为主的社区，带雨雾天气，需要展示招商和环保指标',
  '工业制造园区，包含厂房、办公楼和医院，白天晴朗',
];

function reset(): void {
  removeImage();
  form.prompt = '';
  form.name = '';
  form.autoPublish = true;
  form.strategy = 'auto';
  form.planner = 'auto';
  form.modelAssetId = '';
  form.modules = [...ALL_MODULE_KEYS];
  result.value = null;
  pubToken.value = '';
  errorMsg.value = '';
  task.value = null;
  taskUsesReference.value = false;
}

function close(): void {
  if (!generationActive.value) emit('update:visible', false);
}

async function onGenerate(): Promise<void> {
  if (!form.prompt.trim()) {
    toast.warning('请描述你想要的园区');
    return;
  }
  if (generationActive.value || imageError.value) return;
  if (referenceImage.value && (form.planner === 'rule' || form.planner === 'off')) {
    errorMsg.value = '参考图需要视觉模型规划，请选择自动或真实模型';
    return;
  }
  const run = ++generation;
  taskUsesReference.value = !!referenceImage.value;
  loading.value = true;
  errorMsg.value = '';
  task.value = null;
  try {
    const isAllModules = form.modules.length === ALL_MODULE_KEYS.length;
    const request = {
      prompt: form.prompt.trim(),
      name: form.name.trim() || undefined,
      sceneType: SceneType.HYBRID,
      quality: 'L1' as const,
      strategy: form.strategy,
      planner: form.planner,
      autoPublish: form.autoPublish,
      ...(form.modelAssetId ? { modelAssetId: form.modelAssetId } : {}),
      ...(!isAllModules ? { modules: [...form.modules] } : {}),
    };
    const started = referenceImage.value
      ? await startAiSceneReferenceTaskApi(request, referenceImage.value)
      : await startAiSceneTaskApi(request);
    if (run !== generation) return;
    task.value = started;
    void pollTask(started.taskId, run);
  } catch (e) {
    if (run !== generation) return;
    loading.value = false;
    errorMsg.value = `${e instanceof Error ? e.message : '启动失败'}。若请求已送达，任务可能仍在后台运行，请先检查场景列表。`;
  }
}

async function pollTask(id: string, run: number, failures = 0): Promise<void> {
  try {
    const snapshot = await getAiSceneTaskApi(id);
    if (run !== generation) return;
    task.value = snapshot;
    errorMsg.value = '';
    if (snapshot.stage === 'FAILED') {
      loading.value = false;
      errorMsg.value = snapshot.error || '生成失败';
      return;
    }
    if (snapshot.stage === 'DONE' && snapshot.result) {
      loading.value = false;
      result.value = snapshot.result;
      pubToken.value = snapshot.result.publishToken || '';
      emit('generated', snapshot.result.sceneId);
      toast.success('场景已生成');
      return;
    }
    timer = setTimeout(() => void pollTask(id, run), 1000);
  } catch (e) {
    if (run !== generation) return;
    if (e instanceof ApiError && e.code === BizCode.AI_TASK_NOT_FOUND) {
      task.value = null;
      loading.value = false;
      errorMsg.value =
        '任务已不可查询，可能已过期或服务已重启。生成可能仍在后台运行，请先检查场景列表，再重新生成。';
      return;
    }
    errorMsg.value = `查询任务失败，${failures < 2 ? '正在重连' : '请手动重试'}：${e instanceof Error ? e.message : '网络错误'}`;
    if (failures < 2) timer = setTimeout(() => void pollTask(id, run, failures + 1), 2000);
    else loading.value = false;
  }
}

function retryTask(): void {
  if (!task.value || loading.value) return;
  loading.value = true;
  errorMsg.value = '';
  void pollTask(task.value.taskId, ++generation);
}

function abandonTask(): void {
  generation++;
  clearTimeout(timer);
  task.value = null;
  errorMsg.value =
    '已停止查询，原任务可能仍在后台运行；如已启用自动发布，生成后仍可能公开发布。请先检查场景列表，避免重复生成。';
}

function openPreview(): void {
  if (result.value?.sceneId) window.open(`/preview/${result.value.sceneId}`, '_blank');
}
function openEditor(): void {
  if (result.value?.sceneId) void router.push(`/scenes/${result.value.sceneId}/edit`);
}

/** 一键发布为演示大屏：拿到公开令牌后即可免登录访问 /screen/:token */
async function onPublish(): Promise<void> {
  const id = result.value?.sceneId;
  if (!id) return;
  publishing.value = true;
  try {
    const pub = await publishSceneApi(id, { changeLog: '场景生成后一键发布' });
    if (pub.publishToken) {
      pubToken.value = pub.publishToken;
      toast.success('已发布为演示大屏');
    } else {
      toast.warning('发布成功，但未返回访问令牌');
    }
  } catch (e) {
    toast.error(e instanceof Error ? e.message : '发布失败');
  } finally {
    publishing.value = false;
  }
}

function openScreen(): void {
  if (screenUrl.value) window.open(screenUrl.value, '_blank');
}

async function copyLink(): Promise<void> {
  if (!screenUrl.value) return;
  try {
    await navigator.clipboard.writeText(screenUrl.value);
    toast.success('演示链接已复制');
  } catch {
    toast.warning('复制失败，请手动选中链接复制');
  }
}

function finish(): void {
  reset();
  close();
}
</script>

<template>
  <BaseModal
    :visible="visible"
    title="AI 对话生成园区"
    width="620px"
    :loading="loading"
    :closable="!generationActive"
    @update:visible="close"
  >
    <!-- 未生成：输入区 -->
    <div v-if="!result" class="ai-form">
      <div class="form-label">参考图（可选）</div>
      <div class="reference-card" :class="{ 'is-disabled': loading }" @click="openImagePicker">
        <input
          id="reference-image"
          ref="imageInput"
          class="reference-input"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          :disabled="loading"
          tabindex="-1"
          aria-label="选择参考图文件"
          aria-describedby="reference-help"
          @click.stop
          @change="selectImage"
        />
        <template v-if="referenceImage">
          <img class="reference-thumbnail" :src="imageUrl" alt="参考图预览" />
          <div class="reference-content">
            <span class="reference-name" :title="referenceImage.name">
              {{ referenceImage.name }}
            </span>
            <span class="reference-caption">已添加参考图</span>
            <div class="reference-actions">
              <button
                ref="imagePreviewButton"
                type="button"
                class="reference-preview-action"
                @click.stop="showImagePreview"
              >
                预览图片
              </button>
              <button
                type="button"
                class="reference-action"
                :disabled="loading"
                aria-describedby="reference-help"
                @click.stop="openImagePicker"
              >
                替换图片
              </button>
              <button
                type="button"
                class="reference-action remove"
                :disabled="loading"
                @click.stop="removeImage"
              >
                移除参考图
              </button>
            </div>
          </div>
        </template>
        <template v-else>
          <span class="reference-icon" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <rect x="3" y="4" width="18" height="16" rx="3" />
              <circle cx="8.5" cy="9" r="1.5" />
              <path d="m4 17 5-5 3 3 3-3 5 5" />
            </svg>
          </span>
          <div class="reference-content">
            <button
              type="button"
              class="reference-upload"
              :disabled="loading"
              aria-describedby="reference-help"
              @click.stop="openImagePicker"
            >
              上传参考图
            </button>
            <span class="reference-caption">识别布局、配色和组件数据，生成可编辑画布</span>
            <button
              v-if="imageError"
              type="button"
              class="reference-action remove"
              :disabled="loading"
              @click.stop="removeImage"
            >
              移除参考图
            </button>
          </div>
        </template>
      </div>
      <div
        v-if="imagePreviewOpen && imageUrl"
        class="image-preview-overlay"
        role="dialog"
        aria-modal="true"
        aria-label="参考图大图预览"
        @click.self="closeImagePreview()"
        @keydown.esc.stop.prevent="closeImagePreview()"
        @keydown.tab.prevent="imagePreviewClose?.focus()"
      >
        <button
          ref="imagePreviewClose"
          type="button"
          class="image-preview-close"
          aria-label="关闭图片预览"
          @click="closeImagePreview()"
        >
          关闭
        </button>
        <img class="image-preview-large" :src="imageUrl" alt="参考图大图" />
      </div>
      <p v-if="imageError" class="err-tip" role="alert">{{ imageError }}</p>
      <p id="reference-help" class="reference-help">
        单张 PNG、JPEG 或 WebP，最大 3 MiB，尺寸不超过
        4096×4096。图片将发送给服务端配置的第三方视觉模型，请勿上传敏感数据。{{ referenceScope }}
      </p>

      <label class="form-label required mt-3">场景描述</label>
      <BaseTextarea
        v-model="form.prompt"
        :rows="4"
        :disabled="loading"
        placeholder="用一句话描述你想要的园区，例如：一个大型智慧产业园，包含商业综合体、办公楼、学校和地铁站，夜晚灯光"
      />
      <div class="examples">
        <span class="examples-label">示例：</span>
        <button
          v-for="(ex, i) in EXAMPLES"
          :key="i"
          type="button"
          class="example-chip"
          :disabled="loading"
          @click="form.prompt = ex"
        >
          {{ ex.slice(0, 16) }}…
        </button>
      </div>

      <label class="form-label mt-3">场景名称（可选）</label>
      <BaseInput
        v-model="form.name"
        :disabled="loading"
        placeholder="留空则自动命名"
        :maxlength="50"
      />

      <label class="form-label mt-3">场景规划方式</label>
      <select v-model="form.planner" class="form-select" :disabled="loading">
        <option value="auto">自动（使用真实大语言模型，未配置时报错）</option>
        <option value="off">关闭智能规划（基础规则布局）</option>
        <option value="llm">真实大语言模型规划（需服务端配置）</option>
        <option value="rule">规则模板（不调用模型）</option>
      </select>
      <p class="hint">
        规划与三维生成独立；关闭智能规划仍使用基础规则布局，不调用大语言模型。面板指标和告警均为示例数据，不代表实时信息。
      </p>

      <label class="form-label mt-3">三维生成策略</label>
      <select v-model="form.strategy" class="form-select" :disabled="loading">
        <option v-for="opt in STRATEGY_OPTIONS" :key="opt.value" :value="opt.value">
          {{ opt.label }}
        </option>
      </select>

      <label class="form-label mt-3">预选中央 3D 资产（可选）</label>
      <select
        v-model="form.modelAssetId"
        class="form-select"
        data-testid="ai-model-asset-select"
        :disabled="loading || loadingAssets"
      >
        <option value="">不预选（按三维生成策略自动处理）</option>
        <option v-for="asset in modelAssets" :key="asset.id" :value="asset.id">
          {{ asset.assetName }}（{{ asset.assetType
          }}{{ asset.polygonCount ? ` · ${asset.polygonCount.toLocaleString()} 面` : '' }}）
        </option>
      </select>
      <p v-if="form.modelAssetId" class="hint-inline">
        已关联资产库 3D 模型，生成时将直接作为中央主体挂载，无需等待程序化建模。
      </p>

      <div class="form-label mt-3">包含 2D 大屏模块</div>
      <div class="module-checks" data-testid="ai-module-checks">
        <label v-for="mod in MODULE_OPTIONS" :key="mod.value" class="module-chip">
          <input
            type="checkbox"
            :checked="form.modules.includes(mod.value)"
            :disabled="loading || (form.modules.length === 1 && form.modules.includes(mod.value))"
            @change="toggleModule(mod.value)"
          />
          <span>{{ mod.label }}</span>
        </label>
      </div>

      <label class="switch-row mt-3">
        <input v-model="form.autoPublish" type="checkbox" :disabled="loading" />
        <span>生成后立即发布为演示大屏（生成免登录公开链接，可直接投屏 / 分享）</span>
      </label>

      <p v-if="errorMsg" class="err-tip">{{ errorMsg }}</p>
      <template v-if="task && !loading && task.stage !== 'FAILED'">
        <button type="button" class="btn-sub sm" @click="retryTask">重试查询任务</button>
        <button type="button" class="btn-sub sm" @click="abandonTask">停止查询并重新开始</button>
      </template>

      <div class="hint">
        <template v-if="referenceImage">
          根据参考图识别布局、配色和组件数据，生成可编辑画布；不保证精确复刻，中央航拍/实景需要独立底图。{{
            form.strategy === 'off'
              ? '不生成三维模型。'
              : '三维模型按所选策略独立生成，并非参考图实景重建。'
          }}
        </template>
        <template v-else>
          生成的内容包含：{{
            form.strategy === 'off' ? '不生成三维模型；' : '三维模型（GLB）+ '
          }}POI 标注 + 顶部 KPI / 图表 / 告警示例面板。
        </template>
      </div>
    </div>

    <!-- 已生成：结果区 -->
    <div v-else class="ai-result">
      <div class="ok-banner">
        <span class="ok-dot" />
        {{ taskUsesReference ? '可编辑画布生成成功' : '场景生成成功' }}
      </div>
      <p v-if="taskUsesReference" class="reference-help">{{ referenceScope }}</p>

      <div v-if="result.warnings.length" class="warn-box">
        <strong>提示：</strong>
        <ul>
          <li v-for="(w, i) in result.warnings" :key="i">{{ w }}</li>
        </ul>
      </div>

      <div class="stat-grid">
        <div class="stat-cell">
          <span class="stat-num">{{ result.stats.buildings }}</span>
          <span class="stat-cap">建筑</span>
        </div>
        <div class="stat-cell">
          <span class="stat-num">{{ result.stats.pois }}</span>
          <span class="stat-cap">POI 标注</span>
        </div>
        <div class="stat-cell">
          <span class="stat-num">{{ result.stats.triangles.toLocaleString() }}</span>
          <span class="stat-cap">三角面</span>
        </div>
        <div class="stat-cell">
          <span class="stat-num">{{ (result.stats.bytes / 1024).toFixed(0) }}KB</span>
          <span class="stat-cap">模型体积</span>
        </div>
        <div class="stat-cell">
          <span class="stat-num">{{ result.stats.elapsedMs }}ms</span>
          <span class="stat-cap">耗时</span>
        </div>
      </div>

      <p class="scene-id">
        场景 ID：
        <code>{{ result.sceneId }}</code>
      </p>

      <!-- 已发布：展示公开演示链接 -->
      <div v-if="pubToken" class="pub-box ok">
        <div class="pub-title">
          <span class="pub-dot" />
          已发布为演示大屏
        </div>
        <code class="pub-link">{{ screenUrl }}</code>
        <div class="pub-ops">
          <button type="button" class="btn-mini" @click="void copyLink()">复制链接</button>
          <button type="button" class="btn-mini primary" @click="openScreen">打开演示大屏</button>
        </div>
        <p class="pub-hint">免登录可访问，适合投屏与客户分享；再次发布后该链接保持不变。</p>
      </div>

      <!-- 未发布：一键补发 -->
      <div v-else class="pub-box pending">
        <div class="pub-title">尚未发布为演示大屏</div>
        <p class="pub-hint">发布后会生成免登录公开链接，可直接投屏或分享给客户。</p>
        <button type="button" class="btn-sub sm" :disabled="publishing" @click="void onPublish()">
          <span v-if="publishing" class="spinner dark" />
          发布为演示大屏
        </button>
      </div>
    </div>

    <!-- 预览独立于表单/结果分支，完成后仍展示后端最终快照。 -->
    <div v-if="task" class="build-status" aria-live="polite">
      <strong>{{ stageLabel }}</strong>
      <span>· {{ task.progress }}%（阶段进度）</span>
      <div
        v-if="task.layoutNodes?.length"
        ref="preview"
        class="build-preview"
        :style="{ height: `${previewHeight}px`, background: previewCanvas.background }"
      >
        <div
          class="build-canvas"
          :style="{
            width: `${previewCanvas.width}px`,
            height: `${previewCanvas.height}px`,
            background: previewCanvas.background,
            transform: `scale(${previewScale})`,
          }"
        >
          <WidgetRenderer v-for="node in task.layoutNodes" :key="node.id" :node="node" />
        </div>
      </div>
      <p>
        只读布局预览；{{
          result
            ? '画布已保存，可进入编辑器继续调整。'
            : form.strategy === 'off'
              ? '三维生成已关闭，布局将在保存后生效。'
              : '三维模型完成后才会保存到场景。'
        }}
      </p>
    </div>
    <p v-else-if="loading" class="build-status" aria-live="polite">
      {{
        taskUsesReference
          ? '正在提交参考图任务，将识别布局、配色和组件数据并生成可编辑画布'
          : '正在提交生成任务'
      }}
    </p>

    <!-- 底部操作 -->
    <template #footer>
      <button
        v-if="!result"
        type="button"
        class="btn-ghost"
        :disabled="generationActive"
        @click="close"
      >
        取消
      </button>
      <button
        v-if="!result"
        type="button"
        class="btn-primary"
        :disabled="generationActive || !!imageError"
        @click="void onGenerate()"
      >
        <span v-if="loading" class="spinner" />
        生成场景
      </button>

      <template v-else>
        <button type="button" class="btn-ghost" @click="finish">完成</button>
        <button type="button" class="btn-sub" @click="openEditor">进入编辑器</button>
        <button type="button" class="btn-sub" @click="openPreview">打开预览</button>
        <button v-if="pubToken" type="button" class="btn-primary" @click="openScreen">
          打开演示大屏
        </button>
        <button
          v-else
          type="button"
          class="btn-primary"
          :disabled="publishing"
          @click="void onPublish()"
        >
          <span v-if="publishing" class="spinner" />
          发布为演示大屏
        </button>
      </template>
    </template>
  </BaseModal>
</template>

<style scoped>
.reference-card {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  padding: 12px;
  border: 1px dashed #b9d3f8;
  border-radius: 10px;
  background: #f7faff;
  cursor: pointer;
}
.reference-card.is-disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.reference-input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.reference-icon {
  display: grid;
  flex: 0 0 48px;
  height: 48px;
  place-items: center;
  border-radius: 10px;
  background: #e7f0ff;
  color: #1677ff;
}
.reference-icon svg {
  width: 24px;
  height: 24px;
}
.reference-thumbnail {
  flex: 0 0 72px;
  width: 72px;
  height: 64px;
  object-fit: contain;
  border: 1px solid #dbe7f5;
  border-radius: 8px;
  background: #fff;
}
.reference-content {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.reference-name {
  max-width: 100%;
  overflow: hidden;
  color: #334155;
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.reference-caption {
  color: #64748b;
  font-size: 12px;
}
.reference-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.reference-upload,
.reference-action,
.reference-preview-action {
  padding: 0;
  border: 0;
  background: transparent;
  color: #1264d8;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.reference-action,
.reference-preview-action {
  font-size: 12px;
}
.image-preview-overlay {
  position: fixed;
  z-index: 60;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 64px 20px 20px;
  background: rgba(15, 23, 42, 0.88);
}
.image-preview-large {
  display: block;
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  object-fit: contain;
}
.image-preview-close {
  position: absolute;
  top: 16px;
  right: 20px;
  padding: 8px 14px;
  border: 1px solid #fff;
  border-radius: 6px;
  background: #1e293b;
  color: #fff;
  cursor: pointer;
}
.image-preview-close:focus-visible {
  outline: 3px solid #fff;
  outline-offset: 3px;
}
.reference-action.remove {
  color: #64748b;
}
.reference-upload:hover,
.reference-action:hover,
.reference-preview-action:hover {
  text-decoration: underline;
}
.reference-upload:focus-visible,
.reference-action:focus-visible,
.reference-preview-action:focus-visible {
  outline: 2px solid #1677ff;
  outline-offset: 3px;
  border-radius: 2px;
}
.reference-upload:disabled,
.reference-action:disabled {
  cursor: not-allowed;
  text-decoration: none;
}
.reference-help {
  margin: 7px 0 0;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.build-status {
  margin-top: 14px;
  font-size: 12px;
  color: #475569;
}
.build-status p {
  margin-top: 6px;
}
.build-preview {
  width: 100%;
  position: relative;
  overflow: hidden;
  margin-top: 8px;
  pointer-events: none;
}
.build-canvas {
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: top left;
  overflow: hidden;
}
.ai-form {
  display: flex;
  flex-direction: column;
}
.form-label {
  display: block;
  margin-bottom: 6px;
  font-size: 13px;
  color: #4b5563;
}
.form-label.required::after {
  content: ' *';
  color: #dc2626;
}
.mt-3 {
  margin-top: 14px;
}
.form-select {
  height: 36px;
  border: 1px solid #e5e9f0;
  border-radius: 8px;
  padding: 0 10px;
  font-size: 13px;
  color: #374151;
  background: #fff;
  cursor: pointer;
}
.form-select:focus {
  border-color: #1677ff;
  outline: none;
}
.hint-inline {
  margin: 6px 0 0;
  font-size: 12px;
  color: #0284c7;
}
.module-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.module-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid #e5e9f0;
  background: #f8fafc;
  font-size: 12.5px;
  color: #374151;
  cursor: pointer;
  user-select: none;
}
.module-chip input {
  width: 14px;
  height: 14px;
  accent-color: #1677ff;
  cursor: pointer;
}
.examples {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}
.examples-label {
  font-size: 12px;
  color: #9ca3af;
}
.example-chip {
  font-size: 12px;
  color: #1677ff;
  background: #eef4ff;
  border: 1px solid #dbe7ff;
  border-radius: 999px;
  padding: 3px 10px;
  cursor: pointer;
}
.example-chip:hover {
  background: #e2ecff;
}
.hint {
  margin-top: 14px;
  font-size: 12px;
  line-height: 1.7;
  color: #9ca3af;
  background: #f8fafc;
  border: 1px solid #eef2f7;
  border-radius: 8px;
  padding: 10px 12px;
}
.err-tip {
  margin: 10px 0 0;
  font-size: 13px;
  color: #dc2626;
}
.ai-result {
  display: flex;
  flex-direction: column;
}
.ok-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: #16a34a;
}
.ok-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #16a34a;
  box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.18);
}
.warn-box {
  margin-top: 12px;
  font-size: 12.5px;
  color: #b45309;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 8px;
  padding: 10px 12px;
}
.warn-box ul {
  margin: 6px 0 0;
  padding-left: 18px;
}
.stat-grid {
  margin-top: 16px;
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 10px;
}
.stat-cell {
  background: #f8fafc;
  border: 1px solid #eef2f7;
  border-radius: 10px;
  padding: 12px 6px;
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.stat-num {
  font-size: 18px;
  font-weight: 700;
  color: #1677ff;
}
.stat-cap {
  font-size: 11.5px;
  color: #6b7280;
}
.scene-id {
  margin: 14px 0 0;
  font-size: 12.5px;
  color: #6b7280;
}
.scene-id code {
  background: #f1f5f9;
  padding: 1px 6px;
  border-radius: 4px;
  color: #334155;
}
.btn-ghost {
  height: 36px;
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid #e5e9f0;
  background: #fff;
  color: #374151;
  font-size: 13px;
  cursor: pointer;
}
.btn-ghost:hover {
  background: #f3f5f9;
}
.btn-sub {
  height: 36px;
  padding: 0 16px;
  border-radius: 8px;
  border: 1px solid #bfdbfe;
  background: #fff;
  color: #1677ff;
  font-size: 13px;
  cursor: pointer;
}
.btn-sub:hover {
  background: #eff5ff;
}
.btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 96px;
  height: 36px;
  padding: 0 16px;
  border-radius: 8px;
  border: none;
  background: #1677ff;
  color: #fff;
  font-size: 13px;
  cursor: pointer;
}
.btn-primary:hover {
  background: #0f63e6;
}
.btn-primary:disabled,
.btn-ghost:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.spinner {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid #fff;
  border-top-color: transparent;
  animation: spin 0.7s linear infinite;
}
.switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: #374151;
  cursor: pointer;
  user-select: none;
}
.switch-row input {
  width: 15px;
  height: 15px;
  accent-color: #1677ff;
  cursor: pointer;
}
.pub-box {
  margin-top: 14px;
  border-radius: 10px;
  padding: 12px 14px;
  border: 1px solid #e5e9f0;
  background: #f8fafc;
}
.pub-box.ok {
  border-color: #bbf7d0;
  background: #f0fdf4;
}
.pub-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 600;
  color: #15803d;
}
.pub-box.pending .pub-title {
  color: #475569;
}
.pub-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #16a34a;
  box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.18);
}
.pub-link {
  display: block;
  margin-top: 8px;
  padding: 7px 10px;
  border-radius: 6px;
  background: #fff;
  border: 1px dashed #86efac;
  color: #166534;
  font-size: 12.5px;
  word-break: break-all;
}
.pub-ops {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.btn-mini {
  height: 30px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid #d1d5db;
  background: #fff;
  color: #374151;
  font-size: 12.5px;
  cursor: pointer;
}
.btn-mini:hover {
  background: #f3f5f9;
}
.btn-mini.primary {
  border-color: #1677ff;
  background: #1677ff;
  color: #fff;
}
.btn-mini.primary:hover {
  background: #0f63e6;
}
.pub-hint {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: #6b7280;
}
.btn-sub.sm {
  height: 32px;
  margin-top: 10px;
  font-size: 12.5px;
}
.spinner.dark {
  border-color: #1677ff;
  border-top-color: transparent;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
