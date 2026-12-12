<script setup lang="ts">
/**
 * 唯一的模型预览。GLB/GLTF/FBX/OBJ 走 createModelPreviewSession（Y-up）。
 * 3D Tiles 先 probeTileset，可播放才创建 Cesium，不创建 Three WebGLRenderer。
 * 关闭或换源时释放会话和 Cesium。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  probeTileset,
  type ModelPreviewSession,
  type ModelPreviewSourceResult,
} from '@dt/rendering-engine';
import { ModelAssetType } from '@dt/shared-types';
import { claimModelPreview, releaseModelPreview } from '@/components/model-preview-session';
import { formatBounds, isTilesAsset } from '@/views/asset/model-asset-flow';

const props = defineProps<{
  url: string;
  assetType?: string;
}>();

const emit = defineEmits<{
  ready: [meta: ModelPreviewSourceResult];
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const tilesHost = ref<HTMLElement | null>(null);
const loading = ref(false);
const error = ref('');
const meta = ref<ModelPreviewSourceResult | null>(null);
const gridOn = ref(true);
const wireframe = ref(false);
const animation = ref('');
const tilesMode = ref(false);
const tilesNote = ref('');

let session: ModelPreviewSession | null = null;
let tilesDestroy: (() => void) | null = null;
let disposed = false;
let loadToken = 0;

function formatError(err: unknown): string {
  if (err instanceof Error && err.message.includes('忽略晚到结果')) return '';
  return err instanceof Error ? err.message : '模型预览失败';
}

function releaseTiles(): void {
  tilesDestroy?.();
  tilesDestroy = null;
}

function releaseSession(): void {
  releaseModelPreview(session);
  session = null;
}

async function showTiles(url: string, token: number): Promise<void> {
  tilesMode.value = true;
  const probe = await probeTileset(url);
  if (disposed || token !== loadToken) return;
  if (!probe.playable) {
    error.value = probe.reason ?? '3D Tiles 无法交给 Cesium';
    return;
  }
  tilesNote.value = '根 JSON 与子资源可访问，已用 Cesium 加载。';
  await nextTick();
  const Cesium = await import('cesium');
  if (disposed || token !== loadToken || !tilesHost.value) return;
  const host = tilesHost.value;
  const viewer = new Cesium.Viewer(host, {
    animation: false,
    timeline: false,
    baseLayer: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    infoBox: false,
    selectionIndicator: false,
  });
  tilesDestroy = () => {
    if (!viewer.isDestroyed()) viewer.destroy();
  };
  const tileset = await Cesium.Cesium3DTileset.fromUrl(url);
  if (disposed || token !== loadToken || viewer.isDestroyed()) {
    if (!tileset.isDestroyed()) tileset.destroy();
    return;
  }
  viewer.scene.primitives.add(tileset);
  await viewer.zoomTo(tileset);
}

async function showModel(url: string, token: number): Promise<void> {
  tilesMode.value = false;
  const canvas = canvasRef.value;
  if (!canvas) return;
  if (!session) {
    session = claimModelPreview();
    session.mount(canvas);
    session.setGrid(gridOn.value);
    session.setWireframe(wireframe.value);
  }
  const result = await session.setSource(url);
  if (disposed || token !== loadToken) return;
  meta.value = result;
  animation.value = '';
  session.setAnimation(null);
  emit('ready', result);
}

async function load(url: string): Promise<void> {
  const token = ++loadToken;
  loading.value = true;
  error.value = '';
  tilesNote.value = '';
  meta.value = null;
  releaseTiles();
  const tiles = isTilesAsset(props.assetType ?? '') || props.assetType === ModelAssetType.TILES_3D;
  try {
    if (tiles) {
      releaseSession();
      await showTiles(url, token);
    } else {
      await showModel(url, token);
    }
  } catch (err) {
    const message = formatError(err);
    if (message && token === loadToken) error.value = message;
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

function onGrid(event: Event): void {
  gridOn.value = (event.target as HTMLInputElement).checked;
  session?.setGrid(gridOn.value);
}

function onWire(event: Event): void {
  wireframe.value = (event.target as HTMLInputElement).checked;
  session?.setWireframe(wireframe.value);
}

function onAnimation(event: Event): void {
  animation.value = (event.target as HTMLSelectElement).value;
  session?.setAnimation(animation.value || null);
}

function resize(): void {
  const canvas = canvasRef.value;
  if (!canvas || !session) return;
  session.resize(canvas.clientWidth, canvas.clientHeight);
}

async function captureThumbnail(): Promise<Blob> {
  if (!session) throw new Error('模型预览尚未就绪');
  return session.capturePng(320, 200);
}

function getMeta(): ModelPreviewSourceResult | null {
  return meta.value;
}

defineExpose({ captureThumbnail, getMeta });

onMounted(() => {
  window.addEventListener('resize', resize);
  if (props.url) void load(props.url);
});

watch(
  () => [props.url, props.assetType] as const,
  ([url]) => {
    if (url) void load(url);
  },
);

onBeforeUnmount(() => {
  disposed = true;
  loadToken += 1;
  window.removeEventListener('resize', resize);
  releaseTiles();
  releaseSession();
});
</script>

<template>
  <div class="previewer">
    <div class="stage">
      <canvas v-show="!tilesMode" ref="canvasRef" class="canvas" />
      <div v-show="tilesMode" ref="tilesHost" class="canvas" />
      <p v-if="loading" class="overlay">正在加载模型</p>
      <p v-else-if="error" class="overlay fail">{{ error }}</p>
    </div>
    <p v-if="tilesNote" class="note">{{ tilesNote }}</p>
    <div v-if="!tilesMode" class="tools">
      <label>
        <input type="checkbox" :checked="gridOn" @change="onGrid" />
        网格
      </label>
      <label>
        <input type="checkbox" :checked="wireframe" @change="onWire" />
        线框
      </label>
      <label>
        动画
        <select :value="animation" @change="onAnimation">
          <option value="">停止</option>
          <option v-for="name in meta?.animations ?? []" :key="name" :value="name">
            {{ name }}
          </option>
        </select>
      </label>
      <span v-if="meta">
        面数 {{ meta.polygonCount.toLocaleString() }} · 贴图 {{ meta.textureCount }} · 包围盒
        {{ formatBounds(meta.boundingBox) }}（Y 轴向上）
      </span>
    </div>
    <p v-if="!tilesMode" class="note">
      拖拽旋转，滚轮缩放，右键平移。推荐自包含贴图的 GLB；FBX/OBJ 若缺外部贴图会显示灰模。
    </p>
  </div>
</template>

<style scoped>
.previewer {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.stage {
  position: relative;
  height: 360px;
  border-radius: 10px;
  overflow: hidden;
  background: #12181f;
}
.canvas {
  width: 100%;
  height: 100%;
  display: block;
}
.overlay {
  position: absolute;
  inset: 0;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  text-align: center;
  color: #dbe7f3;
  background: rgba(18, 24, 31, 0.72);
}
.overlay.fail {
  color: #fecaca;
}
.tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: #475569;
}
.tools label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.note {
  margin: 0;
  font-size: 12px;
  color: #94a3b8;
}
</style>
