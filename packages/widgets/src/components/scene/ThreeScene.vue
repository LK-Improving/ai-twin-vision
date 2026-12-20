<script setup lang="ts">
/**
 * 画布上的局部三维沙盘。一个组件一个 SandboxSession，不碰 TwinViewer。
 * 编辑态默认不接指针，选中后由「轨道交互」打开 Orbit，避免和拖拽、缩放抢事件。
 * 预览态始终允许在本矩形内旋转。指针不会冒到整块画布。
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type ComputedRef } from 'vue';
import type { Vector3Like } from '@dt/shared-types';
import { SandboxSession, type SandboxModel } from '@dt/rendering-engine';

const props = defineProps<{
  config?: Record<string, unknown>;
}>();

const runtime = inject<ComputedRef<boolean>>(
  'dt-widget-runtime',
  computed(() => false),
);
const live = inject<ComputedRef<boolean>>(
  'dt-widget-live',
  computed(() => true),
);
const host = ref<HTMLElement | null>(null);
let session: SandboxSession | null = null;
let observer: ResizeObserver | null = null;

const interactionAllowed = inject<ComputedRef<boolean>>(
  'dt-widget-interaction-allowed',
  computed(() => true),
);
const orbitOn = computed(
  () => interactionAllowed.value && (runtime.value || props.config?.orbit === true),
);

function readVec(value: unknown): Vector3Like | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (![row.x, row.y, row.z].every((item) => typeof item === 'number' && Number.isFinite(item))) {
    return undefined;
  }
  return { x: row.x as number, y: row.y as number, z: row.z as number };
}

function readModels(config: Record<string, unknown> | undefined): SandboxModel[] {
  const raw = config?.models;
  const list: SandboxModel[] = [];
  if (Array.isArray(raw)) {
    raw.forEach((item, index) => {
      if (!item || typeof item !== 'object') return;
      const row = item as Record<string, unknown>;
      const url = typeof row.url === 'string' ? row.url.trim() : '';
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `model-${index + 1}`;
      list.push({
        id,
        url: url || undefined,
        position: readVec(row.position),
        rotation: readVec(row.rotation),
        scale: readVec(row.scale) ?? (typeof row.scale === 'number' ? row.scale : undefined),
        axis: row.axis === 'Z_UP' ? 'Z_UP' : 'Y_UP',
      });
    });
  }
  if (list.length > 0) return list;
  const modelUrl = typeof config?.modelUrl === 'string' ? config.modelUrl.trim() : '';
  if (modelUrl) return [{ id: 'model', url: modelUrl }];
  return [{ id: 'placeholder' }];
}

function backgroundOptions(): { transparent: boolean; color?: string } {
  const color = props.config?.background;
  return {
    transparent: props.config?.transparent !== false,
    color: typeof color === 'string' ? color : undefined,
  };
}

function syncPointer(): void {
  session?.setPointerEnabled(orbitOn.value);
}

function syncSize(): void {
  const el = host.value;
  if (!session || !el) return;
  if (el.clientWidth < 2 || el.clientHeight < 2) {
    session.setRenderingEnabled(false);
    return;
  }
  session.setRenderingEnabled(true);
  session.resize();
}

function holdPointer(event: Event): void {
  // 轨道开启时，滚轮和拖拽都停在视口内，不能再冒泡去平移或缩放编辑器画布。
  if (orbitOn.value) event.stopPropagation();
}

onMounted(() => {
  const el = host.value;
  if (!el || !live.value) return;
  const background = backgroundOptions();
  session = new SandboxSession({
    container: el,
    transparent: background.transparent,
    background: background.color,
  });
  syncPointer();
  void session.setModels(readModels(props.config));
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => syncSize());
    observer.observe(el);
  }
  syncSize();
});

watch(orbitOn, () => syncPointer());
watch(
  () => JSON.stringify(readModels(props.config)),
  () => {
    void session?.setModels(readModels(props.config));
  },
);
watch(
  () => `${props.config?.transparent !== false}|${String(props.config?.background ?? '')}`,
  () => session?.setBackground(backgroundOptions()),
);

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  session?.destroy();
  session = null;
});
</script>

<template>
  <div
    v-if="live"
    ref="host"
    class="dt-three-scene"
    :class="{ 'is-orbit': orbitOn }"
    @mousedown="holdPointer"
    @pointerdown="holdPointer"
    @wheel="holdPointer"
  />
  <div v-else class="dt-three-scene dt-three-scene--static">三维沙盘</div>
</template>

<style scoped>
.dt-three-scene {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  position: relative;
  overflow: hidden;
  pointer-events: none;
}
.dt-three-scene.is-orbit {
  pointer-events: auto;
}
.dt-three-scene--static {
  display: grid;
  place-items: center;
  color: #9ec9dc;
  font: 12px/1.4 sans-serif;
  background: rgba(8, 20, 36, 0.35);
}
</style>
