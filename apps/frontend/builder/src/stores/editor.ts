/**
 * 编辑器状态中枢（Pinia setup store）。
 *
 * 重要约束：
 * - 引擎实例（TwinViewer）必须放在组件内，绝不放进 Pinia，避免响应式代理污染
 *   WebGL / Cesium 对象。本 store 只保存可序列化的状态。
 * - 所有结构性变更都通过 useUndoRedo 记录快照，支持 Ctrl+Z / Ctrl+Shift+Z 撤销重做。
 * - 属性/拖拽等连续操作通过 mergeKey 合并成单条历史，避免历史栈爆炸。
 */
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type {
  CameraView,
  EngineConfig,
  SceneLayer,
  SceneComponentInstance,
  Transform,
  PerfStats,
  WidgetNode,
  WidgetRect,
  PageSchema,
  PageVariable,
  EventBinding,
  EventAction,
} from '@dt/shared-types';
import {
  EMPTY_PAGE_SCHEMA,
  ComponentType,
  DEFAULT_ENGINE_CONFIG,
  ActionType,
  resolveInitialStateVars,
} from '@dt/shared-types';
import { getWidget } from '@dt/widgets';
import { useUndoRedo } from '@/composables/useUndoRedo';
import { deepClone, deepMerge, newUuid, uid } from '@/views/editor/utils/object';
import { http } from '@/services/request';
import * as sceneApi from '@/services/api/scene';
import { useToast } from '@/composables/useToast';
import type { SceneDetail, UpdateSceneRequest } from '@dt/shared-types';
import type {
  ComponentListItem,
  ComponentDetail,
  DataSourceItem,
  PageResult,
  CollabErrorPayload,
  CollabMember,
} from '@dt/shared-types';
import {
  SceneCollabSession,
  sortBase3DComponents,
  writePathValue,
  type CollabApplySource,
  type CollabBatchPatchItem,
  type CollabCanvasBase,
  type CollabNodePropertyPatch,
  type CollabStatus,
  type CollabTransport,
  type CollabWidgetAddItem,
} from '@/services/collab';
import {
  compareRank,
  computeMinimalRankUpdates,
  rankBetween,
  rankFromIndex,
} from '@/services/collab-rank';

/** 右侧属性面板 Tab */
export type RightTab = 'prop' | 'data' | 'event' | 'style';

/** 编辑器画布交互模式：2D 排版 / 3D 视角 */
export type EditorInteractionMode = '2d' | '3d';

/** 对齐/分布操作类型 */
export type AlignType =
  'left' | 'right' | 'top' | 'bottom' | 'centerH' | 'centerV' | 'distributeH' | 'distributeV';

/** 选中态统一包装 */
export type SelectedWrapper =
  | { kind: '3D'; id: string; data: SceneComponentInstance }
  | { kind: '2D'; id: string; data: WidgetNode };

/** 撤销重做快照：仅包含可序列化、需要回退的结构性状态 */
interface EditSnapshot {
  page: PageSchema;
  components: SceneComponentInstance[];
  layers: SceneLayer[];
  engineConfig: EngineConfig;
}

/** 画布视口坐标（屏幕像素） */
export interface CanvasOffset {
  x: number;
  y: number;
}

export const useEditorStore = defineStore('editor', () => {
  const toast = useToast();

  // -------------------------------------------------------------- 基础态
  const sceneId = ref('');
  const sceneDetail = ref<SceneDetail | null>(null);
  const loading = ref(false);
  const saving = ref(false);
  const publishing = ref(false);
  /** 最近一次发布得到的访问令牌（用于生成 /screen/:token 分享链接） */
  const publishToken = ref<string | null>(null);
  const dirty = ref(false);
  /** 自动保存开关（脏数据每 60s 自动 PUT 一次） */
  const autoSaveEnabled = ref(true);

  /** 引擎配置（响应式，深监听后下发给 TwinViewer.applyConfig） */
  const engineConfig = ref<EngineConfig>(deepClone(DEFAULT_ENGINE_CONFIG));

  /** 三维实体实例列表 */
  const components = ref<SceneComponentInstance[]>([]);
  /** 仅本地新建或换模时请求画布聚焦，不写入场景或撤销快照。 */
  const pendingModelFocusId = ref<string | null>(null);
  /** 递增后画布立刻尝试对焦；模型未就绪则保留 pending，等 entity-ready。 */
  const modelFocusToken = ref(0);
  /** 画布消费的贴地请求。真正写回走 updateComponent，保留撤销。 */
  const modelSnapToken = ref(0);
  const modelSnapTarget = ref<string | null>(null);
  /** 画布消费的重新加载请求。同 URL 原位更新不会重新加载，所以要拆掉再挂。 */
  const modelRetryToken = ref(0);
  const modelRetryTarget = ref<string | null>(null);
  const modelRuntime = ref<
    Record<string, { status: string; url?: string; reason?: string; animations?: string[] }>
  >({});
  /**
   * 归层已经改了内存，但还没写回服务端。
   * 不进入撤销栈，也不把刚打开的历史场景标成用户改动；保存成功后清掉。
   */
  const layerNormalizationPending = ref(false);

  /** 2D 大屏节点树 + 事件 + 变量 */
  const page = ref<PageSchema>(deepClone(EMPTY_PAGE_SCHEMA));
  const scriptCanvasEnabled = ref(false);
  const scriptCanvasData = ref(new Map<string, unknown>());
  const scriptCanvasErrors = ref(new Map<string, string>());

  /** 组件库目录（GET /components 拉取，用于三维组件拖拽与类型解析） */
  const componentCatalog = ref<ComponentListItem[]>([]);
  /**
   * 组件详情缓存（含 configSchema）。
   * 列表接口 /components 不返回 configSchema，选中 3D 组件时按需拉取详情用于渲染属性表单。
   */
  const componentDetails = ref<Record<string, ComponentDetail>>({});
  /** 数据源列表（GET /data-sources） */
  const dataSources = ref<DataSourceItem[]>([]);

  /** 性能状态栏数据（由引擎 stats 事件写入） */
  const perfStats = ref<PerfStats>({
    fps: 0,
    memoryMb: null,
    drawCalls: 0,
    triangles: 0,
    entityCount: 0,
  });

  /** 当前相机视角（由引擎 camera-change 事件实时写入，供「取当前视角」使用） */
  const currentCamera = ref<CameraView>(deepClone(engineConfig.value.cesium.initialView));

  function setCurrentCamera(v: CameraView): void {
    currentCamera.value = { ...v };
  }

  // -------------------------------------------------------------- Yjs 多人协同态
  let collabSession: SceneCollabSession | null = null;
  /** 会话期不可变基线快照：与 Y.Doc 正交叠加后确定性投影完整画布 */
  let collabBaseSnapshot: CollabCanvasBase | null = null;
  /** 会话启动时的引擎配置基线（用于只读权限回收或 sync 前误写彻底回滚） */
  let collabBaseEngineConfig: EngineConfig | null = null;
  const collabStatus = ref<CollabStatus>('idle');
  const collabCanEdit = ref(true);
  const collabMembers = ref<CollabMember[]>([]);
  const collabCanUndo = ref(false);
  const collabCanRedo = ref(false);
  const collabError = ref<CollabErrorPayload | null>(null);
  let lastReadOnlyToastAt = 0;
  /** 记录拖拽/缩放/旋转开始前的原始 rect，确保 commitDrag 携带撤销基线，防止首次撤销删光 rect */
  const dragStartRects = new Map<string, WidgetRect>();
  /** 混合撤销/重做来源顺序栈：按真实操作顺序在 collab 与 history 间调度 */
  const undoOrderStack: Array<'collab' | 'history'> = [];
  const redoOrderStack: Array<'collab' | 'history'> = [];

  function recordUndoSource(source: 'collab' | 'history'): void {
    undoOrderStack.push(source);
    if (undoOrderStack.length > 100) undoOrderStack.shift();
    redoOrderStack.length = 0;
    // 在一侧开启新操作分支时清空另一侧 redo 栈，防止重做已被覆盖废弃的分支
    if (source === 'history') {
      collabSession?.clearRedo();
    } else {
      history.clearRedo();
    }
  }

  function notifyReadOnlyOnce(): void {
    const now = Date.now();
    if (now - lastReadOnlyToastAt > 2000) {
      lastReadOnlyToastAt = now;
      toast.warning('当前账号仅有只读权限，无法修改场景内容');
    }
  }

  /** 只读守卫：处于协同会话且无编辑权限时拦截并返回 true */
  function guardCollabReadOnly(): boolean {
    if (collabSession && !collabCanEdit.value) {
      notifyReadOnlyOnce();
      return true;
    }
    return false;
  }

  function captureCollabBase(): CollabCanvasBase {
    return {
      nodes: deepClone(page.value.nodes),
      components: deepClone(components.value),
      layers: deepClone(engineConfig.value.layers),
      events: deepClone(page.value.events),
      variables: deepClone(page.value.variables ?? []),
      stateVars: deepClone(page.value.stateVars ?? {}),
    };
  }

  /** 计算指定 2D 节点列表（同父级）的有效 rank 映射（与 projectCanvas 保持完全一致） */
  function build2DRankMap(siblings: WidgetNode[], parentId: string | null): Map<string, string> {
    const baseRanks = new Map<string, string>();
    const walkBase = (list: WidgetNode[], pid: string | null): void => {
      list.forEach((n, idx) => {
        if (pid === parentId) {
          baseRanks.set(n.id, rankFromIndex(idx));
        }
        if (n.children?.length) walkBase(n.children, n.id);
      });
    };
    if (collabBaseSnapshot) walkBase(collabBaseSnapshot.nodes, null);

    const out = new Map<string, string>();
    siblings.forEach((n, idx) => {
      const explicit = collabSession?.getNodeOrderRank('2D', n.id);
      out.set(n.id, explicit ?? baseRanks.get(n.id) ?? rankFromIndex(idx));
    });
    return out;
  }

  /** 计算 3D 组件列表的有效 rank 映射（与 projectCanvas 保持完全一致的 sortOrder 稳定排序） */
  function build3DRankMap(list: SceneComponentInstance[]): Map<string, string> {
    const baseRanks = new Map<string, string>();
    sortBase3DComponents(collabBaseSnapshot?.components ?? []).forEach((c, idx) => {
      baseRanks.set(c.id, rankFromIndex(idx));
    });
    const out = new Map<string, string>();
    list.forEach((c, idx) => {
      const explicit = collabSession?.getNodeOrderRank('3D', c.id);
      out.set(c.id, explicit ?? baseRanks.get(c.id) ?? rankFromIndex(idx));
    });
    return out;
  }

  /** 计算事件绑定有效 rank 映射 */
  function buildEventBindingRankMap(list: EventBinding[]): Map<string, string> {
    const baseRanks = new Map<string, string>();
    (collabBaseSnapshot?.events ?? []).forEach((b, idx) => {
      baseRanks.set(b.id, rankFromIndex(idx));
    });
    const out = new Map<string, string>();
    list.forEach((b, idx) => {
      const explicit = collabSession?.getEventBindingOrderRank(b.id);
      out.set(b.id, explicit ?? baseRanks.get(b.id) ?? rankFromIndex(idx));
    });
    return out;
  }

  /** 计算单个事件绑定下动作的有效 rank 映射 */
  function buildEventActionRankMap(bindingId: string, actions: EventAction[]): Map<string, string> {
    const baseRanks = new Map<string, string>();
    const baseBinding = collabBaseSnapshot?.events.find((b) => b.id === bindingId);
    (baseBinding?.actions ?? []).forEach((a, idx) => {
      baseRanks.set(a.id, rankFromIndex(idx));
    });
    const out = new Map<string, string>();
    actions.forEach((a, idx) => {
      const explicit = collabSession?.getEventActionOrderRank(bindingId, a.id);
      out.set(a.id, explicit ?? baseRanks.get(a.id) ?? rankFromIndex(idx));
    });
    return out;
  }

  /** 计算全局变量有效 rank 映射（含仅存在于 stateVars 中的历史变量） */
  function buildStateVarRankMap(
    vars: PageVariable[],
    stateVarsObj?: Record<string, unknown>,
  ): Map<string, string> {
    const baseRanks = new Map<string, string>();
    let idx = 0;
    for (const v of collabBaseSnapshot?.variables ?? []) {
      if (v?.key?.trim()) baseRanks.set(v.key, rankFromIndex(idx++));
    }
    for (const k of Object.keys(collabBaseSnapshot?.stateVars ?? {})) {
      if (!baseRanks.has(k)) baseRanks.set(k, rankFromIndex(idx++));
    }
    const out = new Map<string, string>();
    vars.forEach((v, i) => {
      const explicit = collabSession?.getStateVarOrderRank(v.key);
      out.set(v.key, explicit ?? baseRanks.get(v.key) ?? rankFromIndex(i));
    });
    let extraIdx = vars.length;
    for (const k of Object.keys(stateVarsObj ?? {})) {
      if (out.has(k)) continue;
      const explicit = collabSession?.getStateVarOrderRank(k);
      out.set(k, explicit ?? baseRanks.get(k) ?? rankFromIndex(extraIdx++));
    }
    return out;
  }

  function maxRankOf(rankMap: Map<string, string>): string | null {
    let max: string | null = null;
    for (const r of rankMap.values()) {
      if (max === null || compareRank(r, max) > 0) max = r;
    }
    return max;
  }

  /** 递归平铺 2D 子树为协同新增条目（保持父子关系与局部顺序 rank） */
  function flattenSubtreeForCollabAdd(
    root: WidgetNode,
    parentId: string | null,
    rootOrder: string,
  ): CollabWidgetAddItem[] {
    const out: CollabWidgetAddItem[] = [{ node: deepClone(root), parentId, order: rootOrder }];
    const walk = (children: WidgetNode[] | undefined, pid: string): void => {
      if (!children?.length) return;
      children.forEach((child, idx) => {
        out.push({ node: deepClone(child), parentId: pid, order: rankFromIndex(idx) });
        if (child.children?.length) walk(child.children, child.id);
      });
    };
    walk(root.children, root.id);
    return out;
  }

  function pruneInvalidSelection(): void {
    if (selectedIds.value.length === 0) return;
    const valid = selectedIds.value.filter(
      (id) => Boolean(findNode(page.value.nodes, id)) || components.value.some((c) => c.id === id),
    );
    if (valid.length !== selectedIds.value.length) {
      selectNodes(valid);
    }
  }

  function applyCollabPatches(patches: CollabNodePropertyPatch[], source: CollabApplySource): void {
    let applied = false;
    for (const patch of patches) {
      if (patch.kind === '2D') {
        const node = findNode(page.value.nodes, patch.nodeId);
        if (!node) continue;
        for (const [keyPath, value] of Object.entries(patch.entries)) {
          const fieldMapRemoval = value === null && keyPath.startsWith('dataBinding.fieldMap.');
          writePathValue(
            node as unknown as Record<string, unknown>,
            keyPath,
            fieldMapRemoval ? undefined : value,
          );
          applied = true;
        }
      } else {
        const comp = components.value.find((c) => c.id === patch.nodeId);
        if (!comp) continue;
        for (const [keyPath, value] of Object.entries(patch.entries)) {
          writePathValue(comp as unknown as Record<string, unknown>, keyPath, value);
          applied = true;
        }
      }
    }
    // 仅在具备编辑权限且非初始/重连 sync 时标脏，避免只读用户触发自动保存 403 与离开误拦截
    if (applied && source !== 'sync' && collabCanEdit.value) {
      dirty.value = true;
    }
  }

  function applyCollabStructure(source: CollabApplySource): void {
    if (!collabSession || !collabBaseSnapshot) return;
    const projected = collabSession.projectCanvas(collabBaseSnapshot);
    page.value.nodes = projected.nodes;
    components.value = projected.components;
    engineConfig.value.layers = projected.layers;
    page.value.events = projected.events;
    page.value.variables = projected.variables;
    page.value.stateVars = projected.stateVars;
    pruneInvalidSelection();
    if (source !== 'sync' && collabCanEdit.value) {
      dirty.value = true;
    }
  }

  function handleCollabReadOnlyReset(): void {
    if (collabBaseEngineConfig) {
      const latestLayers = deepClone(engineConfig.value.layers);
      engineConfig.value = deepClone(collabBaseEngineConfig);
      engineConfig.value.layers = latestLayers;
    }
    dragStartRects.clear();
    undoOrderStack.length = 0;
    redoOrderStack.length = 0;
    history.reset(makeSnapshot());
    dirty.value = false;
  }

  let reloadingFromReset = false;

  async function handleRemoteCollabReset(
    targetId: string,
    transport?: CollabTransport,
    options?: { captureTimeoutMs?: number; clientId?: number },
  ): Promise<void> {
    if (reloadingFromReset) return;
    reloadingFromReset = true;
    try {
      // 立即清零脏标记并停止旧协同会话，彻底阻断 60s 自动保存或重连回推覆写回滚版本
      dirty.value = false;
      stopCollab();
      toast.warning('场景已被回滚至历史版本，正在重新加载最新内容…');
      await loadScene(targetId);
      if (sceneId.value === targetId) {
        await startCollab(targetId, transport, options);
      }
    } finally {
      reloadingFromReset = false;
    }
  }

  async function startCollab(
    targetSceneId?: string,
    transport?: CollabTransport,
    options?: { captureTimeoutMs?: number; clientId?: number },
  ): Promise<void> {
    const id = targetSceneId ?? sceneId.value;
    if (!id) return;
    stopCollab();

    collabBaseSnapshot = captureCollabBase();
    collabBaseEngineConfig = deepClone(engineConfig.value);
    const session = new SceneCollabSession(
      id,
      {
        onApplyNodeEntries: applyCollabPatches,
        onApplyCanvasStructure: applyCollabStructure,
        onLocalStackItemAdded: () => {
          if (collabSession !== session) return;
          recordUndoSource('collab');
        },
        onReadOnlyReset: () => {
          if (collabSession !== session) return;
          handleCollabReadOnlyReset();
        },
        onRemoteReset: () => {
          if (collabSession !== session) return;
          void handleRemoteCollabReset(id, transport, options);
        },
        onStatusChange: (snap) => {
          if (collabSession !== session) return;
          collabStatus.value = snap.status;
          collabCanEdit.value = snap.canEdit;
          collabMembers.value = snap.members;
          collabCanUndo.value = snap.canUndo;
          collabCanRedo.value = snap.canRedo;
          collabError.value = snap.error;
        },
      },
      transport,
      options,
    );
    collabSession = session;
    await session.start();
    // 异步 await 期间若已触发 stopCollab 或切换了场景，直接退出，避免空引用与串会话
    if (collabSession !== session) return;
    if (selectedIds.value[0]) {
      session.setSelectedNode(selectedIds.value[0]);
    }
  }

  function stopCollab(): void {
    if (collabSession) {
      collabSession.destroy();
      collabSession = null;
    }
    collabBaseSnapshot = null;
    collabBaseEngineConfig = null;
    dragStartRects.clear();
    undoOrderStack.length = 0;
    redoOrderStack.length = 0;
    collabStatus.value = 'idle';
    collabCanEdit.value = true;
    collabMembers.value = [];
    collabCanUndo.value = false;
    collabCanRedo.value = false;
    collabError.value = null;
  }

  // -------------------------------------------------------------- 选中态
  const selectedIds = ref<string[]>([]);

  const selectedNode = computed<SelectedWrapper | null>(() => {
    const id = selectedIds.value[0];
    if (!id) return null;
    const comp = components.value.find((c) => c.id === id);
    if (comp) return { kind: '3D', id, data: comp };
    const node = findNode(page.value.nodes, id);
    return node ? { kind: '2D', id, data: node } : null;
  });

  /** 全部选中项的统一包装（含多选） */
  const selectedWrappers = computed<SelectedWrapper[]>(() => {
    const out: SelectedWrapper[] = [];
    for (const id of selectedIds.value) {
      const comp = components.value.find((c) => c.id === id);
      if (comp) {
        out.push({ kind: '3D', id, data: comp });
        continue;
      }
      const node = findNode(page.value.nodes, id);
      if (node) out.push({ kind: '2D', id, data: node });
    }
    return out;
  });

  /**
   * 2D 节点 → 画布「绝对」矩形（逐级累加父容器偏移）。
   *
   * 为什么不直接用 node.rect：**子节点的 rect 是相对父容器的**
   * （实测：PANEL `ai-pie` 在 (20,620)，其子节点 `node-1` 的 rect 是 (10,34)，
   *   即面板内部坐标，由 WidgetRenderer 嵌在父级里渲染）。
   * 选中框/缩放手柄若直接拿 rect 当画布坐标画，就会跑到画布左上角 →
   * 表现即「选择框与组件实际显示位置不一致」。这里统一换算成绝对坐标作为唯一口径。
   */
  const absoluteRects = computed<Record<string, WidgetRect>>(() => {
    const out: Record<string, WidgetRect> = {};
    const walk = (list: WidgetNode[], ox: number, oy: number): void => {
      for (const n of list) {
        out[n.id] = { ...n.rect, x: n.rect.x + ox, y: n.rect.y + oy };
        if (n.children?.length) walk(n.children, n.rect.x + ox, n.rect.y + oy);
      }
    };
    walk(page.value.nodes, 0, 0);
    return out;
  });

  /** 取某节点的画布绝对矩形（不存在时回退到原 rect） */
  function getAbsoluteRect(id: string): WidgetRect | null {
    return absoluteRects.value[id] ?? null;
  }

  // -------------------------------------------------------------- 视图态
  const canvasScale = ref(1);
  const canvasOffset = ref<CanvasOffset>({ x: 0, y: 0 });
  const showGrid = ref(true);
  const showRuler = ref(true);
  const previewMode = ref(false);
  const interactionMode = ref<EditorInteractionMode>('2d');
  const hide2DOverlay = ref(false);
  const activeRightTab = ref<RightTab>('prop');

  function setInteractionMode(mode: EditorInteractionMode): void {
    interactionMode.value = mode;
  }
  function toggleInteractionMode(): void {
    interactionMode.value = interactionMode.value === '2d' ? '3d' : '2d';
  }
  function toggleHide2DOverlay(): void {
    hide2DOverlay.value = !hide2DOverlay.value;
  }

  /** 编辑器主题（light / dark），持久化到 localStorage */
  const theme = ref<'light' | 'dark'>(
    (typeof localStorage !== 'undefined' &&
      (localStorage.getItem('dt-editor-theme') as 'light' | 'dark')) ||
      'light',
  );
  function toggleTheme(): void {
    theme.value = theme.value === 'light' ? 'dark' : 'light';
    try {
      localStorage.setItem('dt-editor-theme', theme.value);
    } catch {
      /* 隐私模式下写入失败可忽略 */
    }
  }
  function setTheme(t: 'light' | 'dark'): void {
    theme.value = t;
    try {
      localStorage.setItem('dt-editor-theme', t);
    } catch {
      /* 隐私模式下写入失败可忽略 */
    }
  }

  /** 图层（取自 engineConfig.layers，保持单一数据源） */
  const layers = computed<SceneLayer[]>(() => engineConfig.value.layers);

  // -------------------------------------------------------------- 历史栈
  function makeSnapshot(): EditSnapshot {
    return {
      page: deepClone(page.value),
      components: deepClone(components.value),
      layers: deepClone(engineConfig.value.layers),
      engineConfig: deepClone(engineConfig.value),
    };
  }
  function applySnapshot(s: EditSnapshot): void {
    page.value = deepClone(s.page);
    components.value = deepClone(s.components);
    engineConfig.value = deepClone(s.engineConfig);
    engineConfig.value.layers = deepClone(s.layers);
  }

  const history = useUndoRedo<EditSnapshot>(makeSnapshot(), {
    limit: 50,
    mergeWindowMs: 600,
  });

  /** 提交一次结构性变更（标记脏 + 入历史栈；仅实际新增栈条目时记录顺序） */
  function commit(mergeKey?: string): void {
    dirty.value = true;
    const added = history.push(makeSnapshot(), mergeKey);
    if (added) {
      recordUndoSource('history');
    }
  }

  /** 拖拽/缩放/旋转/微调结束时由交互层调用，支持单个或逗号分隔的多选 ID */
  function commitDrag(idOrCsv: string): void {
    const ids = idOrCsv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (collabSession) {
      if (!collabCanEdit.value) {
        dragStartRects.clear();
        notifyReadOnlyOnce();
        return;
      }
      const items: CollabBatchPatchItem[] = [];
      for (const id of ids) {
        const node = findNode(page.value.nodes, id);
        const prevRect = dragStartRects.get(id);
        dragStartRects.delete(id);
        if (!node) continue;
        items.push({
          kind: '2D',
          nodeId: id,
          patch: { rect: deepClone(node.rect) },
          prevNodeSnapshot: prevRect ? { rect: prevRect } : undefined,
        });
      }
      if (collabSession.applyLocalBatchPatches(items)) {
        dirty.value = true;
      }
      return;
    }
    for (const id of ids) dragStartRects.delete(id);
    commit(`drag:${idOrCsv}`);
  }

  // -------------------------------------------------------------- 节点查找
  function findNode(list: WidgetNode[], id: string): WidgetNode | null {
    for (const n of list) {
      if (n.id === id) return n;
      if (n.children?.length) {
        const r = findNode(n.children, id);
        if (r) return r;
      }
    }
    return null;
  }

  function reassignIds(node: WidgetNode): void {
    node.id = uid('w');
    if (node.children?.length) node.children.forEach(reassignIds);
  }

  /** 在父数组中，把 clone 插入到 targetId 之后（找不到则追加到顶层） */
  function insertAfter(list: WidgetNode[], targetId: string, clone: WidgetNode): boolean {
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === targetId) {
        list.splice(i + 1, 0, clone);
        return true;
      }
      if (list[i].children?.length && insertAfter(list[i].children!, targetId, clone)) return true;
    }
    return false;
  }

  function filterNodes(list: WidgetNode[], dead: Set<string>): WidgetNode[] {
    const out: WidgetNode[] = [];
    for (const n of list) {
      if (dead.has(n.id)) continue;
      if (n.children?.length) n.children = filterNodes(n.children, dead);
      out.push(n);
    }
    return out;
  }

  /**
   * 稳定默认 DOM 层。已有 DOM 层时用 sortOrder 最小的那个（与 AI 落库的「第一个 DOM 图层」一致）；
   * 一个都没有时补 `layer-ui`，该 id 已被非 DOM 层占用则依次用 `layer-dom` / `layer-dom-default`。
   * 只改图层列表，不写协同、不入撤销栈。
   */
  function ensureDefaultDomLayer(): SceneLayer {
    if (!Array.isArray(engineConfig.value.layers)) {
      engineConfig.value.layers = [];
    }
    const existing = engineConfig.value.layers
      .filter((layer) => layer.engine === 'DOM')
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    if (existing.length > 0) return existing[0];
    const used = new Set(engineConfig.value.layers.map((layer) => layer.id));
    let id: string | undefined = (['layer-ui', 'layer-dom'] as const).find(
      (candidate) => !used.has(candidate),
    );
    if (!id) {
      for (let index = 2; index < 1000; index += 1) {
        const candidate = `layer-dom-${index}`;
        if (!used.has(candidate)) {
          id = candidate;
          break;
        }
      }
    }
    id ??= `layer-dom-${used.size + 1}`;
    const sortOrder =
      engineConfig.value.layers.reduce((max, layer) => Math.max(max, layer.sortOrder), -1) + 1;
    const layer: SceneLayer = {
      id,
      name: '大屏面板',
      visible: true,
      sortOrder,
      engine: 'DOM',
    };
    engineConfig.value.layers.push(layer);
    return layer;
  }

  /**
   * 递归把缺失、或未指向任何 DOM 图层的 2D 节点归入默认 DOM 层。
   * 有效的自定义 DOM 归属保持不变。就地修正，不产生 Yjs 补丁，也不推撤销记录。
   * 返回值表示图层或节点是否发生了变化，供保存/发布决定要不要落库。
   */
  function normalizeWidgetLayerOwnership(): boolean {
    const hadDom = engineConfig.value.layers?.some((layer) => layer.engine === 'DOM') ?? false;
    const fallback = ensureDefaultDomLayer();
    const domIds = new Set(
      engineConfig.value.layers.filter((layer) => layer.engine === 'DOM').map((layer) => layer.id),
    );
    let changed = !hadDom;
    const walk = (list: WidgetNode[]): void => {
      for (const node of list) {
        if (!node.layerId || !domIds.has(node.layerId)) {
          node.layerId = fallback.id;
          changed = true;
        }
        if (node.children?.length) walk(node.children);
      }
    };
    walk(page.value.nodes);
    if (changed) layerNormalizationPending.value = true;
    return changed;
  }

  function findParentNode(
    list: WidgetNode[],
    id: string,
    parent: WidgetNode | null = null,
  ): WidgetNode | null | undefined {
    for (const node of list) {
      if (node.id === id) return parent;
      if (node.children?.length) {
        const found = findParentNode(node.children, id, node);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  function orderWidgetNodes(nodes: WidgetNode[], order: Map<string, number>): WidgetNode[] {
    const ranked = nodes
      .filter((node) => order.has(node.id))
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    const rest = nodes.filter((node) => !order.has(node.id));
    const next = [...ranked, ...rest];
    next.forEach((node, index) => {
      if (order.has(node.id)) node.rect.zIndex = index + 1;
    });
    return next;
  }

  // -------------------------------------------------------------- 加载/保存
  async function loadScene(id: string): Promise<void> {
    sceneId.value = id;
    loading.value = true;
    try {
      const detail = await sceneApi.getSceneDetailApi(id);
      sceneDetail.value = detail;
      // 引擎配置：直接复用后端返回的 config（默认兜底）
      engineConfig.value = deepClone(detail.config ?? DEFAULT_ENGINE_CONFIG);
      components.value = deepClone(detail.components ?? []);
      // 2D 节点树 + 事件/变量：后端若随场景返回完整 page 则优先使用
      const pageData = (detail as SceneDetail & { page?: PageSchema }).page;
      if (pageData) {
        page.value = deepClone({ ...EMPTY_PAGE_SCHEMA, ...pageData });
      } else {
        page.value = deepClone({
          ...EMPTY_PAGE_SCHEMA,
          nodes: deepClone(detail.layout?.nodes ?? []),
          events: deepClone(detail.layout?.events ?? []),
          variables: deepClone(detail.layout?.variables ?? []),
          stateVars: deepClone(detail.layout?.stateVars ?? {}),
        });
      }
      if (!Array.isArray(engineConfig.value.layers)) {
        engineConfig.value.layers = [];
      }
      // 旧「隐藏地球」预设只关了 globeShow。纯三维要落到 cesium.enabled，且不能因此产生撤销记录。
      if (engineConfig.value.cesium.scene?.globeShow === false) {
        engineConfig.value.cesium.enabled = false;
      }
      // 归层写进基线，打开历史场景不会凭空多出一条可撤销记录，也不会打协同补丁
      normalizeWidgetLayerOwnership();
      history.reset(makeSnapshot());
      dirty.value = false;
      selectedIds.value = [];
      await Promise.all([loadComponentCatalog(), loadDataSources()]);
    } catch {
      toast.error('场景加载失败');
      // 加载失败也要给出可编辑的默认环境，避免白屏
      engineConfig.value = deepClone(DEFAULT_ENGINE_CONFIG);
    } finally {
      loading.value = false;
    }
  }

  async function save(): Promise<boolean> {
    if (!sceneId.value) return false;
    if (guardCollabReadOnly()) return false;
    normalizeWidgetLayerOwnership();
    saving.value = true;
    try {
      const body: UpdateSceneRequest = {
        name: sceneDetail.value?.name ?? '未命名场景',
        description: sceneDetail.value?.description ?? undefined,
        config: engineConfig.value,
        components: components.value.map((c) => deepClone(c)),
        layout: deepClone(page.value),
      };
      // 事件与变量随页面保存（若后端支持读取 page 字段则一并落库）
      const fullBody = {
        ...body,
        page: deepClone(page.value),
      } as UpdateSceneRequest & { page?: PageSchema };
      const updated = await sceneApi.updateSceneApi(sceneId.value, fullBody);
      sceneDetail.value = updated;
      dirty.value = false;
      layerNormalizationPending.value = false;
      toast.success('已保存');
      return true;
    } catch {
      toast.error('保存失败，请重试');
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function publish(changeLog?: string): Promise<boolean> {
    if (!sceneId.value) return false;
    if (guardCollabReadOnly()) return false;
    publishing.value = true;
    try {
      // 先归层再看待写入标记。保存失败则不发布，避免把缺 layerId 的旧布局发出去
      normalizeWidgetLayerOwnership();
      if (dirty.value || layerNormalizationPending.value) {
        const saved = await save();
        if (!saved) return false;
      }
      const res = await sceneApi.publishSceneApi(sceneId.value, { changeLog });
      // 令牌首次发布时生成、之后不变，用于 /screen/:token 公开访问
      publishToken.value = res.publishToken ?? null;
      toast.success(`发布成功：${res.version}`);
      return true;
    } catch {
      toast.error('发布失败，请重试');
      return false;
    } finally {
      publishing.value = false;
    }
  }

  // -------------------------------------------------------------- 目录/资源
  async function loadComponentCatalog(): Promise<void> {
    try {
      const res = await http.get<PageResult<ComponentListItem>>('/components', {
        params: { limit: 200 },
      });
      componentCatalog.value = res.dataList ?? [];
    } catch {
      componentCatalog.value = [];
    }
  }

  async function loadDataSources(): Promise<void> {
    try {
      const res = await http.get<PageResult<DataSourceItem>>('/data-sources', {
        params: { limit: 200 },
      });
      dataSources.value = res.dataList ?? [];
    } catch {
      dataSources.value = [];
    }
  }

  function getComponentItem(componentId: string): ComponentListItem | undefined {
    return componentCatalog.value.find((c) => c.id === componentId);
  }

  /**
   * 按需拉取组件详情（含 configSchema）并缓存。
   * 列表接口不返回 schema，选中 3D 组件时调用，供属性面板渲染动态表单。
   */
  async function ensureComponentDetail(componentId: string): Promise<ComponentDetail | null> {
    if (!componentId) return null;
    const cached = componentDetails.value[componentId];
    if (cached) return cached;
    try {
      const detail = await http.get<ComponentDetail>(`/components/${componentId}`);
      if (detail) componentDetails.value[componentId] = detail;
      return detail;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------- 2D 节点
  function addWidget(type: string, position?: { x: number; y: number }): void {
    if (guardCollabReadOnly()) return;
    const def = getWidget(type);
    const baseRect = def?.defaultRect ?? { x: 0, y: 0, width: 200, height: 120 };
    const rect: WidgetRect = {
      ...deepClone(baseRect),
      x: position?.x ?? 80,
      y: position?.y ?? 80,
    };
    const hadDom = engineConfig.value.layers?.some((layer) => layer.engine === 'DOM') ?? false;
    const domLayer = ensureDefaultDomLayer();
    const createdLayer = hadDom ? undefined : deepClone(domLayer);
    const node: WidgetNode = {
      id: uid('w'),
      type,
      name: def?.name ?? type,
      componentId: def?.type,
      rect,
      props: deepClone(def?.defaultProps ?? {}),
      visible: true,
      locked: false,
      layerId: domLayer.id,
    };
    if (collabSession) {
      const rankMap = build2DRankMap(page.value.nodes, null);
      const order = rankBetween(maxRankOf(rankMap), null);
      page.value.nodes.push(node);
      selectNodes([node.id]);
      if (
        collabSession.addWidgetNodes(
          [{ node: deepClone(node), parentId: null, order }],
          createdLayer,
          rankMap,
        )
      ) {
        dirty.value = true;
      }
      return;
    }
    page.value.nodes.push(node);
    selectNodes([node.id]);
    commit('add-widget');
  }

  async function add3DComponent(componentId: string, transform?: Transform): Promise<void> {
    if (guardCollabReadOnly()) return;
    const item = getComponentItem(componentId);
    const type: string = item?.componentType ?? ComponentType.MODEL_3D;
    const view = engineConfig.value.cesium.initialView;
    const inst: SceneComponentInstance = {
      id: newUuid(),
      sceneId: sceneId.value,
      componentId,
      componentType: type,
      name: item?.name ?? '三维组件',
      componentConfig: {},
      position:
        transform ??
        ({
          cartographic: { longitude: view.longitude, latitude: view.latitude, height: 0 },
          // 渲染内核只在实例未声明旋转时自动做 Y-up→Z-up；新实例显式写 90°，
          // 同时避免与既有 AI 场景（rotation.x=90）叠成 180°。
          ...(type === ComponentType.MODEL_3D ? { rotation: { x: 90, y: 0, z: 0 } } : {}),
        } as Transform),
      // 按渲染引擎归属图层：Three 类（精细模型/粒子）→「精细模型」，Cesium 类（POI/3D Tiles/路径）→「GIS 图层」。
      // 此前按「是否启用 Cesium」判断，会把 MODEL_3D 也塞进 GIS 图层，图层树归类不准。
      layerId: [ComponentType.MODEL_3D, ComponentType.PARTICLE].includes(type as ComponentType)
        ? 'layer-model'
        : 'layer-gis',
      sortOrder: components.value.length,
      visible: true,
      locked: false,
    };
    if (type === ComponentType.MODEL_3D) {
      const earthOn =
        engineConfig.value.cesium.enabled !== false &&
        engineConfig.value.cesium.scene?.globeShow !== false;
      if (!earthOn) {
        engineConfig.value.cesium.enabled = false;
        if (engineConfig.value.threejs.enabled === false) engineConfig.value.threejs.enabled = true;
      }
      pendingModelFocusId.value = inst.id;
    }
    if (collabSession) {
      const rankMap = build3DRankMap(components.value);
      const order = rankBetween(maxRankOf(rankMap), null);
      components.value.push(inst);
      selectNodes([inst.id]);
      if (collabSession.add3DComponents([{ comp: deepClone(inst), order }])) {
        dirty.value = true;
      }
      return;
    }
    components.value.push(inst);
    selectNodes([inst.id]);
    commit('add-3d');
  }

  /** 更新 2D 节点（深合并 props，部分字段浅合并），进撤销栈 */
  function updateNode(id: string, patch: Partial<WidgetNode>, mergeKey?: string): void {
    const node = findNode(page.value.nodes, id);
    if (!node) return;
    if (node.locked && patch.rect) return;
    if (collabSession && !collabCanEdit.value) {
      notifyReadOnlyOnce();
      return;
    }
    const prevSnapshot = collabSession ? deepClone(node) : undefined;
    const { props, rect, ...rest } = patch;
    Object.assign(node, rest);
    if (rect) node.rect = { ...node.rect, ...rect };
    if (props) node.props = deepMerge(node.props ?? {}, props);
    if (collabSession) {
      let collabPatch: Record<string, unknown> = patch;
      if (patch.dataBinding && prevSnapshot?.dataBinding?.fieldMap) {
        const fieldMap: Record<string, string | null> = { ...patch.dataBinding.fieldMap };
        for (const key of Object.keys(prevSnapshot.dataBinding.fieldMap)) {
          // 用可同步的删除标记覆盖场景快照中的旧值；单纯删除 Yjs 键对后来加入者不可见。
          if (!Object.hasOwn(fieldMap, key)) fieldMap[key] = null;
        }
        collabPatch = { ...patch, dataBinding: { ...patch.dataBinding, fieldMap } };
      }
      const replaceSubtrees = Object.prototype.hasOwnProperty.call(patch, 'style')
        ? ['style']
        : undefined;
      const changed = collabSession.applyLocalPatch(
        '2D',
        id,
        collabPatch,
        prevSnapshot as unknown as Record<string, unknown>,
        {
          ...(replaceSubtrees ? { replaceSubtrees } : {}),
          mergeKey: mergeKey ?? `node:${id}`,
        },
      );
      if (changed) {
        dirty.value = true;
      }
      return;
    }
    commit(mergeKey ?? `node:${id}`);
  }

  function removeNodes(ids: string[]): void {
    if (guardCollabReadOnly()) return;
    const unlocked = ids.filter((id) => {
      const node = findNode(page.value.nodes, id);
      if (node) return !node.locked;
      const comp = components.value.find((item) => item.id === id);
      return !comp?.locked;
    });
    if (unlocked.length === 0) return;
    const dead = new Set(unlocked);

    // 协同模式：在修改本地状态前收集被删节点、后代复活快照与级联删除事件（含当前 rank）
    const collabNodes2D: Array<{ node: WidgetNode; parentId: string | null; order?: string }> = [];
    const collabDescendants2D: Array<{
      node: WidgetNode;
      parentId: string | null;
      order?: string;
    }> = [];
    const collabNodes3D: Array<{ comp: SceneComponentInstance; order?: string }> = [];
    const collabRemovedEvents: Array<{ binding: EventBinding; order?: string }> = [];

    if (collabSession) {
      const collectDescendants = (children: WidgetNode[] | undefined, parentId: string): void => {
        if (!children?.length) return;
        const rMap = build2DRankMap(children, parentId);
        for (const child of children) {
          collabDescendants2D.push({
            node: deepClone(child),
            parentId,
            order: rMap.get(child.id),
          });
          if (child.children?.length) collectDescendants(child.children, child.id);
        }
      };

      const walk2D = (list: WidgetNode[], parentId: string | null): void => {
        const rMap = build2DRankMap(list, parentId);
        for (const n of list) {
          if (dead.has(n.id)) {
            collabNodes2D.push({ node: deepClone(n), parentId, order: rMap.get(n.id) });
            collectDescendants(n.children, n.id);
          } else if (n.children?.length) {
            walk2D(n.children, n.id);
          }
        }
      };
      walk2D(page.value.nodes, null);

      const rank3D = build3DRankMap(components.value);
      for (const comp of components.value) {
        if (dead.has(comp.id)) {
          collabNodes3D.push({ comp: deepClone(comp), order: rank3D.get(comp.id) });
        }
      }

      const evRankMap = buildEventBindingRankMap(page.value.events);
      for (const ev of page.value.events) {
        if (dead.has(ev.sourceId) || ev.actions.some((a) => dead.has(a.targetId ?? ''))) {
          collabRemovedEvents.push({ binding: deepClone(ev), order: evRankMap.get(ev.id) });
        }
      }
    }

    page.value.nodes = filterNodes(page.value.nodes, dead);
    components.value = components.value.filter((c) => !dead.has(c.id));
    // 清理引用了被删节点的事件绑定与动作
    page.value.events = page.value.events.filter(
      (e) => !dead.has(e.sourceId) && !e.actions.some((a) => dead.has(a.targetId ?? '')),
    );
    selectNodes(
      selectedIds.value.filter(
        (id) => findNode(page.value.nodes, id) || components.value.some((c) => c.id === id),
      ),
    );

    if (collabSession) {
      if (
        collabSession.removeNodes({
          nodes2D: collabNodes2D,
          descendants2D: collabDescendants2D,
          nodes3D: collabNodes3D,
          removedEvents: collabRemovedEvents,
        })
      ) {
        dirty.value = true;
      }
      return;
    }
    commit('remove');
  }

  function duplicateNode(id: string): void {
    if (guardCollabReadOnly()) return;
    const component = components.value.find((item) => item.id === id);
    if (component) {
      const clone = deepClone(component);
      clone.id = newUuid();
      clone.sortOrder = components.value.length;
      if (clone.position.position) {
        clone.position.position = { ...clone.position.position, x: clone.position.position.x + 2 };
      } else if (clone.position.cartographic) {
        clone.position.cartographic = {
          ...clone.position.cartographic,
          longitude: clone.position.cartographic.longitude + 0.0002,
        };
      }
      if (collabSession) {
        const rankMap = build3DRankMap(components.value);
        const order = rankBetween(maxRankOf(rankMap), null);
        components.value.push(clone);
        if (clone.componentType === ComponentType.MODEL_3D) pendingModelFocusId.value = clone.id;
        selectNodes([clone.id]);
        if (collabSession.add3DComponents([{ comp: deepClone(clone), order }])) {
          dirty.value = true;
        }
        return;
      }
      components.value.push(clone);
      if (clone.componentType === ComponentType.MODEL_3D) pendingModelFocusId.value = clone.id;
      selectNodes([clone.id]);
      commit('duplicate');
      return;
    }
    const node = findNode(page.value.nodes, id);
    if (!node) return;
    const clone = deepClone(node);
    reassignIds(clone);
    clone.rect = { ...clone.rect, x: clone.rect.x + 24, y: clone.rect.y + 24 };

    if (collabSession) {
      const parent = findParentNode(page.value.nodes, id);
      const parentId = parent ? parent.id : null;
      const siblings = parent?.children ?? page.value.nodes;
      const rankMap = build2DRankMap(siblings, parentId);
      const targetIdx = siblings.findIndex((n) => n.id === id);
      const targetRank = targetIdx >= 0 ? (rankMap.get(siblings[targetIdx].id) ?? null) : null;
      const nextRank =
        targetIdx >= 0 && targetIdx + 1 < siblings.length
          ? (rankMap.get(siblings[targetIdx + 1].id) ?? null)
          : null;
      const rootOrder = rankBetween(targetRank, nextRank);

      if (!insertAfter(page.value.nodes, id, clone)) {
        page.value.nodes.push(clone);
      }
      selectNodes([clone.id]);
      const items = flattenSubtreeForCollabAdd(clone, parentId, rootOrder);
      if (collabSession.addWidgetNodes(items, undefined, rankMap)) {
        dirty.value = true;
      }
      return;
    }

    if (!insertAfter(page.value.nodes, id, clone)) {
      page.value.nodes.push(clone);
    }
    selectNodes([clone.id]);
    commit('duplicate');
  }

  /** 拖动/缩放/旋转过程中更新矩形（不进栈，松手时由 commitDrag 入栈并同步协同） */
  function moveNode(id: string, rect: Partial<WidgetRect>): void {
    const node = findNode(page.value.nodes, id);
    if (!node || node.locked) return;
    if (collabSession && !collabCanEdit.value) {
      notifyReadOnlyOnce();
      return;
    }
    if (!dragStartRects.has(id)) {
      dragStartRects.set(id, deepClone(node.rect));
    }
    node.rect = { ...node.rect, ...rect };
    dirty.value = true;
  }

  /** 更新三维组件实例（如 Transform 编辑器写回位置变换） */
  function updateComponent(
    id: string,
    patch: Partial<SceneComponentInstance>,
    mergeKey?: string,
  ): void {
    const c = components.value.find((x) => x.id === id);
    if (!c) return;
    // 锁定只拦位置/变换写入，名称、可见性等仍可通过属性面板调整。
    if (c.locked && patch.position) return;
    if (collabSession && !collabCanEdit.value) {
      notifyReadOnlyOnce();
      return;
    }
    const prevSnapshot = collabSession ? deepClone(c) : undefined;
    const { position, componentConfig, ...rest } = patch;
    Object.assign(c, rest);
    if (position) c.position = { ...c.position, ...position };
    if (componentConfig) c.componentConfig = { ...c.componentConfig, ...componentConfig };
    if (collabSession) {
      const changed = collabSession.applyLocalPatch(
        '3D',
        id,
        patch as Record<string, unknown>,
        prevSnapshot as unknown as Record<string, unknown>,
        { mergeKey: mergeKey ?? `comp:${id}` },
      );
      if (changed) {
        dirty.value = true;
      }
      return;
    }
    commit(mergeKey ?? `comp:${id}`);
  }

  /**
   * 重新排布同层节点顺序（orderedIds 为新的从底到顶顺序）。
   * 2D 会同时改数组顺序和 zIndex，嵌套节点只重排同一父节点下的兄弟。
   */
  function reorderLayer(layerId: string, orderedIds: string[]): void {
    if (guardCollabReadOnly()) return;
    const layer = engineConfig.value.layers.find((item) => item.id === layerId);
    if (!layer || orderedIds.length === 0) return;

    if (layer.engine === 'DOM') {
      const order = new Map(orderedIds.map((id, index) => [id, index]));
      const parent = findParentNode(page.value.nodes, orderedIds[0]);
      const isNested = Boolean(
        parent?.children &&
        orderedIds.every((id) => parent.children!.some((child) => child.id === id)),
      );

      if (collabSession) {
        const siblings = isNested
          ? parent!.children!
          : page.value.nodes.filter((node) => node.layerId === layerId);
        const currentRanks = build2DRankMap(
          isNested ? parent!.children! : page.value.nodes,
          isNested ? parent!.id : null,
        );
        const scopedCurrentRanks = new Map<string, string>();
        for (const n of siblings) {
          const r = currentRanks.get(n.id);
          if (r) scopedCurrentRanks.set(n.id, r);
        }
        const rankedIds = orderedIds.filter((id) => siblings.some((n) => n.id === id));
        const restIds = siblings.filter((n) => !order.has(n.id)).map((n) => n.id);
        const targetIds = [...rankedIds, ...restIds];
        const rankUpdates = computeMinimalRankUpdates(targetIds, scopedCurrentRanks);
        const clearPropKeys: Array<{ nodeId: string; fieldPath: string; prevVal?: unknown }> = [];
        for (const n of siblings) {
          if (
            order.has(n.id) &&
            collabSession.getNodeSnapshot('2D', n.id)['rect.zIndex'] !== undefined
          ) {
            clearPropKeys.push({
              nodeId: n.id,
              fieldPath: 'rect.zIndex',
              prevVal: n.rect.zIndex,
            });
          }
        }

        if (isNested) {
          parent!.children = orderWidgetNodes(parent!.children!, order);
        } else {
          const ranked = page.value.nodes
            .filter((node) => node.layerId === layerId && order.has(node.id))
            .sort((a, b) => order.get(a.id)! - order.get(b.id)!);
          ranked.forEach((node, index) => {
            node.rect.zIndex = index + 1;
          });
          let cursor = 0;
          page.value.nodes = page.value.nodes.map((node) => {
            if (node.layerId === layerId && order.has(node.id)) return ranked[cursor++];
            return node;
          });
        }

        const scopeKey = isNested ? `2D:parent:${parent!.id}` : `2D:root:${layerId}`;
        if (
          collabSession.reorderNodes('2D', rankUpdates, scopedCurrentRanks, clearPropKeys, scopeKey)
        ) {
          dirty.value = true;
        }
        return;
      }

      if (isNested) {
        parent!.children = orderWidgetNodes(parent!.children!, order);
      } else {
        const ranked = page.value.nodes
          .filter((node) => node.layerId === layerId && order.has(node.id))
          .sort((a, b) => order.get(a.id)! - order.get(b.id)!);
        ranked.forEach((node, index) => {
          node.rect.zIndex = index + 1;
        });
        let cursor = 0;
        page.value.nodes = page.value.nodes.map((node) => {
          if (node.layerId === layerId && order.has(node.id)) return ranked[cursor++];
          return node;
        });
      }
    } else {
      if (collabSession) {
        const layerComps = components.value.filter((item) => item.layerId === layerId);
        const allRanks = build3DRankMap(components.value);
        const scopedRanks = new Map<string, string>();
        for (const c of layerComps) {
          const r = allRanks.get(c.id);
          if (r) scopedRanks.set(c.id, r);
        }
        const orderSet = new Set(orderedIds);
        const targetIds = [
          ...orderedIds.filter((cid) => layerComps.some((c) => c.id === cid)),
          ...layerComps.filter((c) => !orderSet.has(c.id)).map((c) => c.id),
        ];
        const rankUpdates = computeMinimalRankUpdates(targetIds, scopedRanks);
        const clearPropKeys: Array<{ nodeId: string; fieldPath: string; prevVal?: unknown }> = [];
        for (const c of layerComps) {
          if (
            orderSet.has(c.id) &&
            collabSession.getNodeSnapshot('3D', c.id)['sortOrder'] !== undefined
          ) {
            clearPropKeys.push({ nodeId: c.id, fieldPath: 'sortOrder', prevVal: c.sortOrder });
          }
        }
        orderedIds.forEach((cid, index) => {
          const component = components.value.find((item) => item.id === cid);
          if (component && component.layerId === layerId) component.sortOrder = index;
        });
        const rankedComps = components.value
          .filter((item) => item.layerId === layerId && orderSet.has(item.id))
          .sort((a, b) => a.sortOrder - b.sortOrder);
        let cursor = 0;
        components.value = components.value.map((item) => {
          if (item.layerId === layerId && orderSet.has(item.id)) return rankedComps[cursor++];
          return item;
        });
        if (
          collabSession.reorderNodes('3D', rankUpdates, scopedRanks, clearPropKeys, `3D:${layerId}`)
        ) {
          dirty.value = true;
        }
        return;
      }

      const orderSet = new Set(orderedIds);
      orderedIds.forEach((cid, index) => {
        const component = components.value.find((item) => item.id === cid);
        if (component && component.layerId === layerId) component.sortOrder = index;
      });
      const rankedComps = components.value
        .filter((item) => item.layerId === layerId && orderSet.has(item.id))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      let cursor = 0;
      components.value = components.value.map((item) => {
        if (item.layerId === layerId && orderSet.has(item.id)) return rankedComps[cursor++];
        return item;
      });
    }
    commit('reorder');
  }

  function setLayerVisible(layerId: string, visible: boolean): void {
    if (guardCollabReadOnly()) return;
    const layer = engineConfig.value.layers.find((l) => l.id === layerId);
    if (!layer) return;
    const prevVisible = layer.visible;
    layer.visible = visible;
    if (collabSession) {
      if (
        prevVisible !== visible &&
        collabSession.setLayerVisible(layerId, visible, prevVisible, deepClone(layer))
      ) {
        dirty.value = true;
      }
      return;
    }
    commit(`layer-vis:${layerId}`);
  }

  function toggleNodeVisible(id: string): void {
    const comp = components.value.find((c) => c.id === id);
    if (comp) {
      if (collabSession && !collabCanEdit.value) {
        notifyReadOnlyOnce();
        return;
      }
      const prev = collabSession ? deepClone(comp) : undefined;
      // 缺省 visible 按「可见」处理（历史数据），否则首次点击只是把 undefined 变 true。
      comp.visible = comp.visible === false;
      if (collabSession) {
        const changed = collabSession.applyLocalPatch(
          '3D',
          id,
          { visible: comp.visible },
          prev as unknown as Record<string, unknown>,
          { discrete: true },
        );
        if (changed) {
          dirty.value = true;
        }
        return;
      }
      commit(`vis:${id}`);
      return;
    }
    const node = findNode(page.value.nodes, id);
    if (node) {
      if (collabSession && !collabCanEdit.value) {
        notifyReadOnlyOnce();
        return;
      }
      const prev = collabSession ? deepClone(node) : undefined;
      node.visible = node.visible === false;
      if (collabSession) {
        const changed = collabSession.applyLocalPatch(
          '2D',
          id,
          { visible: node.visible },
          prev as unknown as Record<string, unknown>,
          { discrete: true },
        );
        if (changed) {
          dirty.value = true;
        }
        return;
      }
      commit(`vis:${id}`);
    }
  }

  function lockNode(id: string): void {
    const comp = components.value.find((c) => c.id === id);
    if (comp) {
      if (collabSession && !collabCanEdit.value) {
        notifyReadOnlyOnce();
        return;
      }
      const prev = collabSession ? deepClone(comp) : undefined;
      comp.locked = !comp.locked;
      if (collabSession) {
        const changed = collabSession.applyLocalPatch(
          '3D',
          id,
          { locked: comp.locked },
          prev as unknown as Record<string, unknown>,
          { discrete: true },
        );
        if (changed) {
          dirty.value = true;
        }
        return;
      }
      commit(`lock:${id}`);
      return;
    }
    const node = findNode(page.value.nodes, id);
    if (node) {
      if (collabSession && !collabCanEdit.value) {
        notifyReadOnlyOnce();
        return;
      }
      const prev = collabSession ? deepClone(node) : undefined;
      node.locked = !node.locked;
      if (collabSession) {
        const changed = collabSession.applyLocalPatch(
          '2D',
          id,
          { locked: node.locked },
          prev as unknown as Record<string, unknown>,
          { discrete: true },
        );
        if (changed) {
          dirty.value = true;
        }
        return;
      }
      commit(`lock:${id}`);
    }
  }

  function alignNodes(type: AlignType): void {
    const sel = selectedWrappers.value.filter((w) => w.kind === '2D') as Array<{
      id: string;
      data: WidgetNode;
    }>;
    if (sel.length < 2) return;
    if (collabSession && !collabCanEdit.value) {
      notifyReadOnlyOnce();
      return;
    }
    const prevRects = collabSession
      ? new Map(sel.map((s) => [s.id, deepClone(s.data.rect)]))
      : null;
    const rects = sel.map((s) => s.data.rect);
    const minX = Math.min(...rects.map((r) => r.x));
    const maxX = Math.max(...rects.map((r) => r.x + r.width));
    const minY = Math.min(...rects.map((r) => r.y));
    const maxY = Math.max(...rects.map((r) => r.y + r.height));
    for (const s of sel) {
      const r = s.data.rect;
      switch (type) {
        case 'left':
          r.x = minX;
          break;
        case 'right':
          r.x = maxX - r.width;
          break;
        case 'top':
          r.y = minY;
          break;
        case 'bottom':
          r.y = maxY - r.height;
          break;
        case 'centerH':
          r.x = (minX + maxX) / 2 - r.width / 2;
          break;
        case 'centerV':
          r.y = (minY + maxY) / 2 - r.height / 2;
          break;
        case 'distributeH': {
          const sorted = [...sel].sort((a, b) => a.data.rect.x - b.data.rect.x);
          const first = sorted[0].data.rect;
          const last = sorted[sorted.length - 1].data.rect;
          const span = last.x + last.width - first.x;
          const step = span / sorted.length;
          sorted.forEach((it, i) => {
            if (i === 0 || i === sorted.length - 1) return;
            it.data.rect.x = first.x + step * i;
          });
          break;
        }
        case 'distributeV': {
          const sorted = [...sel].sort((a, b) => a.data.rect.y - b.data.rect.y);
          const first = sorted[0].data.rect;
          const last = sorted[sorted.length - 1].data.rect;
          const span = last.y + last.height - first.y;
          const step = span / sorted.length;
          sorted.forEach((it, i) => {
            if (i === 0 || i === sorted.length - 1) return;
            it.data.rect.y = first.y + step * i;
          });
          break;
        }
      }
    }
    if (collabSession && prevRects) {
      const items: CollabBatchPatchItem[] = sel.map((s) => {
        const prevRect = prevRects.get(s.id);
        return {
          kind: '2D',
          nodeId: s.id,
          patch: { rect: deepClone(s.data.rect) },
          prevNodeSnapshot: prevRect ? { rect: prevRect } : undefined,
        };
      });
      if (collabSession.applyLocalBatchPatches(items)) {
        dirty.value = true;
      }
      return;
    }
    commit('align');
  }

  // -------------------------------------------------------------- 事件编排
  function makeAction(partial: Partial<EventAction> = {}): EventAction {
    return {
      id: uid('act'),
      type: (partial.type ?? ActionType.CALL_COMPONENT) as ActionType,
      targetId: partial.targetId,
      params: partial.params ?? {},
      condition: partial.condition,
      delay: partial.delay,
    };
  }

  function addEventBinding(sourceId: string, event: string, action?: Partial<EventAction>): string {
    if (guardCollabReadOnly()) return '';
    const binding: EventBinding = {
      id: uid('ev'),
      sourceId,
      event,
      actions: action ? [makeAction(action)] : [],
      enabled: true,
    };
    if (collabSession) {
      const rankMap = buildEventBindingRankMap(page.value.events);
      const order = rankBetween(maxRankOf(rankMap), null);
      page.value.events.push(binding);
      if (collabSession.addEventBinding(deepClone(binding), order)) {
        dirty.value = true;
      }
      return binding.id;
    }
    page.value.events.push(binding);
    commit('event-add');
    return binding.id;
  }

  function updateEventBinding(id: string, patch: Partial<EventBinding>): void {
    if (guardCollabReadOnly()) return;
    const b = page.value.events.find((e) => e.id === id);
    if (!b) return;
    const prev = collabSession ? deepClone(b) : undefined;
    Object.assign(b, patch);
    if (collabSession && prev) {
      if (collabSession.updateEventBinding(id, patch, prev)) {
        dirty.value = true;
      }
      return;
    }
    commit('event-upd');
  }

  function removeEventBinding(id: string): void {
    if (guardCollabReadOnly()) return;
    const target = page.value.events.find((e) => e.id === id);
    if (!target) return;
    const prevOrder = collabSession
      ? buildEventBindingRankMap(page.value.events).get(id)
      : undefined;
    const prevSnap = collabSession ? deepClone(target) : undefined;
    page.value.events = page.value.events.filter((e) => e.id !== id);
    if (collabSession && prevSnap) {
      if (collabSession.removeEventBinding(prevSnap, prevOrder)) {
        dirty.value = true;
      }
      return;
    }
    commit('event-del');
  }

  function addEventAction(bindingId: string, action?: Partial<EventAction>): string {
    if (guardCollabReadOnly()) return '';
    const b = page.value.events.find((e) => e.id === bindingId);
    if (!b) return '';
    const act = makeAction(action);
    if (collabSession) {
      const rankMap = buildEventActionRankMap(bindingId, b.actions);
      const order = rankBetween(maxRankOf(rankMap), null);
      b.actions.push(act);
      if (collabSession.addEventAction(bindingId, deepClone(act), order)) {
        dirty.value = true;
      }
      return act.id;
    }
    b.actions.push(act);
    commit('action-add');
    return act.id;
  }

  function updateEventAction(
    bindingId: string,
    actionId: string,
    patch: Partial<EventAction>,
  ): void {
    if (guardCollabReadOnly()) return;
    const b = page.value.events.find((e) => e.id === bindingId);
    const act = b?.actions.find((a) => a.id === actionId);
    if (!act) return;
    const prev = collabSession ? deepClone(act) : undefined;
    Object.assign(act, patch);
    if (collabSession && prev) {
      if (
        collabSession.updateEventAction(bindingId, actionId, patch, prev, {
          mergeKey: `action-upd:${bindingId}:${actionId}`,
        })
      ) {
        dirty.value = true;
      }
      return;
    }
    commit('action-upd');
  }

  function removeEventAction(bindingId: string, actionId: string): void {
    if (guardCollabReadOnly()) return;
    const b = page.value.events.find((e) => e.id === bindingId);
    const target = b?.actions.find((a) => a.id === actionId);
    if (!b || !target) return;
    const prevBindingOrder = collabSession
      ? buildEventBindingRankMap(page.value.events).get(bindingId)
      : undefined;
    const prevBindingSnap = collabSession ? deepClone(b) : undefined;
    const prevSnap = collabSession ? deepClone(target) : undefined;
    b.actions = b.actions.filter((a) => a.id !== actionId);
    if (collabSession && prevBindingSnap && prevSnap) {
      if (collabSession.removeEventAction(prevBindingSnap, prevSnap, prevBindingOrder)) {
        dirty.value = true;
      }
      return;
    }
    commit('action-del');
  }

  function moveEventAction(bindingId: string, from: number, to: number): void {
    if (guardCollabReadOnly()) return;
    const b = page.value.events.find((e) => e.id === bindingId);
    if (!b) return;
    if (from < 0 || from >= b.actions.length || to < 0 || to >= b.actions.length || from === to) {
      return;
    }
    const prevRanks = collabSession ? buildEventActionRankMap(bindingId, b.actions) : null;
    const [item] = b.actions.splice(from, 1);
    b.actions.splice(to, 0, item);
    if (collabSession && prevRanks) {
      const targetIds = b.actions.map((a) => a.id);
      const rankUpdates = computeMinimalRankUpdates(targetIds, prevRanks);
      if (collabSession.reorderEventActions(bindingId, rankUpdates, prevRanks)) {
        dirty.value = true;
      }
      return;
    }
    commit('action-move');
  }

  // -------------------------------------------------------------- 场景全局变量（stateVars）
  const resolvedStateVars = computed<Record<string, unknown>>(() =>
    resolveInitialStateVars(page.value),
  );

  function ensureStateVarContainers(): {
    variables: PageVariable[];
    stateVars: Record<string, unknown>;
  } {
    if (!Array.isArray(page.value.variables)) page.value.variables = [];
    if (
      !page.value.stateVars ||
      typeof page.value.stateVars !== 'object' ||
      Array.isArray(page.value.stateVars)
    ) {
      page.value.stateVars = {};
    }
    return { variables: page.value.variables, stateVars: page.value.stateVars };
  }

  const FORBIDDEN_STATE_VAR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  /** 解析已有变量元信息快照（兼容仅存在于 page.stateVars 而无 page.variables 项的历史场景） */
  function resolveExistingStateVar(
    key: string,
    variables: PageVariable[],
    stateVars: Record<string, unknown>,
  ): PageVariable | undefined {
    const found = variables.find((item) => item.key === key);
    if (found) return deepClone(found);
    if (!Object.prototype.hasOwnProperty.call(stateVars, key)) return undefined;
    const raw = stateVars[key];
    const inferredType: PageVariable['type'] =
      typeof raw === 'number'
        ? 'number'
        : typeof raw === 'boolean'
          ? 'boolean'
          : typeof raw === 'object' && raw !== null
            ? 'object'
            : 'string';
    return { key, type: inferredType, defaultValue: deepClone(raw) };
  }

  /** 新增或更新场景全局变量（同步写入 variables 元信息与 stateVars 初值表，纳入撤销栈） */
  function upsertStateVar(variable: PageVariable, prevKey?: string): boolean {
    if (guardCollabReadOnly()) return false;
    const key = variable.key.trim();
    if (!key || FORBIDDEN_STATE_VAR_KEYS.has(key)) return false;
    const { variables, stateVars } = ensureStateVarContainers();
    const oldKey = prevKey?.trim();

    const prevRankMap = collabSession ? buildStateVarRankMap(variables, stateVars) : null;
    const existingSnapshot = resolveExistingStateVar(key, variables, stateVars);
    const existingValueBefore = Object.prototype.hasOwnProperty.call(stateVars, key)
      ? deepClone(stateVars[key])
      : existingSnapshot?.defaultValue;
    const renamedSnapshot =
      oldKey && oldKey !== key ? resolveExistingStateVar(oldKey, variables, stateVars) : undefined;
    const renamedValueBefore =
      oldKey && oldKey !== key && Object.prototype.hasOwnProperty.call(stateVars, oldKey)
        ? deepClone(stateVars[oldKey])
        : renamedSnapshot?.defaultValue;

    const nextItem: PageVariable = {
      key,
      label: variable.label?.trim() || undefined,
      type: variable.type,
      defaultValue: deepClone(variable.defaultValue),
    };
    const oldIdx =
      oldKey && oldKey !== key ? variables.findIndex((item) => item.key === oldKey) : -1;
    if (oldKey && oldKey !== key) {
      delete stateVars[oldKey];
    }
    const list = page.value.variables!;
    const existingIdx = list.findIndex((item) => item.key === key);
    if (oldIdx >= 0) {
      // 重命名时原位替换，保持本地与远端投影顺序一致
      if (existingIdx >= 0 && existingIdx !== oldIdx) {
        list.splice(existingIdx, 1);
      }
      const targetIdx = list.findIndex((item) => item.key === oldKey);
      if (targetIdx >= 0) list.splice(targetIdx, 1, nextItem);
      else list.push(nextItem);
    } else if (existingIdx >= 0) {
      list.splice(existingIdx, 1, nextItem);
    } else {
      list.push(nextItem);
    }
    page.value.stateVars = { ...stateVars, [key]: deepClone(variable.defaultValue) };

    if (collabSession && prevRankMap) {
      const order =
        prevRankMap.get(key) ??
        (oldKey && oldKey !== key ? prevRankMap.get(oldKey) : undefined) ??
        rankBetween(maxRankOf(prevRankMap), null);
      if (
        collabSession.upsertStateVar(
          deepClone(nextItem),
          deepClone(variable.defaultValue),
          order,
          {
            renamedFromKey: oldKey && oldKey !== key ? oldKey : undefined,
            renamedFromVar: renamedSnapshot,
            renamedFromValue: renamedValueBefore,
            renamedFromOrder: oldKey ? prevRankMap.get(oldKey) : undefined,
            existingVar: existingSnapshot,
            existingValue: existingValueBefore,
            existingOrder: prevRankMap.get(key),
          },
          { discrete: true },
        )
      ) {
        dirty.value = true;
      }
      return true;
    }

    // 离散增改不设固定 mergeKey，避免 600ms 内连续添加/修改不同变量被折叠成单条撤销
    commit();
    return true;
  }

  /** 更新单个场景变量的当前/初始值（编辑态实时预览联动；按变量 key 隔离撤销合并窗口） */
  function setStateVarValue(key: string, value: unknown): void {
    if (guardCollabReadOnly()) return;
    const k = key.trim();
    if (!k || FORBIDDEN_STATE_VAR_KEYS.has(k)) return;
    const { variables, stateVars } = ensureStateVarContainers();
    const prevRankMap = collabSession ? buildStateVarRankMap(variables, stateVars) : null;
    const existing = variables.find((item) => item.key === k);
    const existingSnapshot = resolveExistingStateVar(k, variables, stateVars);
    const existingValueBefore = Object.prototype.hasOwnProperty.call(stateVars, k)
      ? deepClone(stateVars[k])
      : existingSnapshot?.defaultValue;

    let nextVar: PageVariable;
    if (existing) {
      existing.defaultValue = deepClone(value);
      nextVar = deepClone(existing);
    } else {
      const inferredType: PageVariable['type'] =
        typeof value === 'number'
          ? 'number'
          : typeof value === 'boolean'
            ? 'boolean'
            : typeof value === 'object' && value !== null
              ? 'object'
              : 'string';
      nextVar = { key: k, type: inferredType, defaultValue: deepClone(value) };
      variables.push(nextVar);
    }
    page.value.stateVars = { ...stateVars, [k]: deepClone(value) };

    if (collabSession && prevRankMap) {
      const order = prevRankMap.get(k) ?? rankBetween(maxRankOf(prevRankMap), null);
      if (
        collabSession.upsertStateVar(
          deepClone(nextVar),
          deepClone(value),
          order,
          {
            existingVar: existingSnapshot,
            existingValue: existingValueBefore,
            existingOrder: prevRankMap.get(k),
          },
          { mergeKey: `state-var-val:${k}`, discrete: false },
        )
      ) {
        dirty.value = true;
      }
      return;
    }

    commit(`state-var-val:${k}`);
  }

  /** 删除场景全局变量（同步清理 variables 与 stateVars；离散删除不合并历史） */
  function removeStateVar(key: string): void {
    if (guardCollabReadOnly()) return;
    const k = key.trim();
    if (!k || FORBIDDEN_STATE_VAR_KEYS.has(k)) return;
    const { variables, stateVars } = ensureStateVarContainers();
    const prevRankMap = collabSession ? buildStateVarRankMap(variables) : null;
    const existing = variables.find((item) => item.key === k);
    const prevValue = Object.prototype.hasOwnProperty.call(stateVars, k)
      ? deepClone(stateVars[k])
      : undefined;
    if (!existing && prevValue === undefined) return;

    page.value.variables = variables.filter((item) => item.key !== k);
    const next = { ...stateVars };
    delete next[k];
    page.value.stateVars = next;

    if (collabSession && prevRankMap) {
      if (
        collabSession.removeStateVar(k, {
          variable: existing ? deepClone(existing) : undefined,
          value: prevValue,
          order: prevRankMap.get(k),
        })
      ) {
        dirty.value = true;
      }
      return;
    }
    commit();
  }

  /**
   * 原子操作：为导航标签节点一键配置多页变量绑定（变量创建 + activeTab 双向绑定 + change 事件），
   * 统一收拢为单条撤销记录。
   */
  function quickBindNavTabsVariable(
    nodeId: string,
    varKey = 'activePage',
    defaultTab = '综合总览',
  ): boolean {
    if (guardCollabReadOnly()) return false;
    const node = findNode(page.value.nodes, nodeId);
    if (!node) return false;
    const { variables, stateVars } = ensureStateVarContainers();
    const shouldCreateVar = !Object.prototype.hasOwnProperty.call(resolvedStateVars.value, varKey);
    const prevVarRanks = collabSession ? buildStateVarRankMap(variables, stateVars) : null;
    const prevEventRanks = collabSession ? buildEventBindingRankMap(page.value.events) : null;
    const prevNodeSnapshot = collabSession ? deepClone(node) : undefined;

    let createdVar: PageVariable | null = null;
    if (shouldCreateVar) {
      createdVar = {
        key: varKey,
        label: '当前页面/专题',
        type: 'string',
        defaultValue: defaultTab,
      };
      variables.push(createdVar);
      page.value.stateVars = { ...stateVars, [varKey]: defaultTab };
    }
    node.props = { ...(node.props ?? {}), activeTab: `{{ ${varKey} }}` };
    const binding: EventBinding = {
      id: uid('ev'),
      sourceId: nodeId,
      event: 'change',
      enabled: true,
      actions: [
        makeAction({
          type: ActionType.SET_VARIABLE,
          params: { variable: varKey, value: '{{ data.tab }}' },
        }),
      ],
    };
    page.value.events.push(binding);

    if (collabSession && prevVarRanks && prevEventRanks) {
      const committed = collabSession.runAtomicLocalTransaction(() => {
        if (createdVar) {
          const varOrder = rankBetween(maxRankOf(prevVarRanks), null);
          collabSession!.upsertStateVar(deepClone(createdVar), defaultTab, varOrder);
        }
        collabSession!.applyLocalPatch(
          '2D',
          nodeId,
          { props: { activeTab: `{{ ${varKey} }}` } },
          prevNodeSnapshot as unknown as Record<string, unknown>,
        );
        const evOrder = rankBetween(maxRankOf(prevEventRanks), null);
        collabSession!.addEventBinding(deepClone(binding), evOrder);
      });
      if (committed) {
        dirty.value = true;
      }
      return committed;
    }

    commit();
    return true;
  }

  // -------------------------------------------------------------- 选中/视图
  function selectNodes(ids: string[]): void {
    selectedIds.value = [...ids];
    collabSession?.setSelectedNode(selectedIds.value[0] ?? null);
  }
  function clearSelection(): void {
    selectedIds.value = [];
    collabSession?.setSelectedNode(null);
  }

  function setActiveRightTab(tab: RightTab): void {
    activeRightTab.value = tab;
  }
  function toggleGrid(): void {
    showGrid.value = !showGrid.value;
  }
  function toggleRuler(): void {
    showRuler.value = !showRuler.value;
  }
  function setPreviewMode(v: boolean): void {
    previewMode.value = v;
  }

  function setCanvasScale(v: number): void {
    canvasScale.value = Math.min(4, Math.max(0.1, v));
  }
  function zoomIn(): void {
    setCanvasScale(Math.round((canvasScale.value + 0.1) * 10) / 10);
  }
  function zoomOut(): void {
    setCanvasScale(Math.round((canvasScale.value - 0.1) * 10) / 10);
  }
  function setCanvasOffset(x: number, y: number): void {
    canvasOffset.value = { x, y };
  }

  /**
   * 「适应」视图：把固定的 1920×1080 画布（尺寸取自 engineConfig.canvas）按视口缩放并居中，
   * 四周留 80px 边距；不放大超过 100%，避免画布被无谓拉伸。
   */
  function fitScreen(containerWidth: number, containerHeight: number): void {
    if (!containerWidth || !containerHeight) return;
    const w = engineConfig.value.canvas?.width ?? 1920;
    const h = engineConfig.value.canvas?.height ?? 1080;
    const MARGIN = 80;
    const scale = Math.min((containerWidth - MARGIN * 2) / w, (containerHeight - MARGIN * 2) / h);
    canvasScale.value = Math.min(4, Math.max(0.1, scale));
    canvasOffset.value = {
      x: (containerWidth - w * canvasScale.value) / 2,
      y: (containerHeight - h * canvasScale.value) / 2,
    };
  }

  // -------------------------------------------------------------- 地球 / 空白画布
  /**
   * 地球开关对应引擎启用状态。旧数据只把 globeShow 设为 false 时也视为关闭，
   * 这样顶栏不会在「地球已藏但 Cesium 仍在跑」时显示为开启。
   */
  const globeEnabled = computed<boolean>(
    () =>
      engineConfig.value.cesium.enabled !== false &&
      engineConfig.value.cesium.scene?.globeShow !== false,
  );

  /**
   * 切换三维地球。关闭时停用 Cesium 并保留影像底图；开启时恢复原底图。
   * 启用模式变化由画布重建 Viewer，普通配置仍走 applyConfig。
   */
  function setGlobeEnabled(enabled: boolean): void {
    if (guardCollabReadOnly()) return;
    const scene = { ...(engineConfig.value.cesium.scene ?? {}) };
    scene.globeShow = enabled;
    scene.skyAtmosphere = enabled;
    scene.skyBox = enabled;
    scene.sun = enabled;
    scene.moon = enabled;
    engineConfig.value.cesium.scene = scene;
    engineConfig.value.cesium.enabled = enabled;
    if (!enabled && engineConfig.value.threejs.enabled === false) {
      engineConfig.value.threejs.enabled = true;
    }
    commit(`globe:${enabled}`);
  }

  function setModelRuntime(
    id: string,
    patch: { status: string; url?: string; reason?: string; animations?: string[] },
  ): void {
    modelRuntime.value = {
      ...modelRuntime.value,
      [id]: { ...modelRuntime.value[id], ...patch },
    };
  }

  function clearModelRuntime(id?: string): void {
    if (!id) {
      modelRuntime.value = {};
      return;
    }
    const next = { ...modelRuntime.value };
    delete next[id];
    modelRuntime.value = next;
  }

  function requestModelFocus(id: string): void {
    pendingModelFocusId.value = id;
    modelFocusToken.value += 1;
  }

  function requestModelSnap(id: string): void {
    modelSnapTarget.value = id;
    modelSnapToken.value += 1;
  }

  function retryModel(id: string): void {
    modelRetryTarget.value = id;
    modelRetryToken.value += 1;
  }

  /** 取当前相机视角写入引擎配置（属性面板「取当前视角」按钮调用） */
  function captureCameraView(view: {
    longitude: number;
    latitude: number;
    height: number;
    heading: number;
    pitch: number;
    roll: number;
  }): void {
    if (guardCollabReadOnly()) return;
    engineConfig.value.cesium.initialView = { ...view };
    commit('camera');
  }

  // -------------------------------------------------------------- 撤销重做
  const canUndo = computed(() => {
    if (collabSession && !collabCanEdit.value) return false;
    return collabCanUndo.value || history.canUndo.value;
  });
  const canRedo = computed(() => {
    if (collabSession && !collabCanEdit.value) return false;
    return collabCanRedo.value || history.canRedo.value;
  });

  function popPreferredSource(
    orderStack: Array<'collab' | 'history'>,
    canCollab: boolean,
    canHistory: boolean,
  ): 'collab' | 'history' | null {
    while (orderStack.length > 0) {
      const top = orderStack.pop()!;
      if (top === 'collab' && canCollab) return 'collab';
      if (top === 'history' && canHistory) return 'history';
    }
    if (canCollab) return 'collab';
    if (canHistory) return 'history';
    return null;
  }

  function undo(): void {
    if (guardCollabReadOnly()) return;
    const target = popPreferredSource(
      undoOrderStack,
      Boolean(collabSession?.canUndo()),
      history.canUndo.value,
    );
    if (target === 'collab' && collabSession?.undo()) {
      redoOrderStack.push('collab');
      return;
    }
    if (target === 'history') {
      const snap = history.undo();
      if (snap) {
        applySnapshot(snap);
        // 回退结构性快照后重新叠加 Y.Doc 中的最新协同状态，绝不抹除远端协作者的修改
        collabSession?.reapplyAllToStore('sync');
        redoOrderStack.push('history');
        if (collabCanEdit.value) dirty.value = true;
      }
    }
  }
  function redo(): void {
    if (guardCollabReadOnly()) return;
    const target = popPreferredSource(
      redoOrderStack,
      Boolean(collabSession?.canRedo()),
      history.canRedo.value,
    );
    if (target === 'collab' && collabSession?.redo()) {
      undoOrderStack.push('collab');
      return;
    }
    if (target === 'history') {
      const snap = history.redo();
      if (snap) {
        applySnapshot(snap);
        collabSession?.reapplyAllToStore('sync');
        undoOrderStack.push('history');
        if (collabCanEdit.value) dirty.value = true;
      }
    }
  }
  function resetHistory(): void {
    history.reset(makeSnapshot());
    undoOrderStack.length = 0;
    redoOrderStack.length = 0;
  }

  // -------------------------------------------------------------- 自动保存
  let autoSaveTimer: ReturnType<typeof setInterval> | null = null;
  function startAutoSave(): void {
    if (autoSaveTimer) return;
    autoSaveTimer = setInterval(() => {
      if (
        dirty.value &&
        autoSaveEnabled.value &&
        collabCanEdit.value &&
        sceneId.value &&
        !saving.value
      ) {
        void save();
      }
    }, 60000);
  }
  function stopAutoSave(): void {
    if (autoSaveTimer) {
      clearInterval(autoSaveTimer);
      autoSaveTimer = null;
    }
  }

  // -------------------------------------------------------------- 离开守卫
  function beforeUnloadHandler(e: BeforeUnloadEvent): void {
    if (dirty.value) {
      e.preventDefault();
      e.returnValue = '';
    }
  }
  function installGuard(): void {
    window.addEventListener('beforeunload', beforeUnloadHandler);
  }
  function uninstallGuard(): void {
    window.removeEventListener('beforeunload', beforeUnloadHandler);
  }

  return {
    // 状态
    sceneId,
    sceneDetail,
    loading,
    saving,
    publishing,
    publishToken,
    dirty,
    autoSaveEnabled,
    engineConfig,
    components,
    pendingModelFocusId,
    modelFocusToken,
    modelSnapToken,
    modelSnapTarget,
    modelRetryToken,
    modelRetryTarget,
    modelRuntime,
    page,
    scriptCanvasEnabled,
    scriptCanvasData,
    scriptCanvasErrors,
    layers,
    componentCatalog,
    componentDetails,
    dataSources,
    perfStats,
    currentCamera,
    // 选中
    selectedIds,
    selectedNode,
    selectedWrappers,
    absoluteRects,
    getAbsoluteRect,
    // 视图
    canvasScale,
    canvasOffset,
    showGrid,
    showRuler,
    previewMode,
    interactionMode,
    hide2DOverlay,
    setInteractionMode,
    toggleInteractionMode,
    toggleHide2DOverlay,
    activeRightTab,
    theme,
    toggleTheme,
    setTheme,
    globeEnabled,
    setGlobeEnabled,
    setModelRuntime,
    clearModelRuntime,
    requestModelFocus,
    requestModelSnap,
    retryModel,
    // 协同
    collabStatus,
    collabCanEdit,
    collabMembers,
    collabError,
    startCollab,
    stopCollab,
    // 历史
    canUndo,
    canRedo,
    // 动作
    loadScene,
    save,
    publish,
    loadComponentCatalog,
    loadDataSources,
    getComponentItem,
    ensureComponentDetail,
    addWidget,
    add3DComponent,
    updateNode,
    removeNodes,
    duplicateNode,
    moveNode,
    updateComponent,
    commitDrag,
    reorderLayer,
    setLayerVisible,
    toggleNodeVisible,
    lockNode,
    alignNodes,
    addEventBinding,
    updateEventBinding,
    removeEventBinding,
    addEventAction,
    updateEventAction,
    removeEventAction,
    moveEventAction,
    resolvedStateVars,
    upsertStateVar,
    setStateVarValue,
    removeStateVar,
    quickBindNavTabsVariable,
    selectNodes,
    clearSelection,
    setActiveRightTab,
    toggleGrid,
    toggleRuler,
    setPreviewMode,
    setCanvasScale,
    zoomIn,
    zoomOut,
    setCanvasOffset,
    fitScreen,
    captureCameraView,
    setCurrentCamera,
    undo,
    redo,
    resetHistory,
    startAutoSave,
    stopAutoSave,
    installGuard,
    uninstallGuard,
  };
});
