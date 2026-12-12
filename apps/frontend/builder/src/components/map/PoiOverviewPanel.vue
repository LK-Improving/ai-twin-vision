<script setup lang="ts">
/**
 * OpenLayers 二维总览浮窗，可与可用的 Cesium 相机连续联动。
 *
 * - 与三维场景展示同一批 POI（通过 extractOverviewPois 统一解析 WGS84 坐标）；
 * - 点击二维地图上的 POI 标记或下方列表项，触发 select-poi 事件由父级定位三维场景；
 * - 组件卸载时通过 OlOverviewMap.destroy() 彻底释放 OpenLayers Map/图层/监听/Observer；
 * - 拦截面板内 mousedown / wheel 冒泡，避免在编辑器画布中误触发平移、缩放或框选。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import 'ol/ol.css';
import {
  OlOverviewMap,
  prepareOverviewPoiProjection,
  resolveOverviewBaseTileUrl,
  type OverviewCamera,
  type OverviewPoiItem,
} from '@dt/rendering-engine';
import type { Cartographic, EngineConfig, SceneComponentInstance } from '@dt/shared-types';
import IconBase from '@/components/ui/IconBase.vue';

const props = withDefaults(
  defineProps<{
    components: readonly SceneComponentInstance[];
    engineConfig?: EngineConfig | null;
    camera?: OverviewCamera | null;
    /** 引擎实时解算出的 POI 坐标（绑定/自动吸附到三维模型时保持二三维同源） */
    resolvedPositions?: ReadonlyMap<string, Cartographic> | Record<string, Cartographic> | null;
    selectedPoiId?: string | null;
    title?: string;
  }>(),
  {
    engineConfig: null,
    resolvedPositions: null,
    selectedPoiId: null,
    title: '二维总览',
  },
);

const emit = defineEmits<{
  (e: 'select-poi', poi: OverviewPoiItem): void;
  (e: 'close'): void;
}>();

const mapContainerRef = ref<HTMLDivElement | null>(null);
const mapInstance = shallowRef<OlOverviewMap | null>(null);
const activePoiId = ref<string | null>(props.selectedPoiId ?? null);

const anchor = computed(
  () => props.engineConfig?.threejs?.anchor ?? props.engineConfig?.cesium?.initialView,
);

const projection = shallowRef<Awaited<ReturnType<typeof prepareOverviewPoiProjection>>>();
watch(
  () =>
    prepareOverviewPoiProjection(props.components, {
      anchor: anchor.value,
      layers: props.engineConfig?.layers,
    }),
  (next, _, onCleanup) => {
    if (typeof next === 'function') {
      projection.value = next;
      return;
    }
    let current = true;
    onCleanup(() => {
      current = false;
    });
    void next.then((resolved) => {
      if (current) projection.value = resolved;
    });
  },
  { immediate: true },
);
const pois = computed(() => projection.value?.(props.resolvedPositions ?? undefined) ?? []);

const tileUrl = computed(() => resolveOverviewBaseTileUrl(props.engineConfig));

function handleSelectPoi(poi: OverviewPoiItem): void {
  mapInstance.value?.cancelViewMove();
  activePoiId.value = poi.id;
  mapInstance.value?.setSelectedPoi(poi.id);
  emit('select-poi', poi);
}

function handleListClick(poi: OverviewPoiItem): void {
  if (!props.camera?.hasOverviewCamera) mapInstance.value?.centerOnPoi(poi.id, 16);
  handleSelectPoi(poi);
}

function handleFitAll(): void {
  mapInstance.value?.fitToPois();
}

function formatCoord(val: number): string {
  return val.toFixed(4);
}

function mountMap(): void {
  const el = mapContainerRef.value;
  if (!el) return;
  mapInstance.value?.destroy();
  mapInstance.value = new OlOverviewMap({
    container: el,
    pois: pois.value,
    initialCenter: anchor.value
      ? { longitude: anchor.value.longitude, latitude: anchor.value.latitude, zoom: 13 }
      : undefined,
    tileUrl: tileUrl.value,
    onSelectPoi: handleSelectPoi,
  });
  mapInstance.value.connectCamera(props.camera ?? null);
  if (activePoiId.value) {
    mapInstance.value.setSelectedPoi(activePoiId.value);
  }
}

onMounted(mountMap);

watch(
  () => props.camera,
  (camera) => mapInstance.value?.connectCamera(camera ?? null),
);

watch(
  pois,
  (nextPois, prevPois) => {
    const shouldAutoFit =
      !props.camera?.hasOverviewCamera && (prevPois?.length ?? 0) === 0 && nextPois.length > 0;
    mapInstance.value?.setPois(nextPois, { fit: shouldAutoFit });
    if (activePoiId.value) mapInstance.value?.setSelectedPoi(activePoiId.value);
  },
  { deep: false },
);

watch(
  () => props.selectedPoiId,
  (id) => {
    activePoiId.value = id ?? null;
    mapInstance.value?.setSelectedPoi(activePoiId.value);
  },
);

let tileRebuildTimer: ReturnType<typeof setTimeout> | null = null;
watch(tileUrl, () => {
  // 防抖重建 OpenLayers 实例，避免编辑 XYZ URL 时逐字销毁重建
  if (tileRebuildTimer) clearTimeout(tileRebuildTimer);
  tileRebuildTimer = setTimeout(() => {
    tileRebuildTimer = null;
    if (mapContainerRef.value) mountMap();
  }, 300);
});

onBeforeUnmount(() => {
  if (tileRebuildTimer) {
    clearTimeout(tileRebuildTimer);
    tileRebuildTimer = null;
  }
  mapInstance.value?.destroy();
  mapInstance.value = null;
});
</script>

<template>
  <section class="ol-overview-panel" data-testid="ol-overview-panel" @mousedown.stop @wheel.stop>
    <header class="ol-head">
      <div class="ol-title">
        <IconBase name="map" :size="14" />
        <span>{{ title }}</span>
        <span class="ol-count">{{ pois.length }} POI</span>
      </div>
      <div class="ol-ops">
        <button type="button" class="ol-icon-btn" title="适配全部 POI" @click="handleFitAll">
          <IconBase name="refresh" :size="13" />
        </button>
        <button type="button" class="ol-icon-btn" title="关闭二维总览" @click="emit('close')">
          <IconBase name="close" :size="13" />
        </button>
      </div>
    </header>

    <div class="ol-map-wrap">
      <div ref="mapContainerRef" class="ol-map-canvas" />
      <div v-if="pois.length === 0" class="ol-empty-tip">当前场景暂无可展示的 POI 标注</div>
    </div>

    <div v-if="pois.length > 0" class="ol-poi-list">
      <button
        v-for="poi in pois"
        :key="poi.id"
        type="button"
        class="ol-poi-item"
        :class="{ active: activePoiId === poi.id }"
        :data-poi-id="poi.id"
        @click="handleListClick(poi)"
      >
        <i class="ol-poi-dot" :style="{ backgroundColor: poi.color }" />
        <span class="ol-poi-label">{{ poi.label }}</span>
        <span class="ol-poi-coord">
          {{ formatCoord(poi.longitude) }}, {{ formatCoord(poi.latitude) }}
        </span>
      </button>
    </div>
  </section>
</template>

<style scoped>
.ol-overview-panel {
  width: 340px;
  display: flex;
  flex-direction: column;
  background: rgba(6, 15, 30, 0.92);
  border: 1px solid rgba(56, 189, 248, 0.35);
  border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
  color: #e2e8f0;
  backdrop-filter: blur(8px);
  overflow: hidden;
  user-select: none;
}

.ol-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(15, 23, 42, 0.72);
}

.ol-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: #f1f5f9;
}

.ol-count {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: #38bdf8;
  background: rgba(56, 189, 248, 0.14);
}

.ol-ops {
  display: flex;
  align-items: center;
  gap: 4px;
}

.ol-icon-btn {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}

.ol-icon-btn:hover {
  background: rgba(148, 163, 184, 0.16);
  color: #f8fafc;
}

.ol-map-wrap {
  position: relative;
  width: 100%;
  height: 220px;
  background: radial-gradient(circle at 50% 45%, #0c1f38 0%, #050c19 100%);
}

.ol-map-canvas {
  width: 100%;
  height: 100%;
}

.ol-empty-tip {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 10px;
  padding: 6px 10px;
  border-radius: 6px;
  text-align: center;
  font-size: 11px;
  color: #94a3b8;
  background: rgba(2, 6, 23, 0.78);
  border: 1px dashed rgba(148, 163, 184, 0.25);
  pointer-events: none;
}

.ol-poi-list {
  max-height: 136px;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
}

.ol-poi-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.55);
  color: #cbd5e1;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.15s,
    border-color 0.15s;
}

.ol-poi-item:hover {
  background: rgba(30, 41, 59, 0.85);
  color: #f8fafc;
}

.ol-poi-item.active {
  background: rgba(14, 116, 144, 0.28);
  border-color: rgba(56, 189, 248, 0.65);
  color: #ffffff;
}

.ol-poi-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.ol-poi-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ol-poi-coord {
  font-size: 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #94a3b8;
  flex-shrink: 0;
}
</style>
