<script setup lang="ts">
/**
 * 图层树面板。
 * 顶层按 layers（GIS / 精细模型 / 大屏面板）分组，下挂三维实例与 2D 节点。
 * 支持搜索、画布选中后展开祖先并滚动定位、点选 / 多选、显隐、锁定、拖拽排序、右键菜单、重命名。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useEditorStore } from '@/stores/editor';
import type { WidgetNode, SceneComponentInstance, SceneLayer } from '@dt/shared-types';
import { getWidget } from '@dt/widgets';
import IconBase from '@/components/ui/IconBase.vue';
import OutlineNode from './OutlineNode.vue';

const store = useEditorStore();
const { layers, selectedIds, page, components } = storeToRefs(store);

interface TreeItem {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  locked: boolean;
  children?: TreeItem[];
  kind: '3D' | '2D';
}

function mapNode(n: WidgetNode): TreeItem {
  const def = getWidget(n.type);
  return {
    id: n.id,
    name: n.name || def?.name || n.type,
    type: n.type,
    visible: n.visible !== false,
    locked: !!n.locked,
    kind: '2D',
    children: n.children?.map(mapNode),
  };
}

const grouped = computed(() =>
  layers.value
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((layer) => {
      const items: TreeItem[] = [];
      if (layer.engine === 'DOM') {
        items.push(...page.value.nodes.filter((n) => n.layerId === layer.id).map(mapNode));
      } else {
        items.push(
          ...components.value
            .filter((c) => c.layerId === layer.id)
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map((c: SceneComponentInstance): TreeItem => ({
              id: c.id,
              name:
                c.name ||
                store.getComponentItem(c.componentId)?.name ||
                c.componentType ||
                '三维组件',
              type: c.componentType || '',
              visible: c.visible !== false,
              locked: !!c.locked,
              kind: '3D',
            })),
        );
      }
      return { layer, items };
    }),
);

const keyword = ref('');
const collapsedIds = ref<string[]>([]);
const scrollEl = ref<HTMLElement | null>(null);

function itemMatches(item: TreeItem, query: string): boolean {
  return item.name.toLowerCase().includes(query) || item.type.toLowerCase().includes(query);
}

function filterItems(items: TreeItem[], query: string, keep: Set<string>): TreeItem[] {
  const out: TreeItem[] = [];
  for (const item of items) {
    const children = item.children ? filterItems(item.children, query, keep) : [];
    const matched = itemMatches(item, query);
    if (matched || keep.has(item.id) || children.length > 0) {
      out.push({
        ...item,
        children: matched ? item.children : children,
      });
    }
  }
  return out;
}

function ancestorIds(id: string): string[] {
  const path: string[] = [];
  const walk = (list: WidgetNode[], parents: string[]): boolean => {
    for (const node of list) {
      if (node.id === id) {
        path.push(...parents);
        return true;
      }
      if (node.children?.length && walk(node.children, [...parents, node.id])) return true;
    }
    return false;
  };
  walk(page.value.nodes, []);
  return path;
}

const selectedKeep = computed(() => {
  const keep = new Set<string>();
  for (const id of selectedIds.value) {
    keep.add(id);
    for (const ancestor of ancestorIds(id)) keep.add(ancestor);
  }
  return keep;
});

const visibleGroups = computed(() => {
  const query = keyword.value.trim().toLowerCase();
  if (!query) return grouped.value;
  return grouped.value
    .map((group) => ({
      ...group,
      items: filterItems(group.items, query, selectedKeep.value),
    }))
    .filter((group) => group.items.length > 0);
});

function isSelected(id: string): boolean {
  return selectedIds.value.includes(id);
}

function layerOpen(id: string): boolean {
  return keyword.value.trim().length > 0 || !collapsedIds.value.includes(id);
}

function toggleCollapsed(id: string): void {
  const next = new Set(collapsedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsedIds.value = [...next];
}

function reveal(id: string): void {
  const layer = findLayerOf(id);
  const openIds = new Set([id, ...ancestorIds(id), ...(layer ? [layer.id] : [])]);
  collapsedIds.value = collapsedIds.value.filter((item) => !openIds.has(item));
}

function escapeAttr(id: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(id);
  return id.replace(/"/g, '\\"');
}

watch(selectedIds, async (ids) => {
  const id = ids[ids.length - 1];
  if (!id) return;
  reveal(id);
  await nextTick();
  const row = scrollEl.value?.querySelector(`[data-id="${escapeAttr(id)}"]`);
  if (row && typeof row.scrollIntoView === 'function') {
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
});

function onSelect(id: string, e: MouseEvent, list: TreeItem[]): void {
  if (e.ctrlKey || e.metaKey) {
    const set = new Set(selectedIds.value);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    store.selectNodes([...set]);
  } else if (e.shiftKey) {
    const ids = list.map((item) => item.id);
    const last = selectedIds.value[selectedIds.value.length - 1];
    const from = ids.indexOf(last);
    const to = ids.indexOf(id);
    if (from >= 0 && to >= 0) {
      const [start, end] = from < to ? [from, to] : [to, from];
      store.selectNodes(ids.slice(start, end + 1));
    } else {
      store.selectNodes([id]);
    }
  } else {
    store.selectNodes([id]);
  }
}

function toggleVisible(id: string): void {
  store.toggleNodeVisible(id);
}
function toggleLock(id: string): void {
  store.lockNode(id);
}

const menu = ref<{ x: number; y: number; id: string } | null>(null);
function onContext(id: string, e: MouseEvent): void {
  e.preventDefault();
  if (!isSelected(id)) store.selectNodes([id]);
  menu.value = { x: e.clientX, y: e.clientY, id };
}
function closeMenu(): void {
  menu.value = null;
}
function onDuplicate(): void {
  if (menu.value) store.duplicateNode(menu.value.id);
  closeMenu();
}
function onDelete(): void {
  if (menu.value) store.removeNodes([menu.value.id]);
  closeMenu();
}
function onRename(): void {
  if (menu.value) {
    const node = findNodeById(page.value.nodes, menu.value.id);
    const comp = components.value.find((c) => c.id === menu.value!.id);
    const value = node?.name ?? comp?.name ?? '';
    editing.value = { id: menu.value.id, value };
  }
  closeMenu();
}

function walkItems(
  items: TreeItem[],
  visit: (item: TreeItem, siblings: TreeItem[]) => boolean,
): boolean {
  for (const item of items) {
    if (visit(item, items)) return true;
    if (item.children?.length && walkItems(item.children, visit)) return true;
  }
  return false;
}

function siblingIds(id: string, items: TreeItem[]): string[] | null {
  let found: string[] | null = null;
  walkItems(items, (item, siblings) => {
    if (item.id !== id) return false;
    found = siblings.map((sibling) => sibling.id);
    return true;
  });
  return found;
}

function moveLayer(dir: 'up' | 'down' | 'top' | 'bottom'): void {
  if (!menu.value) return;
  const layer = findLayerOf(menu.value.id);
  if (!layer) return;
  const group = grouped.value.find((item) => item.layer.id === layer.id);
  const ids = group ? siblingIds(menu.value.id, group.items) : null;
  if (!ids) return;
  const index = ids.indexOf(menu.value.id);
  if (index < 0) return;
  const reordered = [...ids];
  const [it] = reordered.splice(index, 1);
  let target = index;
  if (dir === 'up') target = Math.max(0, index - 1);
  else if (dir === 'down') target = Math.min(reordered.length, index + 1);
  else if (dir === 'top') target = 0;
  else target = reordered.length;
  reordered.splice(target, 0, it);
  store.reorderLayer(layer.id, reordered);
  closeMenu();
}

function findLayerOf(id: string): SceneLayer | null {
  for (const group of grouped.value) {
    if (siblingIds(id, group.items)) return group.layer;
  }
  return null;
}

function findNodeById(list: WidgetNode[], id: string): WidgetNode | null {
  for (const n of list) {
    if (n.id === id) return n;
    if (n.children) {
      const found = findNodeById(n.children, id);
      if (found) return found;
    }
  }
  return null;
}

const dragId = ref<string | null>(null);
function onDragStart(id: string, e: DragEvent): void {
  dragId.value = id;
  e.dataTransfer?.setData('text/plain', id);
}
function onDrop(e: DragEvent, layerId: string): void {
  e.preventDefault();
  const id = dragId.value;
  dragId.value = null;
  if (!id) return;
  const group = grouped.value.find((item) => item.layer.id === layerId);
  if (!group) return;
  const ids = siblingIds(id, group.items);
  if (!ids) return;
  const from = ids.indexOf(id);
  if (from < 0) return;
  const dropEl = (e.target as HTMLElement).closest('[data-id]');
  const dropId = dropEl?.getAttribute('data-id') ?? '';
  let to = dropId ? ids.indexOf(dropId) : ids.length;
  if (to < 0) return;
  const reordered = [...ids];
  reordered.splice(from, 1);
  const insertAt = from < to ? to - 1 : to;
  reordered.splice(insertAt, 0, id);
  if (reordered.every((item, index) => item === ids[index])) return;
  store.reorderLayer(layerId, reordered);
}

const editing = ref<{ id: string; value: string } | null>(null);
function commitRename(id: string, value: string): void {
  const next = value.trim();
  editing.value = null;
  const node = findNodeById(page.value.nodes, id);
  if (node && next) {
    store.updateNode(id, { name: next }, 'rename');
  } else {
    const comp = components.value.find((c) => c.id === id);
    if (comp && next) {
      store.updateComponent(id, { name: next }, 'rename');
    }
  }
}
</script>

<template>
  <div class="outline-panel" @click="closeMenu">
    <label class="outline-search">
      <IconBase name="search" :size="14" />
      <input v-model="keyword" type="search" placeholder="搜索图层" aria-label="搜索图层" />
    </label>
    <div ref="scrollEl" class="outline-scroll">
      <p v-if="keyword.trim() && !visibleGroups.length" class="empty-hint">没有匹配的图层</p>
      <section v-for="g in visibleGroups" :key="g.layer.id" class="outline-group" @dragover.prevent>
        <div class="group-head">
          <button
            type="button"
            class="expand-btn"
            :aria-expanded="layerOpen(g.layer.id)"
            :aria-label="layerOpen(g.layer.id) ? '折叠图层' : '展开图层'"
            @click.stop="toggleCollapsed(g.layer.id)"
          >
            {{ layerOpen(g.layer.id) ? '▾' : '▸' }}
          </button>
          <span class="group-name">{{ g.layer.name }}</span>
          <IconBase
            :name="g.layer.visible ? 'eye' : 'eye-off'"
            :size="14"
            class="group-eye"
            @click.stop="store.setLayerVisible(g.layer.id, !g.layer.visible)"
          />
        </div>

        <div
          v-show="layerOpen(g.layer.id)"
          class="group-items"
          :data-layer="g.layer.id"
          @drop="onDrop($event, g.layer.id)"
        >
          <template v-if="g.layer.engine === 'DOM'">
            <OutlineNode
              v-for="item in g.items"
              :key="item.id"
              :item="item"
              :selected-ids="selectedIds"
              :collapsed-ids="collapsedIds"
              :force-open="keyword.trim().length > 0"
              :editing-id="editing?.id ?? null"
              :editing-value="editing?.value ?? ''"
              @select="(id, e) => onSelect(id, e, g.items)"
              @toggle-visible="toggleVisible"
              @toggle-lock="toggleLock"
              @toggle-expand="toggleCollapsed"
              @context="onContext"
              @dragstart="onDragStart"
              @commit-rename="commitRename"
            />
          </template>
          <div
            v-for="item in g.layer.engine !== 'DOM' ? g.items : []"
            :key="item.id"
            class="tree-row"
            :class="{ selected: isSelected(item.id), locked: item.locked }"
            :data-id="item.id"
            draggable="true"
            @click="onSelect(item.id, $event, g.items)"
            @contextmenu="onContext(item.id, $event)"
            @dragstart="onDragStart(item.id, $event)"
          >
            <IconBase name="cube" :size="14" class="item-icon" />
            <span class="item-name">{{ item.name }}</span>
            <span class="item-actions">
              <IconBase
                :name="item.visible ? 'eye' : 'eye-off'"
                :size="13"
                @click.stop="toggleVisible(item.id)"
              />
              <IconBase
                :name="item.locked ? 'lock' : 'unlock'"
                :size="13"
                @click.stop="toggleLock(item.id)"
              />
            </span>
          </div>
          <div v-if="!g.items.length" class="empty-hint">该图层暂无内容</div>
        </div>
      </section>
    </div>

    <ul
      v-if="menu"
      class="ctx-menu"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
      @click.stop
    >
      <li @click="onRename">重命名</li>
      <li @click="onDuplicate">复制</li>
      <li @click="moveLayer('up')">上移一层</li>
      <li @click="moveLayer('down')">下移一层</li>
      <li @click="moveLayer('top')">置顶</li>
      <li @click="moveLayer('bottom')">置底</li>
      <li class="danger" @click="onDelete">删除</li>
    </ul>
  </div>
</template>

<style scoped>
.outline-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
}
.outline-search {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 8px 8px 0;
  padding: 4px 8px;
  border: 1px solid #e3e8ef;
  border-radius: 8px;
  color: #adb5bd;
}
.outline-search input {
  flex: 1;
  border: 0;
  outline: none;
  background: transparent;
  font-size: 12px;
  color: #343a40;
}
.outline-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 6px 8px 16px;
}
.outline-group {
  margin-bottom: 8px;
}
.group-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 4px;
  font-size: 13px;
  font-weight: 600;
  color: #425466;
}
.group-name {
  flex: 1;
}
.group-eye {
  color: #adb5bd;
  cursor: pointer;
}
.expand-btn {
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  background: transparent;
  color: #868e96;
  cursor: pointer;
}
.group-items {
  padding-left: 8px;
  border-left: 1px dashed #eef1f5;
  min-height: 8px;
}
.tree-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  color: #495057;
}
.tree-row:hover {
  background: #f1f7ff;
}
.tree-row.selected {
  background: #e3f6ff;
  color: #0b7285;
}
.tree-row.locked {
  opacity: 0.6;
}
.item-icon {
  color: #0ca678;
  flex-shrink: 0;
}
.item-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.item-actions {
  display: none;
  gap: 4px;
  color: #adb5bd;
}
.tree-row:hover .item-actions,
.tree-row.selected .item-actions {
  display: flex;
}
.empty-hint {
  font-size: 12px;
  color: #adb5bd;
  padding: 6px 8px;
}
.ctx-menu {
  position: fixed;
  z-index: 1000;
  min-width: 120px;
  background: #fff;
  border: 1px solid #e3e8ef;
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
  list-style: none;
  margin: 0;
  padding: 4px;
  font-size: 13px;
}
.ctx-menu li {
  padding: 7px 12px;
  border-radius: 6px;
  cursor: pointer;
}
.ctx-menu li:hover {
  background: #f1f7ff;
}
.ctx-menu li.danger {
  color: #e03131;
}
</style>
