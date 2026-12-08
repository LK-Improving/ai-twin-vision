<script setup lang="ts">
/**
 * 核心画布：三维层 + 2D 覆盖层 + 交互层，三层叠加。
 * - 三维层：TwinViewer.create 创建，深监听 engineConfig 防抖下发给 applyConfig；
 *   components 变化做增量 diff（add/update/remove）。
 * - 2D 覆盖层：WidgetCanvasLayer 按 node.rect 渲染（容器随 canvas 尺寸与缩放变换）。
 * - 交互层：SelectionOverlay、AlignGuides、CanvasRuler、网格背景、框选矩形。
 * 画布支持：Ctrl+滚轮以鼠标为中心缩放、空格/中键平移、拖拽空白框选 2D 节点。
 *
 * 注意：TwinViewer 实例保存在组件内（shallowRef），绝不放进 Pinia，避免响应式代理污染 WebGL 对象。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { TwinViewer, type OverviewPoiItem, type TwinEventName } from '@dt/rendering-engine';
import type { Cartographic, SceneComponentInstance, PerfStats } from '@dt/shared-types';
import {
  configurePure3D,
  eventHitsPure3DLayer,
  fitModel,
  frameModels,
  isPure3D,
  readGroundSnap,
  readModelState,
} from '@/views/editor/utils/pure-3d';
import { useEditorStore } from '@/stores/editor';
import { storeToRefs } from 'pinia';
import { useToast } from '@/composables/useToast';
import { fetchIonAssetEndpoint } from '@/services/api/cesiumIon';
import {
  useCanvasDrop,
  useCanvasPan,
  type LibraryDragPayload,
  type Point,
} from '@/composables/useEditorDnd';
import { deepClone, debounce, clamp } from '@/views/editor/utils/object';
import WidgetCanvasLayer, { type GuideLine } from './WidgetCanvasLayer.vue';
import SelectionOverlay from './SelectionOverlay.vue';
import AlignGuides from './AlignGuides.vue';
import CanvasRuler from './CanvasRuler.vue';
import IconBase from '@/components/ui/IconBase.vue';
import PoiOverviewPanel from '@/components/map/PoiOverviewPanel.vue';

const store = useEditorStore();
const toast = useToast();
const {
  engineConfig,
  components,
  canvasScale,
  canvasOffset,
  showGrid,
  showRuler,
  interactionMode,
  hide2DOverlay,
  perfStats,
  page,
} = storeToRefs(store);

const rootRef = ref<HTMLElement | null>(null);
const threeRef = ref<HTMLElement | null>(null);
const viewer = shallowRef<TwinViewer | null>(null);
const spaceDown = ref(false);
const boxRect = ref<{ x: number; y: number; w: number; h: number } | null>(null);
const guides = ref<GuideLine[]>([]);
const containerSize = ref({ width: 0, height: 0 });
const showOverview = ref(false);
const resolvedPoiPositions = shallowRef<Map<string, Cartographic>>(new Map());
let overviewHighlightedPoiId: string | null = null;

function refreshResolvedPoiPositions(): void {
  resolvedPoiPositions.value =
    viewer.value?.getResolvedPoiPositions({ attachedOnly: true }) ?? new Map();
}

const selectedPoiId = computed(() => {
  const firstId = store.selectedIds[0];
  if (!firstId) return null;
  const comp = store.components.find((c) => c.id === firstId && c.componentType === 'POI');
  return comp ? comp.id : null;
});

function handleOverviewSelectPoi(poi: OverviewPoiItem): void {
  store.selectNodes([poi.id]);
  const focused = viewer.value?.focusPoi(
    poi.id,
    { longitude: poi.longitude, latitude: poi.latitude, height: poi.height },
    undefined,
    { topDown: true },
  );
  overviewHighlightedPoiId = focused ? poi.id : null;
}

function handleCloseOverview(): void {
  showOverview.value = false;
  if (overviewHighlightedPoiId) {
    viewer.value?.clearHighlight();
    overviewHighlightedPoiId = null;
  }
}

// 实体签名表，用于增量 diff。模型地址单独记录，避免初次加载把每个模型都当成「刚换源」。
const entitySigs = new Map<string, string>();
const entityUrls = new Map<string, string>();
let viewerEpoch = 0;
let mountedMode = '';
let bootstrapping = true;
let initialFramed = false;

function componentModelUrl(component: SceneComponentInstance): string {
  const config = component.componentConfig ?? {};
  const url = config.modelUrl ?? config.url;
  return typeof url === 'string' ? url : '';
}

function engineMode(): string {
  return `${store.engineConfig.cesium.enabled !== false}:${store.engineConfig.threejs.enabled !== false}`;
}

function revealDesignBoard(): void {
  const root = rootRef.value;
  if (!root) return;
  const viewW = root.clientWidth;
  const viewH = root.clientHeight;
  if (!viewW || !viewH) return;
  const boardW = engineConfig.value.canvas?.width ?? 1920;
  const boardH = engineConfig.value.canvas?.height ?? 1080;
  const scale = store.canvasScale;
  const centerX = store.canvasOffset.x + (boardW * scale) / 2;
  const centerY = store.canvasOffset.y + (boardH * scale) / 2;
  const margin = 48;
  const visible =
    centerX > margin && centerY > margin && centerX < viewW - margin && centerY < viewH - margin;
  if (visible) return;
  store.fitScreen(viewW, viewH);
  void nextTick(() => viewer.value?.resize());
}

function entitySig(c: SceneComponentInstance): string {
  return JSON.stringify({
    p: c.position,
    cfg: c.componentConfig,
    v: c.visible,
    l: c.layerId,
    t: c.componentType,
  });
}

function reconcileEntities(): void {
  const v = viewer.value;
  if (!v) return;
  const current = new Map(store.components.map((c) => [c.id, c]));
  for (const id of [...entitySigs.keys()]) {
    if (!current.has(id)) {
      v.removeEntity(id);
      entitySigs.delete(id);
      entityUrls.delete(id);
      store.clearModelRuntime(id);
    }
  }
  for (const c of store.components) {
    const s = entitySig(c);
    const existed = entitySigs.has(c.id);
    const nextUrl = componentModelUrl(c);
    const prevUrl = entityUrls.get(c.id) ?? '';
    if (!existed || entitySigs.get(c.id) !== s) {
      if (existed) v.updateEntity(c.id, deepClone(c));
      else void v.addEntity(deepClone(c));
      entitySigs.set(c.id, s);
    }
    if (!bootstrapping && c.componentType === 'MODEL_3D' && nextUrl && nextUrl !== prevUrl) {
      store.pendingModelFocusId = c.id;
    }
    entityUrls.set(c.id, nextUrl);
  }
}

function focusReadyModel(id: string): void {
  const current = viewer.value;
  if (!current) return;
  if (!store.selectedIds.includes(id) || !store.components.some((item) => item.id === id)) {
    store.pendingModelFocusId = null;
    return;
  }
  revealDesignBoard();
  fitModel(current, id);
  store.pendingModelFocusId = null;
}

function onEntityReady(payload: { id: string; url?: string; animations?: string[] }): void {
  store.setModelRuntime(payload.id, {
    status: 'ready',
    url: payload.url,
    reason: undefined,
    animations: payload.animations ?? [],
  });
  if (store.pendingModelFocusId === payload.id) {
    focusReadyModel(payload.id);
    return;
  }
  if (!initialFramed && isPure3D(store.engineConfig)) {
    initialFramed = true;
    revealDesignBoard();
    if (viewer.value) frameModels(viewer.value);
  }
}

function onEntityState(payload: {
  id: string;
  status: string;
  url?: string;
  reason?: string;
}): void {
  store.setModelRuntime(payload.id, {
    status: payload.status,
    url: payload.url,
    reason: payload.reason,
  });
}

function onEntityError(payload: { id: string; url?: string; reason?: string }): void {
  store.setModelRuntime(payload.id, {
    status: 'error',
    url: payload.url,
    reason: payload.reason || '模型加载失败',
  });
  if (store.pendingModelFocusId === payload.id) store.pendingModelFocusId = null;
}

// -------------------------------------------------------------- 引擎事件
function onPick(res: { entityId?: string }): void {
  if (res.entityId) store.selectNodes([res.entityId]);
  else store.clearSelection();
}
function onStats(s: PerfStats): void {
  store.perfStats = s;
}
let degradeNotified = false;
function onDegrade(): void {
  // applyConfig 会把 LOD 降级档位清零，CI 软渲染会反复触发；同一会话只提示一次
  if (degradeNotified) return;
  degradeNotified = true;
  toast.warning('渲染性能不足，已自动降级以保证流畅');
}

// -------------------------------------------------------------- 配置监听（防抖 300ms）
const applyConfigDebounced = debounce(() => {
  const v = viewer.value;
  if (!v || engineMode() !== mountedMode) return;
  void v.applyConfig(deepClone(store.engineConfig));
}, 300);

async function mountViewer(): Promise<void> {
  const container = threeRef.value;
  if (!container) return;
  const epoch = ++viewerEpoch;
  const previous = viewer.value;
  viewer.value = null;
  previous?.destroy();
  degradeNotified = false;
  entitySigs.clear();
  entityUrls.clear();
  store.clearModelRuntime();
  initialFramed = false;
  bootstrapping = true;
  const mode = engineMode();
  let created: TwinViewer;
  try {
    created = await TwinViewer.create({
      container,
      config: deepClone(store.engineConfig),
      resolveIonEndpoint: (assetId) => fetchIonAssetEndpoint(assetId),
      onError: (detail) => {
        const msg =
          detail && typeof detail === 'object' && 'message' in detail
            ? String((detail as { message?: unknown }).message ?? '')
            : '';
        if (msg) toast.error(msg);
      },
    });
  } catch {
    if (epoch === viewerEpoch) toast.error('三维引擎初始化失败');
    return;
  }
  if (epoch !== viewerEpoch) {
    created.destroy();
    return;
  }
  viewer.value = created;
  mountedMode = mode;
  created.on('click', onPick);
  created.on('stats', onStats);
  created.on('degrade', onDegrade);
  created.on('poi-updated', refreshResolvedPoiPositions);
  created.on('entity-added', refreshResolvedPoiPositions);
  created.on('entity-removed', refreshResolvedPoiPositions);
  created.on('camera-change', (view) => store.setCurrentCamera(view));
  created.on('entity-ready' as TwinEventName, onEntityReady);
  created.on('entity-state' as TwinEventName, onEntityState);
  created.on('entity-error' as TwinEventName, onEntityError);
  configurePure3D(created, store.engineConfig);
  if (interactionMode.value === '3d') created.setPointerEnabled(true);
  reconcileEntities();
  bootstrapping = false;
  void created.applyConfig(deepClone(store.engineConfig));
  created.resize();
}

// -------------------------------------------------------------- 生命周期
let resizeObserver: ResizeObserver | null = null;

onMounted(async () => {
  await nextTick();
  if (!threeRef.value || !rootRef.value) return;
  measure();
  // 首次进入（尚未缩放/平移过）：有内容则适配内容包围盒，空画布则回到 100% + 原点在左上角。
  // 注意不要再按 1920×1080 硬缩 —— 这是无限画布，空白场景被缩到 75% 只会让人误判画布尺寸。
  if (store.canvasScale === 1 && store.canvasOffset.x === 0 && store.canvasOffset.y === 0) {
    store.fitScreen(containerSize.value.width, containerSize.value.height);
  }
  await mountViewer();

  resizeObserver = new ResizeObserver(() => {
    measure();
    viewer.value?.resize();
  });
  resizeObserver.observe(rootRef.value);

  // 滚轮缩放（非 passive，以便 preventDefault）
  rootRef.value.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('keydown', onSpaceDown);
  window.addEventListener('keyup', onSpaceUp);
});

onBeforeUnmount(() => {
  viewerEpoch += 1;
  rootRef.value?.removeEventListener('wheel', onWheel);
  window.removeEventListener('keydown', onSpaceDown);
  window.removeEventListener('keyup', onSpaceUp);
  resizeObserver?.disconnect();
  viewer.value?.destroy();
  viewer.value = null;
});

watch(engineConfig, applyConfigDebounced, { deep: true });
watch(engineMode, (mode, previous) => {
  if (previous !== undefined && mode !== previous) void mountViewer();
});
watch(interactionMode, (mode) => {
  const current = viewer.value;
  if (!current) return;
  if (mode === '3d') current.setPointerEnabled(true);
  else configurePure3D(current, store.engineConfig);
});
watch(components, reconcileEntities, { deep: true });
watch(
  () => store.modelFocusToken,
  () => {
    const id = store.pendingModelFocusId;
    const current = viewer.value;
    if (!id || !current) return;
    if (readModelState(current, id)?.status === 'ready') focusReadyModel(id);
  },
);
watch(
  () => store.modelSnapToken,
  () => {
    const id = store.modelSnapTarget;
    const current = viewer.value;
    const component = id ? store.components.find((item) => item.id === id) : undefined;
    if (!id || !current || !component) return;
    const snap = readGroundSnap(current, id);
    if (!snap) {
      toast.warning('模型尚未就绪，无法贴地');
      return;
    }
    store.updateComponent(
      id,
      {
        position: {
          ...component.position,
          position: snap.position,
          cartographic: snap.cartographic,
        },
      },
      'ground',
    );
  },
);
watch(
  () => store.modelRetryToken,
  () => {
    const id = store.modelRetryTarget;
    const current = viewer.value;
    const component = id ? store.components.find((item) => item.id === id) : undefined;
    if (!id || !current || !component) return;
    current.removeEntity(id);
    entitySigs.delete(id);
    entityUrls.delete(id);
    store.pendingModelFocusId = id;
    void current.addEntity(deepClone(component));
  },
);
watch(
  () => store.selectedIds,
  (ids) => {
    if (overviewHighlightedPoiId && !ids.includes(overviewHighlightedPoiId)) {
      viewer.value?.clearHighlight();
      overviewHighlightedPoiId = null;
    }
  },
  { deep: true },
);

function measure(): void {
  if (!rootRef.value) return;
  const r = rootRef.value.getBoundingClientRect();
  containerSize.value = { width: r.width, height: r.height };
}

// -------------------------------------------------------------- 缩放 / 平移 / 框选
function onWheel(e: WheelEvent): void {
  // 3D 视角模式或纯三维层：滚轮留给 3D 相机缩放，不拦截或平移 2D 画布。
  if (
    interactionMode.value === '3d' ||
    eventHitsPure3DLayer(e.target, threeRef.value, store.engineConfig)
  ) {
    return;
  }
  // Ctrl + 滚轮：以鼠标位置为中心缩放
  if (e.ctrlKey) {
    e.preventDefault();
    const rect = rootRef.value!.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const old = store.canvasScale;
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    const next = clamp(old * factor, 0.1, 4);
    const wx = (mx - store.canvasOffset.x) / old;
    const wy = (my - store.canvasOffset.y) / old;
    store.setCanvasOffset(mx - wx * next, my - wy * next);
    store.setCanvasScale(next);
    return;
  }
  // 普通滚轮：平移画布（Shift 横向）——无限画布的标准手感
  e.preventDefault();
  const dx = e.shiftKey ? -e.deltaY : -e.deltaX;
  const dy = e.shiftKey ? 0 : -e.deltaY;
  store.setCanvasOffset(store.canvasOffset.x + dx, store.canvasOffset.y + dy);
}

const pan = useCanvasPan({
  onPan: (dx, dy) => {
    store.setCanvasOffset(store.canvasOffset.x + dx, store.canvasOffset.y + dy);
  },
});

function onRootMouseDown(e: MouseEvent): void {
  // 3D 视角模式或纯三维层：指针交给三维相机旋转/平移/拾取，不触发 2D 框选。
  if (
    interactionMode.value === '3d' ||
    eventHitsPure3DLayer(e.target, threeRef.value, store.engineConfig)
  ) {
    return;
  }
  // 中键或空格 + 左键：平移
  if (e.button === 1 || (spaceDown.value && e.button === 0)) {
    e.preventDefault();
    pan.startPan(e);
    return;
  }
  if (e.button !== 0) return;
  const rect = rootRef.value!.getBoundingClientRect();
  const startX = e.clientX - rect.left;
  const startY = e.clientY - rect.top;
  let moved = false;
  const move = (ev: MouseEvent) => {
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    if (Math.abs(x - startX) > 2 || Math.abs(y - startY) > 2) moved = true;
    boxRect.value = {
      x: Math.min(startX, x),
      y: Math.min(startY, y),
      w: Math.abs(x - startX),
      h: Math.abs(y - startY),
    };
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    const r = boxRect.value;
    boxRect.value = null;
    if (moved && r) selectInBox(r, rect);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

function selectInBox(r: { x: number; y: number; w: number; h: number }, rect: DOMRect): void {
  // 用 DOM 命中区（.node-hit）的屏幕矩形直接与选框做交集判定。
  // 组件显示位置 = 命中区位置，二者天然一致；不再经过「屏幕↔设计坐标」换算，
  // 彻底避免缩放/平移/容器偏移带来的错位。boxRect 为 rootRef 局部坐标，加回 rect 即屏幕坐标。
  const box = {
    left: r.x + rect.left,
    top: r.y + rect.top,
    right: r.x + r.w + rect.left,
    bottom: r.y + r.h + rect.top,
  };
  const ids: string[] = [];
  rootRef.value?.querySelectorAll<HTMLElement>('.node-hit[data-id]').forEach((el) => {
    const b = el.getBoundingClientRect();
    if (b.left < box.right && b.right > box.left && b.top < box.bottom && b.bottom > box.top) {
      const id = el.dataset.id;
      if (id) ids.push(id);
    }
  });
  store.selectNodes(ids);
}

function onSpaceDown(e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (e.code === 'Space') {
    spaceDown.value = true;
    e.preventDefault();
  }
}
function onSpaceUp(e: KeyboardEvent): void {
  if (e.code === 'Space') spaceDown.value = false;
}

// -------------------------------------------------------------- 拖放（库 → 画布）
const drop = useCanvasDrop(rootRef, {
  getScale: () => store.canvasScale,
  getOffset: () => store.canvasOffset,
  onDrop: (point: Point, payload: LibraryDragPayload) => {
    if (payload.widgetType) {
      store.addWidget(payload.widgetType, point);
    } else if (payload.componentId) {
      // 三维组件落到画布：屏幕点转地理坐标较复杂，这里以默认地理锚点添加
      void store.add3DComponent(payload.componentId);
    }
  },
});

// -------------------------------------------------------------- 样式
const canvasW = computed(() => engineConfig.value.canvas?.width ?? 1920);
const canvasH = computed(() => engineConfig.value.canvas?.height ?? 1080);

/** 设计表面尺寸与场景配置一致，并随编辑器视口平移、缩放。 */
const surfaceStyle = computed<Record<string, string>>(() => ({
  width: `${canvasW.value}px`,
  height: `${canvasH.value}px`,
  transform: `translate(${canvasOffset.value.x}px, ${canvasOffset.value.y}px) scale(${canvasScale.value})`,
  transformOrigin: '0 0',
  pointerEvents: 'none',
}));

/** 网格已并入 design-surface 的背景（design 空间，随 showGrid 开关），见 surfaceStyle。 */

/** 画布完全空白时给一句引导，避免用户面对一片黑不知道从哪开始 */
const isEmptyCanvas = computed(
  () => page.value.nodes.length === 0 && components.value.length === 0,
);

const boxStyle = computed<Record<string, string>>(() => ({
  position: 'absolute',
  left: `${boxRect.value?.x ?? 0}px`,
  top: `${boxRect.value?.y ?? 0}px`,
  width: `${boxRect.value?.w ?? 0}px`,
  height: `${boxRect.value?.h ?? 0}px`,
}));
</script>

<template>
  <div
    ref="rootRef"
    class="scene-canvas"
    @mousedown="onRootMouseDown"
    @dragover="drop.onDragOver"
    @dragleave="drop.onDragLeave"
    @drop="drop.onDrop"
  >
    <!-- 场景设计画布：三维层和组件随画布一同缩放、平移。 -->
    <div class="design-surface" :style="surfaceStyle">
      <!-- 三维层（Cesium + Three 双引擎画布）作为画布底板，置于 2D 组件之下 -->
      <div ref="threeRef" class="three-layer" />
      <WidgetCanvasLayer @update:guides="(g) => (guides = g)" />
      <SelectionOverlay v-if="interactionMode === '2d' && !hide2DOverlay" :scale="canvasScale" />
      <span class="board-size-label">{{ canvasW }} × {{ canvasH }}</span>
    </div>

    <!-- 空画布引导 -->
    <div v-if="isEmptyCanvas" class="canvas-empty">
      <b>空白画布</b>
      <span>从左侧「组件库」拖入组件开始搭建，画布固定 1920×1080，组件可随意摆放</span>
    </div>

    <!-- 屏幕空间叠层 -->
    <CanvasRuler
      v-if="showRuler"
      :scale="canvasScale"
      :offset-x="canvasOffset.x"
      :offset-y="canvasOffset.y"
      :width="containerSize.width"
      :height="containerSize.height"
      :canvas-width="canvasW"
      :canvas-height="canvasH"
    />
    <AlignGuides
      :guides="guides"
      :scale="canvasScale"
      :offset-x="canvasOffset.x"
      :offset-y="canvasOffset.y"
      :width="containerSize.width"
      :height="containerSize.height"
    />
    <div v-if="boxRect" class="box-select" :style="boxStyle" />

    <!-- 二维总览开关与浮窗（关闭即卸载释放 OpenLayers 资源） -->
    <div class="overview-dock" @mousedown.stop @wheel.stop>
      <button
        v-if="
          store.selectedNode?.kind === '3D' && store.selectedNode.data.componentType === 'MODEL_3D'
        "
        type="button"
        class="overview-toggle"
        title="聚焦选中的三维模型"
        @click="store.requestModelFocus(store.selectedNode.id)"
      >
        聚焦模型
      </button>
      <button
        type="button"
        class="overview-toggle"
        :class="{ active: showOverview }"
        :title="showOverview ? '关闭二维总览' : '打开 OpenLayers 二维总览'"
        data-testid="editor-toggle-overview-btn"
        @click="showOverview ? handleCloseOverview() : (showOverview = true)"
      >
        <IconBase name="map" :size="14" />
        <span>二维总览</span>
      </button>
      <PoiOverviewPanel
        v-if="showOverview"
        :components="components"
        :engine-config="engineConfig"
        :camera="viewer"
        :resolved-positions="resolvedPoiPositions"
        :selected-poi-id="selectedPoiId"
        @select-poi="handleOverviewSelectPoi"
        @close="handleCloseOverview"
      />
    </div>

    <!-- 缩放提示 -->
    <div class="canvas-hint">
      {{
        interactionMode === '3d'
          ? '3D 视角模式：左键旋转 · 右键平移 · 滚轮缩放 · 点击拾取三维实体'
          : '滚轮平移 · Ctrl+滚轮缩放 · 空格拖拽平移 · 拖拽空白框选'
      }}
    </div>
  </div>
</template>

<style scoped>
.scene-canvas {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background: #070b14;
  cursor: default;
}
.three-layer {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: auto;
}
.design-surface {
  position: absolute;
  left: 0;
  top: 0;
  background-color: #0b1220;
  outline: 1px solid rgba(0, 200, 224, 0.35);
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.4),
    0 12px 40px rgba(0, 0, 0, 0.55);
  overflow: hidden;
  z-index: 1;
}
/* 画布尺寸标签：贴在板左上角，标明这是固定的 1920×1080 设计区 */
.board-size-label {
  position: absolute;
  left: 0;
  top: 0;
  padding: 2px 8px;
  font-size: 11px;
  line-height: 16px;
  color: rgba(0, 234, 255, 0.75);
  background: rgba(11, 18, 32, 0.7);
  border-right: 1px solid rgba(0, 200, 224, 0.25);
  border-bottom: 1px solid rgba(0, 200, 224, 0.25);
  border-radius: 0 0 6px 0;
  pointer-events: none;
  user-select: none;
  z-index: 2;
}
/* 空画布引导 */
.canvas-empty {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  pointer-events: none;
  user-select: none;
  font-size: 13px;
  color: rgba(207, 232, 255, 0.5);
}
.canvas-empty b {
  font-size: 16px;
  letter-spacing: 1px;
  color: rgba(0, 234, 255, 0.75);
}
.box-select {
  position: absolute;
  border: 1px solid #00eaff;
  background: rgba(0, 234, 255, 0.12);
  z-index: 6;
  pointer-events: none;
}
.canvas-hint {
  position: absolute;
  right: 12px;
  bottom: 10px;
  font-size: 11px;
  color: rgba(207, 232, 255, 0.5);
  z-index: 6;
  pointer-events: none;
  user-select: none;
}
.overview-dock {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 12;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.overview-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid rgba(56, 189, 248, 0.32);
  background: rgba(8, 18, 34, 0.86);
  color: #cbd5e1;
  font-size: 12px;
  cursor: pointer;
  backdrop-filter: blur(6px);
  transition:
    background 0.15s,
    color 0.15s,
    border-color 0.15s;
}
.overview-toggle:hover,
.overview-toggle.active {
  background: rgba(14, 116, 144, 0.36);
  border-color: rgba(56, 189, 248, 0.72);
  color: #ffffff;
}
</style>
