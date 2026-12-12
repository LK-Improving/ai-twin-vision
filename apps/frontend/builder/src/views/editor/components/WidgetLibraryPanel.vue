<script setup lang="ts">
/**
 * 组件库面板。
 * - 2D 组件：来自 @dt/widgets 的 widgetGroups（按大类分组、可折叠、可搜索）。
 * - 三维组件：来自 GET /components（按 category 分组），可拖拽到画布，双击直接添加。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import WidgetThumbPreview from '@/components/WidgetThumbPreview.vue';
import { widgetGroups, type WidgetDefinition } from '@dt/widgets';
import { useEditorStore } from '@/stores/editor';
import { encodeDragPayload } from '@/composables/useEditorDnd';
import type { ComponentListItem } from '@dt/shared-types';
import { ComponentType } from '@dt/shared-types';
import BaseInput from '@/components/ui/BaseInput.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import IconBase from '@/components/ui/IconBase.vue';

const store = useEditorStore();
const keyword = ref('');
const hovering = ref<{ widget: WidgetDefinition; left: number; top: number } | null>(null);
let hoverDelay: ReturnType<typeof setTimeout> | undefined;
function hidePreview(): void {
  clearTimeout(hoverDelay);
  hovering.value = null;
}
function showPreview(event: MouseEvent | FocusEvent, widget: WidgetDefinition): void {
  hidePreview();
  const el = event.currentTarget as HTMLElement;
  hoverDelay = setTimeout(
    () => {
      if (!el.isConnected) return;
      const rect = el.getBoundingClientRect();
      const width = Math.min(280, window.innerWidth - 16);
      const left =
        rect.right + width + 16 <= window.innerWidth
          ? rect.right + 8
          : Math.max(8, rect.left - width - 8);
      hovering.value = {
        widget,
        left,
        top: Math.max(8, Math.min(rect.top, window.innerHeight - 208)),
      };
    },
    event.type === 'focus' ? 0 : 150,
  );
}
watch(keyword, hidePreview);
onBeforeUnmount(hidePreview);

/** 2D 组件分组（按搜索关键字过滤） */
const filteredGroups = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return widgetGroups
    .map((g) => ({
      ...g,
      widgets: g.widgets.filter(
        (w) => !kw || w.name.toLowerCase().includes(kw) || w.type.toLowerCase().includes(kw),
      ),
    }))
    .filter((g) => g.widgets.length > 0);
});

/** 三维/场景组件分类码 → 中文标题（与图层树命名保持一致） */
const CATEGORY_LABEL: Record<string, string> = {
  SCENE_3D: '三维场景',
  GIS_3D: 'GIS 图层',
  MODEL_3D: '精细模型',
  TILES_3D: '倾斜摄影 / 3D Tiles',
  TERRAIN: '地形',
  POI: '标注点',
  PATH: '轨迹路径',
  PARTICLE: '环境特效',
  CHART: '图表',
  UI: '界面组件',
  MEDIA: '媒体',
  CUSTOM: '自定义',
};

/**
 * 真正的三维组件类型白名单。
 * 组件目录 /components 里同时混有 2D 类型（CHART_*、TEXT、METRIC_CARD、PANEL…）与
 * 三维类型；若不过滤直接列进「三维组件」，拖到画布会创建成 3D 实例，而引擎对 DOM 类型
 * 直接跳过 → 组件永远不显示。这里按 componentType 收敛为三维类型。
 */
const THREE_COMPONENT_TYPES = new Set<string>([
  ComponentType.MODEL_3D,
  ComponentType.TILES_3D,
  ComponentType.TERRAIN,
  ComponentType.POI,
  ComponentType.PATH,
  ComponentType.PARTICLE,
]);

/** 三维组件（按 category 分组） */
const threeGroups = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  const items = store.componentCatalog.filter((c) => {
    if (!THREE_COMPONENT_TYPES.has(String(c.componentType))) return false;
    return (
      !kw || c.name.toLowerCase().includes(kw) || String(c.category).toLowerCase().includes(kw)
    );
  });
  const map = new Map<string, ComponentListItem[]>();
  for (const it of items) {
    const key = String(it.category);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(it);
  }
  return Array.from(map.entries()).map(([category, list]) => ({
    category,
    label: CATEGORY_LABEL[category] ?? category,
    widgets: list,
  }));
});

/** 三维组件总数（分组标题计数用） */
const threeCount = computed(() => threeGroups.value.reduce((n, g) => n + g.widgets.length, 0));

const expanded = ref<Record<string, boolean>>({});
function toggle(key: string): void {
  hidePreview();
  expanded.value[key] = expanded.value[key] === false;
}

function onDragStart(e: DragEvent, payload: { widgetType?: string; componentId?: string }): void {
  if (!e.dataTransfer) return;
  const data = encodeDragPayload({ source: 'library', ...payload });
  e.dataTransfer.setData('application/x-dt-widget', data);
  e.dataTransfer.setData('text/plain', data);
  e.dataTransfer.effectAllowed = 'copy';
}

/** 双击 2D 组件：添加到画布中心 */
function onWidgetDblClick(def: WidgetDefinition): void {
  store.addWidget(def.type, centerPoint());
}
/** 双击三维组件：添加到画布中心 */
function onThreeDblClick(item: ComponentListItem): void {
  void store.add3DComponent(item.id);
}

/** 画布中心的设计坐标（用于双击添加时的落点） */
function centerPoint(): { x: number; y: number } {
  const cw = store.engineConfig.canvas?.width ?? 1920;
  const ch = store.engineConfig.canvas?.height ?? 1080;
  return { x: cw / 2 - 100, y: ch / 2 - 60 };
}

function iconPath(def: WidgetDefinition): string {
  return typeof def.icon === 'string' ? def.icon : '';
}
</script>

<template>
  <div class="library-panel">
    <div class="library-search">
      <BaseInput v-model:model-value="keyword" placeholder="搜索组件 / 模型" size="sm" clearable />
    </div>

    <div class="library-scroll" @scroll="hidePreview">
      <!-- 三维组件（数字孪生核心，置顶） -->
      <section v-if="threeGroups.length" class="lib-group">
        <div class="group-head" @click="toggle('3d')">
          <IconBase
            :name="expanded['3d'] === false ? 'chevron-right' : 'chevron-down'"
            :size="14"
          />
          <span>三维组件</span>
          <span class="count">{{ threeCount }}</span>
        </div>
        <div v-show="expanded['3d'] !== false" class="group-list">
          <div v-for="g in threeGroups" :key="g.category" class="three-sub">
            <div class="three-sub-title">{{ g.label }}</div>
            <div
              v-for="item in g.widgets"
              :key="item.id"
              class="three-item"
              draggable="true"
              :title="`拖拽到画布，或双击添加：${item.name}`"
              @dragstart="onDragStart($event, { componentId: item.id })"
              @dblclick="onThreeDblClick(item)"
            >
              <IconBase name="cube" :size="16" />
              <span class="three-name">{{ item.name }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- 2D 组件 -->
      <section v-for="g in filteredGroups" :key="g.category" class="lib-group">
        <div class="group-head" @click="toggle('2d-' + g.category)">
          <IconBase
            :name="expanded['2d-' + g.category] === false ? 'chevron-right' : 'chevron-down'"
            :size="14"
          />
          <span>{{ g.label }}</span>
          <span class="count">{{ g.widgets.length }}</span>
        </div>
        <div v-show="expanded['2d-' + g.category] !== false" class="group-grid">
          <div
            v-for="w in g.widgets"
            :key="w.type"
            class="lib-item"
            draggable="true"
            tabindex="0"
            role="button"
            :aria-label="`${w.name}，回车添加`"
            @mouseenter="showPreview($event, w)"
            @focus="showPreview($event, w)"
            @mouseleave="hidePreview"
            @blur="hidePreview"
            @keydown.esc.stop="hidePreview"
            @keydown.enter.prevent="onWidgetDblClick(w)"
            @dragstart="
              hidePreview();
              onDragStart($event, { widgetType: w.type });
            "
            @dblclick="onWidgetDblClick(w)"
          >
            <svg
              viewBox="0 0 24 24"
              class="lib-icon"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
            >
              <path :d="iconPath(w)" />
            </svg>
            <span class="lib-name">{{ w.name }}</span>
          </div>
        </div>
      </section>

      <EmptyState v-if="!filteredGroups.length && !threeGroups.length" text="未找到匹配的组件" />
    </div>
    <Teleport to="body">
      <aside
        v-if="hovering"
        class="widget-hover"
        :style="{ left: `${hovering.left}px`, top: `${hovering.top}px` }"
        aria-hidden="true"
      >
        <div class="widget-hover__heading">
          <strong>{{ hovering.widget.name }}</strong>
          <span>
            {{ hovering.widget.defaultRect.width }} × {{ hovering.widget.defaultRect.height }}
          </span>
        </div>
        <div class="widget-hover__thumb">
          <WidgetThumbPreview :widget-type="hovering.widget.type" />
        </div>
      </aside>
    </Teleport>
  </div>
</template>

<style scoped>
.widget-hover {
  position: fixed;
  z-index: 1200;
  width: min(280px, calc(100vw - 16px));
  padding: 8px;
  box-sizing: border-box;
  color: #d9ebfc;
  background: #13253a;
  border: 1px solid #385777;
  border-radius: 8px;
  box-shadow: 0 8px 22px #0005;
  pointer-events: none;
}
.widget-hover__heading {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
  font-size: 12px;
}
.widget-hover__thumb {
  height: min(156px, 50vh);
}
.library-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.library-search {
  padding: 10px;
  border-bottom: 1px solid #eef1f5;
}
.library-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 4px 8px 16px;
}
.lib-group {
  margin-bottom: 6px;
}
.group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 4px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  color: #425466;
}
.group-head .count {
  margin-left: auto;
  font-weight: 400;
  color: #adb5bd;
  font-size: 12px;
}
.group-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
  padding: 4px;
}
.lib-item {
  border: 1px solid #eef1f5;
  border-radius: 8px;
  padding: 10px 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  cursor: grab;
  background: #fafcff;
  transition: all 0.15s;
  user-select: none;
}
.lib-item:hover {
  border-color: #00b8d9;
  box-shadow: 0 2px 8px rgba(0, 184, 217, 0.15);
}
.lib-icon {
  width: 26px;
  height: 26px;
  color: #0ca678;
}
.lib-name {
  font-size: 12px;
  color: #425466;
}
.group-list {
  padding: 4px;
}
.three-sub-title {
  font-size: 12px;
  color: #868e96;
  margin: 6px 2px 4px;
}
.three-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid #eef1f5;
  border-radius: 8px;
  margin-bottom: 6px;
  cursor: grab;
  background: #fafcff;
}
.three-item:hover {
  border-color: #00b8d9;
}
.three-name {
  font-size: 13px;
  color: #425466;
}
</style>
