<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { WidgetNode } from '@dt/shared-types';
import { getWidget, WidgetRenderer } from '@dt/widgets';

const props = defineProps<{
  widgetType: string;
  overrides?: Record<string, unknown>;
  lazy?: boolean;
}>();
const host = ref<HTMLElement>();
const active = ref(!props.lazy);
const size = ref({ width: 0, height: 0 });
const definition = computed(() => getWidget(props.widgetType));
const node = computed<WidgetNode | undefined>(() => {
  const d = definition.value;
  if (!d) return;
  const config = { ...d.previewProps, ...props.overrides };
  if (d.type === 'VIDEO') config.autoplay = false;
  return {
    id: 'thumbnail',
    name: d.name,
    type: d.type,
    rect: { ...d.defaultRect, x: 0, y: 0 },
    props: config,
  };
});
const scale = computed(() => {
  const rect = node.value?.rect;
  return rect ? Math.min(size.value.width / rect.width, size.value.height / rect.height) : 0;
});
let intersection: IntersectionObserver | undefined;
let resize: ResizeObserver | undefined;
function measure(): void {
  if (host.value) size.value = { width: host.value.clientWidth, height: host.value.clientHeight };
}
onMounted(() => {
  if (!host.value) return;
  measure();
  if (typeof ResizeObserver !== 'undefined') {
    resize = new ResizeObserver(measure);
    resize.observe(host.value);
  } else window.addEventListener('resize', measure);
  if (props.lazy && typeof IntersectionObserver !== 'undefined') {
    intersection = new IntersectionObserver(([entry]) => {
      active.value = entry.isIntersecting;
    });
    intersection.observe(host.value);
  } else active.value = true;
});
onBeforeUnmount(() => {
  intersection?.disconnect();
  resize?.disconnect();
  window.removeEventListener('resize', measure);
});
</script>

<template>
  <div ref="host" class="widget-thumb" aria-hidden="true" inert>
    <div
      v-if="active && node && scale > 0"
      class="widget-thumb__surface"
      :style="{
        width: `${node.rect.width}px`,
        height: `${node.rect.height}px`,
        transform: `translate(-50%, -50%) scale(${scale})`,
      }"
    >
      <WidgetRenderer
        :key="node.type"
        :node="node"
        :data="
          node.props.data ??
          (node.type === 'TABLE' ? node.props.rows : undefined) ??
          definition?.previewData
        "
        fill
        :live="false"
      />
    </div>
  </div>
</template>

<style scoped>
.widget-thumb {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  contain: layout paint;
  pointer-events: none;
  background: radial-gradient(ellipse at center, #17314b, #091726);
}
.widget-thumb__surface {
  position: absolute;
  left: 50%;
  top: 50%;
}
</style>
