/**
 * 场景完整画布结构 Yjs 多人协同会话（阶段 6.4：全画布 CRDT 协同）。
 *
 * 架构与 CRDT 模型：
 * - 以场景 REST 基线（`CollabCanvasBase`）叠加正交单层根 `Y.Map`，实现确定性投影与无重复合并：
 *   - 实时活跃表（纳入统一 `Y.UndoManager` 追踪）：
 *     1. `nodeProps`（兼容阶段 5）：`${kind}:${nodeId}::${fieldPath}` 细粒度节点属性（含字段级 diff 与 `COLLAB_UNDEFINED` 删键哨兵）；
 *     2. `nodes2D` / `nodes3D`：协同新增节点快照（2D 不含 children，扁平存储），以及基线节点删除后的复活兜底快照；
 *     3. `nodeMeta`：`${kind}:${nodeId}::deleted`、`2D:${nodeId}::parentId`、`${kind}:${nodeId}::order`（Base62 Fractional Rank）；
 *     4. `layersMeta`：`${layerId}::visible` 图层元信息；
 *     5. `eventBindings` / `eventActions`：事件绑定与动作的细粒度字段、存活标记（tombstone）与 Fractional Rank 排序；
 *     6. `stateVars`：场景全局变量元信息与初值表的细粒度协同与 tombstone 删除。
 *   - 只读兜底与锚点表（仅由 `SEED_ORIGIN` 写入，不进入 `Y.UndoManager`，绝不覆盖活跃 LWW 字段）：
 *     7. `layers`：自动补齐的共用默认图层定义；
 *     8. `nodeFallbackMeta` / `eventSnapshots` / `stateVarSnapshots`：基线保存后缺失实体时的复活兜底快照；
 *     9. `baseRanks`：首次重排时固化的共同基线 rank，彻底免疫 REST 保存引起的数组下标漂移。
 * - 统一 `Y.UndoManager` 仅追踪 `LOCAL_ORIGIN`，保证本地 Ctrl+Z / Ctrl+Shift+Z 严格只撤销本客户端变更，
 *   绝不误撤远端协作者修改，并在 `stack-item-added` 时与编辑器混合历史顺序栈 1:1 严格同步。
 */
import * as Y from 'yjs';
import type {
  ActionType,
  CollabErrorPayload,
  CollabMember,
  CollabMembersPayload,
  CollabResetPayload,
  CollabSyncPayload,
  CollabUpdateServerPayload,
  EventAction,
  EventBinding,
  PageVariable,
  SceneComponentInstance,
  SceneLayer,
  WidgetNode,
} from '@dt/shared-types';
import { realtime } from '@/services/realtime';
import { compareRank, isValidRank, rankFromIndex } from '@/services/collab-rank';

export type CollabNodeKind = '2D' | '3D';
export type CollabStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export type CollabApplySource = 'sync' | 'remote' | 'undo';

export interface CollabNodePropertyPatch {
  kind: CollabNodeKind;
  nodeId: string;
  /** 扁平点路径属性集合（例如 { 'props.title': '能耗', 'style.color': undefined }） */
  entries: Record<string, unknown>;
}

export interface CollabPatchOptions {
  /**
   * 声明本次 patch 中以「整棵对象替换」方式传入的子树根键（例如 `['style']`）。
   * 若 `prevNodeSnapshot` 中该子树下的某个叶子键在新对象中已不存在，将同步为显式删键哨兵。
   */
  replaceSubtrees?: string[];
  /**
   * 合并窗口标识：相邻连续编辑若 `mergeKey` 不同或 `discrete: true`，将主动截断
   * `Y.UndoManager` 合并窗口，避免不同操作在 500ms 内被错误折叠为一步撤销。
   */
  mergeKey?: string;
  /** 是否为离散操作（完成后立即截断 UndoManager 合并窗口） */
  discrete?: boolean;
}

export interface CollabBatchPatchItem {
  kind: CollabNodeKind;
  nodeId: string;
  patch: Record<string, unknown>;
  prevNodeSnapshot?: Record<string, unknown>;
  replaceSubtrees?: string[];
}

export interface CollabWidgetAddItem {
  node: WidgetNode;
  parentId: string | null;
  order: string;
}

export interface CollabComponentAddItem {
  comp: SceneComponentInstance;
  order: string;
}

export interface CollabRemoveNodesPayload {
  /** 要删除的 2D 节点（含容器自身的直接删除项） */
  nodes2D: Array<{ node: WidgetNode; parentId: string | null; order?: string }>;
  /** 需要顺带备份复活快照的 2D 后代节点（仅写入只读兜底表，绝不污染活跃字段） */
  descendants2D?: Array<{ node: WidgetNode; parentId: string | null; order?: string }>;
  /** 要删除的 3D 组件实例 */
  nodes3D: Array<{ comp: SceneComponentInstance; order?: string }>;
  /** 级联清理的事件绑定 */
  removedEvents: Array<{ binding: EventBinding; order?: string }>;
}

export interface CollabCanvasBase {
  nodes: WidgetNode[];
  components: SceneComponentInstance[];
  layers: SceneLayer[];
  events: EventBinding[];
  variables: PageVariable[];
  stateVars: Record<string, unknown>;
}

export interface CollabCanvasProjection {
  nodes: WidgetNode[];
  components: SceneComponentInstance[];
  layers: SceneLayer[];
  events: EventBinding[];
  variables: PageVariable[];
  stateVars: Record<string, unknown>;
}

export interface CollabSessionSnapshot {
  status: CollabStatus;
  canEdit: boolean;
  members: CollabMember[];
  canUndo: boolean;
  canRedo: boolean;
  version: number;
  error: CollabErrorPayload | null;
}

/** 可注入传输层接口（默认走 realtime 单例，单测可注入内存模拟传输层） */
export interface CollabTransport {
  readonly connected: boolean;
  ensure(): Promise<void>;
  joinCollab(sceneId: string): void;
  leaveCollab(sceneId?: string): void;
  sendCollabUpdate(sceneId: string, update: string): void;
  sendCollabAwareness(sceneId: string, selectedNodeId: string | null): void;
  onConnection(handler: (connected: boolean) => void): () => void;
  onCollabSync(handler: (payload: CollabSyncPayload) => void): () => void;
  onCollabUpdate(handler: (payload: CollabUpdateServerPayload) => void): () => void;
  onCollabMembers(handler: (payload: CollabMembersPayload) => void): () => void;
  onCollabError(handler: (payload: CollabErrorPayload) => void): () => void;
  onCollabReset?(handler: (payload: CollabResetPayload) => void): () => void;
}

export interface SceneCollabCallbacks {
  /** 仅节点属性发生增量变更时回调（快速原地路径，兼容阶段 5） */
  onApplyNodeEntries: (patches: CollabNodePropertyPatch[], source: CollabApplySource) => void;
  /** 涉及画布结构（节点增删/排序/图层/事件/stateVars）或全量同步时回调，驱动确定性投影 */
  onApplyCanvasStructure?: (source: CollabApplySource) => void;
  /** 每次 Y.UndoManager 真正新增一条本地撤销条目时回调（用于混合历史栈 1:1 精确对齐） */
  onLocalStackItemAdded?: () => void;
  /** 账号处于只读或运行时权限被回收并完成权威状态回滚后回调（清理本地脏标记与未授权历史） */
  onReadOnlyReset?: () => void;
  /** 服务端房间被重置（如其他协作者触发版本回滚）时回调，驱动本地放弃旧态并重载 */
  onRemoteReset?: (payload: CollabResetPayload) => void;
  /** 协同连接状态、权限、在线成员、撤销栈状态变化时回调 */
  onStatusChange?: (snapshot: CollabSessionSnapshot) => void;
}

interface NodeFallbackMetaRecord {
  parentId?: string | null;
  order?: string;
}

interface EventSnapshotRecord {
  binding: EventBinding;
  order?: string;
}

interface StateVarSnapshotRecord {
  variable: PageVariable;
  value?: unknown;
  order?: string;
}

const LOCAL_ORIGIN = 'collab:local';
const REMOTE_ORIGIN = 'collab:remote';
const SYNC_ORIGIN = 'collab:sync';
const SEED_ORIGIN = 'collab:seed';
const FIELD_SEP = '::';
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
/** Yjs 值哨兵：在 Y.Map 中显式表达删除或 undefined，保证在线与后加入客户端一致收敛 */
const COLLAB_UNDEFINED = '__DT_COLLAB_UNDEFINED__';

/** 构建单层 Y.Map 复合键：`${kind}:${nodeId}::${fieldPath}` */
export function buildCollabEntryKey(
  kind: CollabNodeKind,
  nodeId: string,
  fieldPath: string,
): string {
  return `${kind}:${nodeId}${FIELD_SEP}${fieldPath}`;
}

/** 解析单层 Y.Map 复合键 */
export function parseCollabEntryKey(
  entryKey: string,
): { kind: CollabNodeKind; nodeId: string; fieldPath: string } | null {
  const sepIdx = entryKey.indexOf(FIELD_SEP);
  if (sepIdx <= 3) return null;
  const nodePart = entryKey.slice(0, sepIdx);
  const fieldPath = entryKey.slice(sepIdx + FIELD_SEP.length);
  if (!fieldPath) return null;
  if (nodePart.startsWith('2D:')) {
    return { kind: '2D', nodeId: nodePart.slice(3), fieldPath };
  }
  if (nodePart.startsWith('3D:')) {
    return { kind: '3D', nodeId: nodePart.slice(3), fieldPath };
  }
  return null;
}

/** 按最后一个 `::` 安全拆分 `<entityKey>::<field>`，允许 entityKey 中含任意字符 */
function splitLastFieldKey(entryKey: string): [string, string] | null {
  const sepIdx = entryKey.lastIndexOf(FIELD_SEP);
  if (sepIdx <= 0) return null;
  const entityKey = entryKey.slice(0, sepIdx);
  const field = entryKey.slice(sepIdx + FIELD_SEP.length);
  if (!field) return null;
  return [entityKey, field];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 轻量深度相等判断（面向 JSON 可序列化属性值） */
export function isDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!isDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!isDeepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * 将嵌套属性补丁展平为点路径键值数组，实现同节点不同子属性的细粒度并发合并。
 * 数组与原始值作为叶子整体存储；忽略 undefined；空纯对象不写入父路径（避免与子键冲突）。
 */
export function flattenPropertyPatch(
  patch: Record<string, unknown>,
  prefix = '',
): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || FORBIDDEN_PATH_SEGMENTS.has(key)) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      const nestedKeys = Object.keys(value);
      if (nestedKeys.length > 0) {
        out.push(...flattenPropertyPatch(value, path));
      }
    } else {
      out.push([path, structuredCloneSafe(value)]);
    }
  }
  return out;
}

/** 从对象按点路径读取当前值（用于 diff 与首次修改前 seed 撤销基线） */
export function readPathValue(target: unknown, keyPath: string): unknown {
  if (!isPlainObject(target)) return undefined;
  const segments = keyPath.split('.');
  let cur: unknown = target;
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg) || !isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * 按点路径将值写回目标对象（防御原型污染）：
 * - 写入非 undefined 值时自动创建中间纯对象；
 * - 删除键（value === undefined）时绝不创建空中间对象，也不破坏原始类型值。
 */
export function writePathValue(
  target: Record<string, unknown>,
  keyPath: string,
  value: unknown,
): void {
  const segments = keyPath.split('.');
  if (segments.some((seg) => !seg || FORBIDDEN_PATH_SEGMENTS.has(seg))) return;
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const next = cur[seg];
    if (!isPlainObject(next)) {
      if (value === undefined) return;
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  const leaf = segments[segments.length - 1];
  if (value === undefined) {
    delete cur[leaf];
  } else {
    cur[leaf] = structuredCloneSafe(value);
  }
}

function structuredCloneSafe<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function encodeNullable(value: unknown): unknown {
  return value === undefined ? COLLAB_UNDEFINED : structuredCloneSafe(value);
}

function decodeNullable(value: unknown): unknown {
  return value === COLLAB_UNDEFINED ? undefined : structuredCloneSafe(value);
}

/** 复制 2D 节点并移除 children 字段（children 由 nodeMeta.parentId 动态重组） */
function stripWidgetChildren(node: WidgetNode): Omit<WidgetNode, 'children'> {
  const clone = structuredCloneSafe(node);
  delete clone.children;
  return clone;
}

/** 对基线 3D 组件按 `(sortOrder, 原始下标)` 做稳定排序，保持与 OutlineTreePanel 一致 */
export function sortBase3DComponents(
  components: SceneComponentInstance[],
): SceneComponentInstance[] {
  return components
    .map((comp, idx) => ({ comp, idx }))
    .sort((a, b) => {
      const sa = typeof a.comp.sortOrder === 'number' ? a.comp.sortOrder : a.idx;
      const sb = typeof b.comp.sortOrder === 'number' ? b.comp.sortOrder : b.idx;
      return sa - sb || a.idx - b.idx;
    })
    .map((x) => x.comp);
}

/** Uint8Array → Base64（分块转换，避免大数组触发调用栈溢出） */
export function uint8ToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

/** Base64 → Uint8Array */
export function base64ToUint8(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export class SceneCollabSession {
  readonly sceneId: string;
  private doc!: Y.Doc;
  /** 1. 既有节点细粒度属性表（兼容阶段 5）：`${kind}:${nodeId}::${fieldPath}` */
  private nodeProps!: Y.Map<unknown>;
  /** 2. 2D 节点定义表（新建节点 & 基线删除复活兜底快照，不含 children） */
  private nodes2D!: Y.Map<Omit<WidgetNode, 'children'>>;
  /** 3. 3D 组件实例定义表（新建组件 & 基线删除复活兜底快照） */
  private nodes3D!: Y.Map<SceneComponentInstance>;
  /** 4. 节点结构元信息表：`${kind}:${id}::deleted|order` 与 `2D:${id}::parentId` */
  private nodeMeta!: Y.Map<unknown>;
  /** 5. 协同新增共用图层定义表（由 SEED_ORIGIN 写入，不随单次组件撤销移除） */
  private layersMap!: Y.Map<SceneLayer>;
  /** 6. 图层元信息表：`${layerId}::visible` */
  private layersMeta!: Y.Map<unknown>;
  /** 7. 事件绑定活跃表：`${bindingId}::exists|order|sourceId|event|enabled|remark` */
  private eventBindings!: Y.Map<unknown>;
  /** 8. 事件动作活跃表：`${bindingId}:${actionId}::exists|order|type|targetId|condition|delay|params.*` */
  private eventActions!: Y.Map<unknown>;
  /** 9. 场景全局变量活跃表：`${varKey}::exists|order|label|type|defaultValue|value` */
  private stateVarsMap!: Y.Map<unknown>;
  /** 只读兜底与基线锚点表（仅 SEED_ORIGIN 写入，不参与 LWW 活跃字段竞争） */
  private nodeFallbackMeta!: Y.Map<NodeFallbackMetaRecord>;
  private eventSnapshots!: Y.Map<EventSnapshotRecord>;
  private stateVarSnapshots!: Y.Map<StateVarSnapshotRecord>;
  private baseRanks!: Y.Map<string>;

  private structureMaps: Array<Y.Map<unknown>> = [];
  private undoManager!: Y.UndoManager;
  private readonly captureTimeoutMs: number;
  private readonly forcedClientId?: number;
  private readonly transport: CollabTransport;
  private readonly callbacks: SceneCollabCallbacks;
  private readonly unsubscribers: Array<() => void> = [];

  private status: CollabStatus = 'idle';
  private canEdit = true;
  private synced = false;
  private members: CollabMember[] = [];
  private version = 0;
  private error: CollabErrorPayload | null = null;
  private selectedNodeId: string | null = null;
  private hasPendingLocalUpdates = false;
  /** 收到运行时 READ_ONLY 拒绝后标记为 true，重建文档并重新拉取权威同步以清除本地脏写入 */
  private needsReadOnlyRecovery = false;
  private isUndoingOrRedoing = false;
  private destroyed = false;

  /** 合并单次操作内的 SEED + LOCAL 更新为单包广播（支持嵌套计数） */
  private outboundBatch: Uint8Array[] | null = null;
  private outboundBatchDepth = 0;

  /** 原子事务队列：将多个方法调用合并为单次 SEED + 单次 LOCAL（确保单步撤销） */
  private atomicDepth = 0;
  private atomicSeedOps: Array<() => void> = [];
  private atomicLocalOps: Array<() => void> = [];

  /** 上一次非离散编辑的 mergeKey，变更时自动截断 UndoManager 合并窗口 */
  private lastMergeKey: string | null = null;

  constructor(
    sceneId: string,
    callbacks: SceneCollabCallbacks,
    transport: CollabTransport = realtime,
    options?: { captureTimeoutMs?: number; clientId?: number },
  ) {
    this.sceneId = sceneId;
    this.callbacks = callbacks;
    this.transport = transport;
    this.captureTimeoutMs = options?.captureTimeoutMs ?? 500;
    this.forcedClientId = options?.clientId;
    this.initDoc();
  }

  private initDoc(): void {
    this.doc = new Y.Doc();
    if (typeof this.forcedClientId === 'number') {
      this.doc.clientID = this.forcedClientId;
    }
    this.nodeProps = this.doc.getMap<unknown>('nodeProps');
    this.nodes2D = this.doc.getMap<Omit<WidgetNode, 'children'>>('nodes2D');
    this.nodes3D = this.doc.getMap<SceneComponentInstance>('nodes3D');
    this.nodeMeta = this.doc.getMap<unknown>('nodeMeta');
    this.layersMap = this.doc.getMap<SceneLayer>('layers');
    this.layersMeta = this.doc.getMap<unknown>('layersMeta');
    this.eventBindings = this.doc.getMap<unknown>('eventBindings');
    this.eventActions = this.doc.getMap<unknown>('eventActions');
    this.stateVarsMap = this.doc.getMap<unknown>('stateVars');
    this.nodeFallbackMeta = this.doc.getMap<NodeFallbackMetaRecord>('nodeFallbackMeta');
    this.eventSnapshots = this.doc.getMap<EventSnapshotRecord>('eventSnapshots');
    this.stateVarSnapshots = this.doc.getMap<StateVarSnapshotRecord>('stateVarSnapshots');
    this.baseRanks = this.doc.getMap<string>('baseRanks');

    this.structureMaps = [
      this.nodes2D as Y.Map<unknown>,
      this.nodes3D as Y.Map<unknown>,
      this.nodeMeta,
      this.layersMap as Y.Map<unknown>,
      this.layersMeta,
      this.eventBindings,
      this.eventActions,
      this.stateVarsMap,
      this.nodeFallbackMeta as Y.Map<unknown>,
      this.eventSnapshots as Y.Map<unknown>,
      this.stateVarSnapshots as Y.Map<unknown>,
      this.baseRanks as Y.Map<unknown>,
    ];

    // 仅将实时活跃表纳入 Y.UndoManager 追踪范围；只读兜底表与共用图层表不随撤销被误删
    this.undoManager = new Y.UndoManager(
      [
        this.nodeProps,
        this.nodes2D as Y.Map<unknown>,
        this.nodes3D as Y.Map<unknown>,
        this.nodeMeta,
        this.layersMeta,
        this.eventBindings,
        this.eventActions,
        this.stateVarsMap,
      ],
      {
        trackedOrigins: new Set([LOCAL_ORIGIN]),
        captureTimeout: this.captureTimeoutMs,
      },
    );
    this.doc.on('update', this.handleDocUpdate);
    this.doc.on('afterTransaction', this.handleAfterTransaction);
    this.undoManager.on('stack-item-added', this.handleStackItemAdded);
    this.undoManager.on('stack-item-popped', this.emitStatus);
  }

  private disposeDoc(): void {
    this.doc.off('update', this.handleDocUpdate);
    this.doc.off('afterTransaction', this.handleAfterTransaction);
    this.undoManager.off('stack-item-added', this.handleStackItemAdded);
    this.undoManager.off('stack-item-popped', this.emitStatus);
    this.undoManager.destroy();
    this.doc.destroy();
  }

  /** 启动协同会话并加入房间 */
  async start(): Promise<void> {
    if (this.destroyed || this.status !== 'idle') return;
    this.status = 'connecting';
    this.error = null;
    this.emitStatus();

    this.unsubscribers.push(
      this.transport.onConnection((connected) => {
        if (this.destroyed) return;
        if (!connected) {
          this.synced = false;
          this.status = 'reconnecting';
          this.emitStatus();
        } else if (this.status === 'reconnecting') {
          this.status = 'connecting';
          this.emitStatus();
        }
      }),
      this.transport.onCollabSync((payload) => {
        if (this.destroyed || payload.sceneId !== this.sceneId) return;
        this.handleSync(payload);
      }),
      this.transport.onCollabUpdate((payload) => {
        if (this.destroyed || payload.sceneId !== this.sceneId) return;
        this.handleRemoteUpdate(payload);
      }),
      this.transport.onCollabMembers((payload) => {
        if (this.destroyed || payload.sceneId !== this.sceneId) return;
        this.members = payload.members;
        this.emitStatus();
      }),
      this.transport.onCollabError((payload) => {
        if (this.destroyed) return;
        if (payload.sceneId && payload.sceneId !== this.sceneId) return;
        this.error = payload;
        if (payload.code === 'READ_ONLY') {
          this.canEdit = false;
          this.hasPendingLocalUpdates = false;
          this.needsReadOnlyRecovery = true;
          // 立即重建干净 Y.Doc 并重新拉取服务端权威状态，彻底清除被拒绝的本地未授权写入
          this.disposeDoc();
          this.initDoc();
          if (this.transport.connected) {
            this.transport.joinCollab(this.sceneId);
          } else {
            this.callbacks.onApplyCanvasStructure?.('sync');
            this.callbacks.onReadOnlyReset?.();
          }
        } else if (
          payload.code === 'PERMISSION_DENIED' ||
          payload.code === 'FORBIDDEN' ||
          payload.code === 'SCENE_NOT_FOUND'
        ) {
          this.status = 'error';
          this.canEdit = false;
          if (this.needsReadOnlyRecovery) {
            this.needsReadOnlyRecovery = false;
            this.callbacks.onApplyCanvasStructure?.('sync');
            this.callbacks.onReadOnlyReset?.();
          }
        }
        this.emitStatus();
      }),
    );

    if (this.transport.onCollabReset) {
      this.unsubscribers.push(
        this.transport.onCollabReset((payload) => {
          if (this.destroyed || payload.sceneId !== this.sceneId) return;
          this.callbacks.onRemoteReset?.(payload);
        }),
      );
    }

    await this.transport.ensure();
    if (this.destroyed) return;
    this.transport.joinCollab(this.sceneId);
  }

  /**
   * 原子执行一组本地协同写入：
   * - 将回调内所有操作合并为 1 个 `SEED_ORIGIN` 事务 + 1 个 `LOCAL_ORIGIN` 事务；
   * - 保证无论 `captureTimeoutMs` 是否为 0，均对应 1 步本地撤销与 1 条网络增量包。
   */
  runAtomicLocalTransaction(fn: () => void): boolean {
    if (this.destroyed || !this.canEdit) return false;
    this.atomicDepth += 1;
    this.beginOutboundBatch();
    try {
      fn();
      if (this.atomicDepth === 1) {
        const seedOps = this.atomicSeedOps.splice(0);
        const localOps = this.atomicLocalOps.splice(0);
        if (localOps.length === 0) return false;
        this.lastMergeKey = null;
        this.undoManager.stopCapturing();
        if (seedOps.length > 0) {
          this.doc.transact(() => {
            for (const op of seedOps) op();
          }, SEED_ORIGIN);
        }
        this.doc.transact(() => {
          for (const op of localOps) op();
        }, LOCAL_ORIGIN);
        this.undoManager.stopCapturing();
        return this.canEdit;
      }
      return this.atomicLocalOps.length > 0;
    } finally {
      this.atomicDepth -= 1;
      if (this.atomicDepth === 0) {
        this.atomicSeedOps.length = 0;
        this.atomicLocalOps.length = 0;
      }
      this.endOutboundBatch();
    }
  }

  private executeLocalMutation(
    seedFn: (() => void) | null,
    localFn: () => void,
    options?: { mergeKey?: string; discrete?: boolean },
  ): void {
    if (this.atomicDepth > 0) {
      if (seedFn) this.atomicSeedOps.push(seedFn);
      this.atomicLocalOps.push(localFn);
      return;
    }

    const discrete = options?.discrete ?? false;
    const mergeKey = options?.mergeKey ?? null;
    if (discrete || !mergeKey || mergeKey !== this.lastMergeKey) {
      this.undoManager.stopCapturing();
    }

    this.beginOutboundBatch();
    try {
      if (seedFn) {
        this.doc.transact(seedFn, SEED_ORIGIN);
      }
      this.doc.transact(localFn, LOCAL_ORIGIN);
    } finally {
      this.endOutboundBatch();
    }

    if (discrete) {
      this.undoManager.stopCapturing();
      this.lastMergeKey = null;
    } else {
      this.lastMergeKey = mergeKey;
    }
  }

  private beginOutboundBatch(): void {
    if (this.outboundBatchDepth === 0) {
      this.outboundBatch = [];
    }
    this.outboundBatchDepth += 1;
  }

  private endOutboundBatch(): void {
    this.outboundBatchDepth -= 1;
    if (this.outboundBatchDepth === 0) {
      const batch = this.outboundBatch;
      this.outboundBatch = null;
      if (batch && batch.length > 0) {
        const merged = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
        this.dispatchOutboundUpdate(merged);
      }
    }
  }

  // -------------------------------------------------------------- 节点属性协同

  /**
   * 写入本地节点属性变更（带字段级 diff 过滤、显式 `COLLAB_UNDEFINED` 删键哨兵与单包合并广播）。
   */
  applyLocalPatch(
    kind: CollabNodeKind,
    nodeId: string,
    patch: Record<string, unknown>,
    prevNodeSnapshot?: Record<string, unknown>,
    options?: CollabPatchOptions,
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    const computed = this.computePropertyDiff(
      kind,
      nodeId,
      patch,
      prevNodeSnapshot,
      options?.replaceSubtrees,
    );
    if (!computed) return false;

    const { seedEntries, changedSets, deletedPaths } = computed;
    this.executeLocalMutation(
      seedEntries.length > 0
        ? () => {
            for (const [entryKey, prevEncoded] of seedEntries) {
              if (!this.nodeProps.has(entryKey)) {
                this.nodeProps.set(entryKey, prevEncoded);
              }
            }
          }
        : null,
      () => {
        for (const [fieldPath, nextVal] of changedSets) {
          this.nodeProps.set(buildCollabEntryKey(kind, nodeId, fieldPath), nextVal);
        }
        for (const [fieldPath] of deletedPaths) {
          // 显式写入 COLLAB_UNDEFINED 哨兵，保证后加入客户端及后续结构投影均不复活基线旧样式/旧键
          this.nodeProps.set(buildCollabEntryKey(kind, nodeId, fieldPath), COLLAB_UNDEFINED);
        }
      },
      { mergeKey: options?.mergeKey, discrete: options?.discrete },
    );
    return this.canEdit;
  }

  /**
   * 批量写入多个节点的属性变更（用于多选拖拽 commitDrag / alignNodes），
   * 合并为单步本地撤销与单条网络增量包。
   */
  applyLocalBatchPatches(items: CollabBatchPatchItem[]): boolean {
    if (this.destroyed || !this.canEdit || items.length === 0) return false;
    let anyChanged = false;
    this.runAtomicLocalTransaction(() => {
      for (const item of items) {
        const ok = this.applyLocalPatch(
          item.kind,
          item.nodeId,
          item.patch,
          item.prevNodeSnapshot,
          item.replaceSubtrees ? { replaceSubtrees: item.replaceSubtrees } : undefined,
        );
        if (ok) anyChanged = true;
      }
    });
    return anyChanged && this.canEdit;
  }

  private computePropertyDiff(
    kind: CollabNodeKind,
    nodeId: string,
    patch: Record<string, unknown>,
    prevNodeSnapshot?: Record<string, unknown>,
    replaceSubtrees?: string[],
  ): {
    seedEntries: Array<[string, unknown]>;
    changedSets: Array<[string, unknown, unknown]>;
    deletedPaths: Array<[string, unknown]>;
  } | null {
    const flatEntries = flattenPropertyPatch(patch);
    const nextPathSet = new Set(flatEntries.map(([p]) => p));

    const changedSets: Array<[string, unknown, unknown]> = [];
    for (const [fieldPath, nextVal] of flatEntries) {
      const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
      const rawMapVal = this.nodeProps.get(entryKey);
      const prevVal = prevNodeSnapshot
        ? readPathValue(prevNodeSnapshot, fieldPath)
        : decodeNullable(rawMapVal);
      if (prevNodeSnapshot && isDeepEqual(prevVal, nextVal)) {
        continue;
      }
      changedSets.push([fieldPath, nextVal, prevVal]);
    }

    const deletedPaths: Array<[string, unknown]> = [];
    const subtrees = replaceSubtrees ?? [];
    if (subtrees.length > 0) {
      const nodePrefix = `${kind}:${nodeId}${FIELD_SEP}`;
      for (const rootKey of subtrees) {
        if (!Object.prototype.hasOwnProperty.call(patch, rootKey)) continue;
        const candidateKeys = new Set<string>();
        if (prevNodeSnapshot && isPlainObject(prevNodeSnapshot[rootKey])) {
          for (const [p] of flattenPropertyPatch(
            prevNodeSnapshot[rootKey] as Record<string, unknown>,
            rootKey,
          )) {
            candidateKeys.add(p);
          }
        }
        const subPrefix = `${nodePrefix}${rootKey}.`;
        this.nodeProps.forEach((val, entryKey) => {
          if (entryKey.startsWith(subPrefix) && val !== COLLAB_UNDEFINED) {
            candidateKeys.add(entryKey.slice(nodePrefix.length));
          }
        });
        for (const fieldPath of candidateKeys) {
          if (!nextPathSet.has(fieldPath)) {
            const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
            const prevVal = prevNodeSnapshot
              ? readPathValue(prevNodeSnapshot, fieldPath)
              : decodeNullable(this.nodeProps.get(entryKey));
            deletedPaths.push([fieldPath, prevVal]);
          }
        }
      }
    }

    if (changedSets.length === 0 && deletedPaths.length === 0) {
      return null;
    }

    // 仅对本次即将改写的键写 SEED（新增属性以 COLLAB_UNDEFINED 作为基线，确保保存后撤销同步删除）
    const seedEntries: Array<[string, unknown]> = [];
    for (const [fieldPath, , prevVal] of changedSets) {
      const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
      if (!this.nodeProps.has(entryKey)) {
        seedEntries.push([entryKey, encodeNullable(prevVal)]);
      }
    }
    for (const [fieldPath, prevVal] of deletedPaths) {
      const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
      if (!this.nodeProps.has(entryKey) && prevVal !== undefined) {
        seedEntries.push([entryKey, structuredCloneSafe(prevVal)]);
      }
    }

    return { seedEntries, changedSets, deletedPaths };
  }

  // -------------------------------------------------------------- 节点增删与复制协同

  /**
   * 新增或复制 2D 节点（支持容器整棵子树、自动补齐的共用默认 DOM 层与同父兄弟 `baseRanks` 固化）：
   * - 共用默认 DOM 层、同父兄弟基线 rank 与新节点的 tombstone 基线写入 `SEED_ORIGIN`：
   *   既避免撤销首个组件删掉共用图层，又确保保存后基线漂移时复制插入位置一致与保存后撤销同步隐藏。
   */
  addWidgetNodes(
    items: CollabWidgetAddItem[],
    createdLayer?: SceneLayer,
    siblingBaseRanks?: Map<string, string>,
  ): boolean {
    if (this.destroyed || !this.canEdit || items.length === 0) return false;
    this.executeLocalMutation(
      () => {
        if (createdLayer && !this.layersMap.has(createdLayer.id)) {
          this.layersMap.set(createdLayer.id, structuredCloneSafe(createdLayer));
        }
        if (siblingBaseRanks) {
          for (const [nodeId, rank] of siblingBaseRanks) {
            const baseKey = `2D:${nodeId}`;
            if (!this.baseRanks.has(baseKey) && isValidRank(rank)) {
              this.baseRanks.set(baseKey, rank);
            }
          }
        }
        for (const item of items) {
          const delKey = `2D:${item.node.id}${FIELD_SEP}deleted`;
          if (!this.nodeMeta.has(delKey)) {
            this.nodeMeta.set(delKey, true);
          }
        }
      },
      () => {
        for (const item of items) {
          const cleanNode = stripWidgetChildren(item.node);
          this.nodes2D.set(cleanNode.id, cleanNode);
          this.nodeMeta.set(`2D:${cleanNode.id}${FIELD_SEP}deleted`, false);
          this.nodeMeta.set(`2D:${cleanNode.id}${FIELD_SEP}parentId`, item.parentId);
          this.nodeMeta.set(`2D:${cleanNode.id}${FIELD_SEP}order`, item.order);
        }
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 新增或复制 3D 组件实例，单步撤销（含保存后撤销 tombstone 保护） */
  add3DComponents(items: CollabComponentAddItem[]): boolean {
    if (this.destroyed || !this.canEdit || items.length === 0) return false;
    this.executeLocalMutation(
      () => {
        for (const item of items) {
          const delKey = `3D:${item.comp.id}${FIELD_SEP}deleted`;
          if (!this.nodeMeta.has(delKey)) {
            this.nodeMeta.set(delKey, true);
          }
        }
      },
      () => {
        for (const item of items) {
          const clone = structuredCloneSafe(item.comp);
          this.nodes3D.set(clone.id, clone);
          this.nodeMeta.set(`3D:${clone.id}${FIELD_SEP}deleted`, false);
          this.nodeMeta.set(`3D:${clone.id}${FIELD_SEP}order`, item.order);
        }
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /**
   * 删除 2D/3D 节点并级联清理引用它们的事件绑定：
   * - 在 `SEED_ORIGIN` 中仅向活跃表 seed 本次即将覆写的 `deleted` / `exists` 单个 tombstone 键，
   *   绝不向活跃字段表回写旧 order / parentId / 事件字段（杜绝高 clientID 覆写远端并发修改）；
   * - 复活所需快照单独存入只读兜底表（`nodes2D` / `nodes3D` / `nodeFallbackMeta` / `eventSnapshots`）。
   */
  removeNodes(payload: CollabRemoveNodesPayload): boolean {
    if (this.destroyed || !this.canEdit) return false;
    if (
      payload.nodes2D.length === 0 &&
      payload.nodes3D.length === 0 &&
      payload.removedEvents.length === 0
    ) {
      return false;
    }

    this.executeLocalMutation(
      () => {
        for (const item of payload.nodes2D) {
          const clean = stripWidgetChildren(item.node);
          if (!this.nodes2D.has(clean.id)) {
            this.nodes2D.set(clean.id, clean);
          }
          const fbKey = `2D:${clean.id}`;
          if (!this.nodeFallbackMeta.has(fbKey)) {
            this.nodeFallbackMeta.set(fbKey, { parentId: item.parentId, order: item.order });
          }
          const delKey = `2D:${clean.id}${FIELD_SEP}deleted`;
          if (!this.nodeMeta.has(delKey)) {
            this.nodeMeta.set(delKey, false);
          }
        }
        for (const item of payload.descendants2D ?? []) {
          const clean = stripWidgetChildren(item.node);
          if (!this.nodes2D.has(clean.id)) {
            this.nodes2D.set(clean.id, clean);
          }
          const fbKey = `2D:${clean.id}`;
          if (!this.nodeFallbackMeta.has(fbKey)) {
            this.nodeFallbackMeta.set(fbKey, { parentId: item.parentId, order: item.order });
          }
        }
        for (const item of payload.nodes3D) {
          const clone = structuredCloneSafe(item.comp);
          if (!this.nodes3D.has(clone.id)) {
            this.nodes3D.set(clone.id, clone);
          }
          const fbKey = `3D:${clone.id}`;
          if (!this.nodeFallbackMeta.has(fbKey)) {
            this.nodeFallbackMeta.set(fbKey, { order: item.order });
          }
          const delKey = `3D:${clone.id}${FIELD_SEP}deleted`;
          if (!this.nodeMeta.has(delKey)) {
            this.nodeMeta.set(delKey, false);
          }
        }
        for (const item of payload.removedEvents) {
          this.saveEventFallbackSnapshot(item.binding, item.order);
          const existsKey = `${item.binding.id}${FIELD_SEP}exists`;
          if (!this.eventBindings.has(existsKey)) {
            this.eventBindings.set(existsKey, true);
          }
        }
      },
      () => {
        for (const item of payload.nodes2D) {
          this.nodeMeta.set(`2D:${item.node.id}${FIELD_SEP}deleted`, true);
        }
        for (const item of payload.nodes3D) {
          this.nodeMeta.set(`3D:${item.comp.id}${FIELD_SEP}deleted`, true);
        }
        for (const item of payload.removedEvents) {
          this.eventBindings.set(`${item.binding.id}${FIELD_SEP}exists`, false);
        }
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  // -------------------------------------------------------------- 图层排序与显隐协同

  /**
   * 写入节点最小移动集的 Fractional Rank 更新：
   * - 在 `SEED_ORIGIN` 中将同作用域全部兄弟的共同基线 rank 固化进只读 `baseRanks`（免疫 REST 保存下标漂移）；
   * - 仅对真正移动的节点在 `LOCAL_ORIGIN` 写 `nodeMeta` 新 rank，保证并发拖拽不同节点 100% 无损合并；
   * - 可选清理参与排序节点在 `nodeProps` 中的旧 `rect.zIndex` / `sortOrder` 覆盖（写入 `COLLAB_UNDEFINED`）。
   */
  reorderNodes(
    kind: CollabNodeKind,
    rankUpdates: Map<string, string>,
    siblingBaseRanks?: Map<string, string>,
    clearPropKeys?: Array<{ nodeId: string; fieldPath: string; prevVal?: unknown }>,
    reorderScopeKey?: string,
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    if (rankUpdates.size === 0 && (!clearPropKeys || clearPropKeys.length === 0)) return false;

    const reorderedMetaKey = reorderScopeKey ? `${reorderScopeKey}${FIELD_SEP}reordered` : null;
    this.executeLocalMutation(
      () => {
        if (siblingBaseRanks) {
          for (const [nodeId, rank] of siblingBaseRanks) {
            const baseKey = `${kind}:${nodeId}`;
            if (!this.baseRanks.has(baseKey) && isValidRank(rank)) {
              this.baseRanks.set(baseKey, rank);
            }
          }
        }
        if (reorderedMetaKey && !this.layersMeta.has(reorderedMetaKey)) {
          this.layersMeta.set(reorderedMetaKey, false);
        }
        for (const item of clearPropKeys ?? []) {
          const propKey = buildCollabEntryKey(kind, item.nodeId, item.fieldPath);
          if (!this.nodeProps.has(propKey) && item.prevVal !== undefined) {
            this.nodeProps.set(propKey, structuredCloneSafe(item.prevVal));
          }
        }
      },
      () => {
        if (reorderedMetaKey) {
          this.layersMeta.set(reorderedMetaKey, true);
        }
        for (const [nodeId, rank] of rankUpdates) {
          this.nodeMeta.set(`${kind}:${nodeId}${FIELD_SEP}order`, rank);
        }
        for (const item of clearPropKeys ?? []) {
          const propKey = buildCollabEntryKey(kind, item.nodeId, item.fieldPath);
          if (this.nodeProps.has(propKey)) {
            this.nodeProps.set(propKey, COLLAB_UNDEFINED);
          }
        }
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 图层显隐协同 */
  setLayerVisible(
    layerId: string,
    visible: boolean,
    prevVisible: boolean,
    layerSnapshot?: SceneLayer,
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    const visKey = `${layerId}${FIELD_SEP}visible`;
    this.executeLocalMutation(
      () => {
        if (layerSnapshot && !this.layersMap.has(layerId)) {
          this.layersMap.set(layerId, structuredCloneSafe(layerSnapshot));
        }
        if (!this.layersMeta.has(visKey)) {
          this.layersMeta.set(visKey, prevVisible);
        }
      },
      () => {
        this.layersMeta.set(visKey, visible);
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  // -------------------------------------------------------------- 事件编排协同

  /** 新增事件绑定（含可选初始动作列表），单步撤销（含保存后撤销 tombstone 保护） */
  addEventBinding(binding: EventBinding, order: string): boolean {
    if (this.destroyed || !this.canEdit) return false;
    this.executeLocalMutation(
      () => {
        const existsKey = `${binding.id}${FIELD_SEP}exists`;
        if (!this.eventBindings.has(existsKey)) {
          this.eventBindings.set(existsKey, false);
        }
        for (const act of binding.actions) {
          const actExistsKey = `${binding.id}:${act.id}${FIELD_SEP}exists`;
          if (!this.eventActions.has(actExistsKey)) {
            this.eventActions.set(actExistsKey, false);
          }
        }
      },
      () => {
        this.writeEventBindingFields(binding, order);
        binding.actions.forEach((act, idx) => {
          this.writeEventActionFields(binding.id, act, rankFromIndex(idx));
        });
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 更新事件绑定字段（仅写入并 seed 变动字段，确保并发编辑不同字段 100% 无损合并） */
  updateEventBinding(
    bindingId: string,
    patch: Partial<EventBinding>,
    prevBinding: EventBinding,
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    const fields: Array<keyof Pick<EventBinding, 'sourceId' | 'event' | 'enabled' | 'remark'>> = [
      'sourceId',
      'event',
      'enabled',
      'remark',
    ];
    const changed: Array<[string, unknown, unknown]> = [];
    for (const f of fields) {
      if (!Object.prototype.hasOwnProperty.call(patch, f)) continue;
      const nextVal = patch[f];
      const prevVal = prevBinding[f];
      if (isDeepEqual(prevVal, nextVal)) continue;
      changed.push([f, encodeNullable(nextVal), encodeNullable(prevVal)]);
    }
    if (changed.length === 0) return false;

    this.executeLocalMutation(
      () => {
        for (const [f, , prevEncoded] of changed) {
          const key = `${bindingId}${FIELD_SEP}${f}`;
          if (!this.eventBindings.has(key)) {
            this.eventBindings.set(key, prevEncoded);
          }
        }
      },
      () => {
        for (const [f, nextEncoded] of changed) {
          this.eventBindings.set(`${bindingId}${FIELD_SEP}${f}`, nextEncoded);
        }
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 删除事件绑定（仅 seed 自身 exists=true，复活快照存只读兜底表，不覆盖并发动作编辑） */
  removeEventBinding(binding: EventBinding, prevOrder?: string): boolean {
    if (this.destroyed || !this.canEdit) return false;
    this.executeLocalMutation(
      () => {
        this.saveEventFallbackSnapshot(binding, prevOrder);
        const existsKey = `${binding.id}${FIELD_SEP}exists`;
        if (!this.eventBindings.has(existsKey)) {
          this.eventBindings.set(existsKey, true);
        }
      },
      () => {
        this.eventBindings.set(`${binding.id}${FIELD_SEP}exists`, false);
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 新增事件动作（含保存后撤销 tombstone 保护） */
  addEventAction(bindingId: string, action: EventAction, order: string): boolean {
    if (this.destroyed || !this.canEdit) return false;
    this.executeLocalMutation(
      () => {
        const existsKey = `${bindingId}:${action.id}${FIELD_SEP}exists`;
        if (!this.eventActions.has(existsKey)) {
          this.eventActions.set(existsKey, false);
        }
      },
      () => {
        this.writeEventActionFields(bindingId, action, order);
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 更新事件动作（仅写入并 seed 变动字段，支持 params 细粒度并发合并、删键标记与 mergeKey 合并窗口） */
  updateEventAction(
    bindingId: string,
    actionId: string,
    patch: Partial<EventAction>,
    prevAction: EventAction,
    options?: { mergeKey?: string; discrete?: boolean },
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    const prefix = `${bindingId}:${actionId}${FIELD_SEP}`;
    const scalarFields: Array<
      keyof Pick<EventAction, 'type' | 'targetId' | 'condition' | 'delay'>
    > = ['type', 'targetId', 'condition', 'delay'];

    const scalarChanges: Array<[string, unknown, unknown]> = [];
    for (const f of scalarFields) {
      if (!Object.prototype.hasOwnProperty.call(patch, f)) continue;
      const nextVal = patch[f];
      const prevVal = prevAction[f];
      if (isDeepEqual(prevVal, nextVal)) continue;
      scalarChanges.push([f, encodeNullable(nextVal), encodeNullable(prevVal)]);
    }

    const paramChanges: Array<[string, unknown, unknown]> = [];
    const paramDeletes: Array<[string, unknown]> = [];
    if (Object.prototype.hasOwnProperty.call(patch, 'params')) {
      const nextParams = isPlainObject(patch.params) ? patch.params : {};
      const prevParams = isPlainObject(prevAction.params) ? prevAction.params : {};
      const flatNext = flattenPropertyPatch(nextParams, 'params');
      const nextPathSet = new Set(flatNext.map(([p]) => p));

      for (const [subPath, nextVal] of flatNext) {
        const prevVal = readPathValue({ params: prevParams }, subPath);
        if (isDeepEqual(prevVal, nextVal)) continue;
        paramChanges.push([subPath, nextVal, prevVal]);
      }

      const candidateKeys = new Set<string>();
      for (const [p] of flattenPropertyPatch(prevParams, 'params')) {
        candidateKeys.add(p);
      }
      const paramPrefix = `${prefix}params.`;
      this.eventActions.forEach((val, k) => {
        if (k.startsWith(paramPrefix) && val !== COLLAB_UNDEFINED) {
          candidateKeys.add(k.slice(prefix.length));
        }
      });
      for (const subPath of candidateKeys) {
        if (!nextPathSet.has(subPath)) {
          const prevVal = readPathValue({ params: prevParams }, subPath);
          paramDeletes.push([subPath, prevVal]);
        }
      }
    }

    if (scalarChanges.length === 0 && paramChanges.length === 0 && paramDeletes.length === 0) {
      return false;
    }

    this.executeLocalMutation(
      () => {
        for (const [f, , prevEncoded] of scalarChanges) {
          const key = `${prefix}${f}`;
          if (!this.eventActions.has(key)) {
            this.eventActions.set(key, prevEncoded);
          }
        }
        for (const [subPath, , prevVal] of paramChanges) {
          const key = `${prefix}${subPath}`;
          if (!this.eventActions.has(key)) {
            this.eventActions.set(key, encodeNullable(prevVal));
          }
        }
        for (const [subPath, prevVal] of paramDeletes) {
          const key = `${prefix}${subPath}`;
          if (!this.eventActions.has(key) && prevVal !== undefined) {
            this.eventActions.set(key, structuredCloneSafe(prevVal));
          }
        }
      },
      () => {
        for (const [f, nextEncoded] of scalarChanges) {
          this.eventActions.set(`${prefix}${f}`, nextEncoded);
        }
        for (const [subPath, nextVal] of paramChanges) {
          this.eventActions.set(`${prefix}${subPath}`, nextVal);
        }
        for (const [subPath] of paramDeletes) {
          this.eventActions.set(`${prefix}${subPath}`, COLLAB_UNDEFINED);
        }
      },
      { mergeKey: options?.mergeKey, discrete: options?.discrete ?? !options?.mergeKey },
    );
    return this.canEdit;
  }

  /** 删除事件动作（仅 seed 自身 exists=true，复活快照存只读兜底表，不覆盖并发动作编辑） */
  removeEventAction(
    binding: EventBinding,
    action: EventAction,
    prevBindingOrder?: string,
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    this.executeLocalMutation(
      () => {
        this.saveEventFallbackSnapshot(binding, prevBindingOrder);
        const existsKey = `${binding.id}:${action.id}${FIELD_SEP}exists`;
        if (!this.eventActions.has(existsKey)) {
          this.eventActions.set(existsKey, true);
        }
      },
      () => {
        this.eventActions.set(`${binding.id}:${action.id}${FIELD_SEP}exists`, false);
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  /** 重排某事件绑定下的动作顺序（Fractional Rank 最小移动集 + baseRanks 锚定） */
  reorderEventActions(
    bindingId: string,
    rankUpdates: Map<string, string>,
    siblingBaseRanks?: Map<string, string>,
  ): boolean {
    if (this.destroyed || !this.canEdit || rankUpdates.size === 0) return false;
    this.executeLocalMutation(
      () => {
        if (siblingBaseRanks) {
          for (const [actionId, rank] of siblingBaseRanks) {
            const baseKey = `act:${bindingId}:${actionId}`;
            if (!this.baseRanks.has(baseKey) && isValidRank(rank)) {
              this.baseRanks.set(baseKey, rank);
            }
          }
        }
      },
      () => {
        for (const [actionId, rank] of rankUpdates) {
          this.eventActions.set(`${bindingId}:${actionId}${FIELD_SEP}order`, rank);
        }
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  private writeEventBindingFields(binding: EventBinding, order: string): void {
    const p = `${binding.id}${FIELD_SEP}`;
    this.eventBindings.set(`${p}exists`, true);
    this.eventBindings.set(`${p}order`, order);
    this.eventBindings.set(`${p}sourceId`, binding.sourceId);
    this.eventBindings.set(`${p}event`, binding.event);
    this.eventBindings.set(`${p}enabled`, binding.enabled !== false);
    this.eventBindings.set(`${p}remark`, encodeNullable(binding.remark));
  }

  private writeEventActionFields(bindingId: string, action: EventAction, order: string): void {
    const p = `${bindingId}:${action.id}${FIELD_SEP}`;
    this.eventActions.set(`${p}exists`, true);
    this.eventActions.set(`${p}order`, order);
    this.eventActions.set(`${p}type`, action.type);
    this.eventActions.set(`${p}targetId`, encodeNullable(action.targetId));
    this.eventActions.set(`${p}condition`, encodeNullable(action.condition));
    this.eventActions.set(`${p}delay`, encodeNullable(action.delay));
    if (isPlainObject(action.params)) {
      for (const [subPath, val] of flattenPropertyPatch(action.params, 'params')) {
        this.eventActions.set(`${p}${subPath}`, val);
      }
    }
  }

  private saveEventFallbackSnapshot(binding: EventBinding, order?: string): void {
    if (!this.eventSnapshots.has(binding.id)) {
      this.eventSnapshots.set(binding.id, {
        binding: structuredCloneSafe(binding),
        order,
      });
    }
  }

  // -------------------------------------------------------------- 场景全局变量（stateVars）协同

  /** 新增、更新或重命名场景全局变量（字段级 diff + 原型污染防护 + 只读兜底表分离） */
  upsertStateVar(
    variable: PageVariable,
    value: unknown,
    order: string,
    prev?: {
      renamedFromKey?: string;
      renamedFromVar?: PageVariable;
      renamedFromValue?: unknown;
      renamedFromOrder?: string;
      existingVar?: PageVariable;
      existingValue?: unknown;
      existingOrder?: string;
    },
    options?: { mergeKey?: string; discrete?: boolean },
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    const key = variable.key.trim();
    if (!key || FORBIDDEN_PATH_SEGMENTS.has(key)) return false;

    const p = `${key}${FIELD_SEP}`;
    const prevVar = prev?.existingVar;
    const isCreate = !prevVar;
    const renameKey = prev?.renamedFromKey?.trim();
    const isRename = Boolean(
      renameKey && renameKey !== key && !FORBIDDEN_PATH_SEGMENTS.has(renameKey),
    );

    const nextLabel = variable.label?.trim() || undefined;
    const nextDefault = encodeNullable(variable.defaultValue);
    const nextVal = encodeNullable(value);

    const fieldChanges: Array<[string, unknown, unknown]> = [];
    if (isCreate) {
      fieldChanges.push(['exists', true, false]);
      fieldChanges.push(['order', order, undefined]);
      fieldChanges.push(['label', encodeNullable(nextLabel), undefined]);
      fieldChanges.push(['type', variable.type, undefined]);
      fieldChanges.push(['defaultValue', nextDefault, undefined]);
      fieldChanges.push(['value', nextVal, undefined]);
    } else {
      // 既有变量更新或重命名覆盖既有目标 key：仅对变更字段做 diff 与 seed，绝不将目标 exists 错 seed 为 false
      if (!isDeepEqual(prevVar.label?.trim() || undefined, nextLabel)) {
        fieldChanges.push([
          'label',
          encodeNullable(nextLabel),
          encodeNullable(prevVar.label?.trim() || undefined),
        ]);
      }
      if (prevVar.type !== variable.type) {
        fieldChanges.push(['type', variable.type, prevVar.type]);
      }
      if (!isDeepEqual(prevVar.defaultValue, variable.defaultValue)) {
        fieldChanges.push(['defaultValue', nextDefault, encodeNullable(prevVar.defaultValue)]);
      }
      if (!isDeepEqual(prev?.existingValue, value)) {
        fieldChanges.push(['value', nextVal, encodeNullable(prev?.existingValue)]);
      }
      if (!isRename && fieldChanges.length === 0) return false;
    }

    this.executeLocalMutation(
      () => {
        if (isRename && renameKey && prev?.renamedFromVar) {
          this.saveStateVarFallbackSnapshot(
            prev.renamedFromVar,
            prev.renamedFromValue,
            prev.renamedFromOrder,
          );
          const oldExistsKey = `${renameKey}${FIELD_SEP}exists`;
          if (!this.stateVarsMap.has(oldExistsKey)) {
            this.stateVarsMap.set(oldExistsKey, true);
          }
        }
        if (isCreate) {
          const newExistsKey = `${p}exists`;
          if (!this.stateVarsMap.has(newExistsKey)) {
            this.stateVarsMap.set(newExistsKey, false);
          }
        } else {
          if (isRename && prevVar) {
            this.saveStateVarFallbackSnapshot(prevVar, prev?.existingValue, prev?.existingOrder);
          }
          // 仅对本次实际变动的字段做 SEED，避免并发修改不同字段发生 LWW 覆盖
          for (const [field, , prevEncoded] of fieldChanges) {
            const entryKey = `${p}${field}`;
            if (!this.stateVarsMap.has(entryKey) && prevEncoded !== undefined) {
              this.stateVarsMap.set(entryKey, prevEncoded);
            }
          }
        }
      },
      () => {
        if (isRename && renameKey) {
          this.stateVarsMap.set(`${renameKey}${FIELD_SEP}exists`, false);
        }
        for (const [field, encoded] of fieldChanges) {
          this.stateVarsMap.set(`${p}${field}`, encoded);
        }
      },
      { mergeKey: options?.mergeKey, discrete: options?.discrete ?? true },
    );
    return this.canEdit;
  }

  /** 删除场景全局变量（仅 seed 自身 exists=true，复活快照存只读兜底表） */
  removeStateVar(
    key: string,
    prev: { variable?: PageVariable; value?: unknown; order?: string },
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;
    const k = key.trim();
    if (!k || FORBIDDEN_PATH_SEGMENTS.has(k)) return false;
    this.executeLocalMutation(
      () => {
        const seedVar: PageVariable = prev.variable ?? {
          key: k,
          type:
            typeof prev.value === 'number'
              ? 'number'
              : typeof prev.value === 'boolean'
                ? 'boolean'
                : typeof prev.value === 'object' && prev.value !== null
                  ? 'object'
                  : 'string',
          defaultValue: prev.value,
        };
        this.saveStateVarFallbackSnapshot(seedVar, prev.value, prev.order);
        const existsKey = `${k}${FIELD_SEP}exists`;
        if (!this.stateVarsMap.has(existsKey)) {
          this.stateVarsMap.set(existsKey, true);
        }
      },
      () => {
        this.stateVarsMap.set(`${k}${FIELD_SEP}exists`, false);
      },
      { discrete: true },
    );
    return this.canEdit;
  }

  private saveStateVarFallbackSnapshot(
    variable: PageVariable,
    value: unknown,
    order?: string,
  ): void {
    if (!this.stateVarSnapshots.has(variable.key)) {
      this.stateVarSnapshots.set(variable.key, {
        variable: structuredCloneSafe(variable),
        value: encodeNullable(value),
        order,
      });
    }
  }

  // -------------------------------------------------------------- 确定性画布投影

  /** 当前 Y.Doc 是否存在任意协同记录 */
  hasAnyData(): boolean {
    if (this.nodeProps.size > 0) return true;
    return this.structureMaps.some((m) => m.size > 0);
  }

  /** 读取某节点当前的显式 order rank（优先实时 nodeMeta，其次固化基线 baseRanks） */
  getNodeOrderRank(kind: CollabNodeKind, nodeId: string): string | null {
    const active = this.nodeMeta.get(`${kind}:${nodeId}${FIELD_SEP}order`);
    if (isValidRank(active)) return active;
    const base = this.baseRanks.get(`${kind}:${nodeId}`);
    return isValidRank(base) ? base : null;
  }

  /** 读取某事件绑定当前的显式 order rank */
  getEventBindingOrderRank(bindingId: string): string | null {
    const raw = this.eventBindings.get(`${bindingId}${FIELD_SEP}order`);
    return isValidRank(raw) ? raw : null;
  }

  /** 读取某事件动作当前的显式 order rank（优先实时 eventActions，其次固化基线 baseRanks） */
  getEventActionOrderRank(bindingId: string, actionId: string): string | null {
    const active = this.eventActions.get(`${bindingId}:${actionId}${FIELD_SEP}order`);
    if (isValidRank(active)) return active;
    const base = this.baseRanks.get(`act:${bindingId}:${actionId}`);
    return isValidRank(base) ? base : null;
  }

  /** 读取某全局变量当前的显式 order rank */
  getStateVarOrderRank(key: string): string | null {
    const raw = this.stateVarsMap.get(`${key}${FIELD_SEP}order`);
    return isValidRank(raw) ? raw : null;
  }

  /**
   * 确定性投影：将不可变 REST 基线（`base`）与当前 `Y.Doc` 全部共享表合并，
   * 产出当前最新的完整画布状态（2D 节点树、3D 组件、图层、事件编排、全局变量）。
   * 任意客户端、任意网络到达顺序、以及 REST 保存后新加入场景下均保证 100% 确定性收敛。
   */
  projectCanvas(base: CollabCanvasBase): CollabCanvasProjection {
    // 1. 收集 nodeProps 索引（解码 COLLAB_UNDEFINED 为 undefined 删除语义）
    const propsBy2D = new Map<string, Array<[string, unknown]>>();
    const propsBy3D = new Map<string, Array<[string, unknown]>>();
    const explicitZIndex2D = new Set<string>();
    const explicitSortOrder3D = new Set<string>();

    this.nodeProps.forEach((rawValue, entryKey) => {
      const parsed = parseCollabEntryKey(entryKey);
      if (!parsed) return;
      const decoded = decodeNullable(rawValue);
      if (parsed.kind === '2D') {
        let list = propsBy2D.get(parsed.nodeId);
        if (!list) {
          list = [];
          propsBy2D.set(parsed.nodeId, list);
        }
        list.push([parsed.fieldPath, decoded]);
        if (parsed.fieldPath === 'rect.zIndex' && decoded !== undefined) {
          explicitZIndex2D.add(parsed.nodeId);
        }
      } else {
        let list = propsBy3D.get(parsed.nodeId);
        if (!list) {
          list = [];
          propsBy3D.set(parsed.nodeId, list);
        }
        list.push([parsed.fieldPath, decoded]);
        if (parsed.fieldPath === 'sortOrder' && decoded !== undefined) {
          explicitSortOrder3D.add(parsed.nodeId);
        }
      }
    });

    // 2. 投影图层
    const layerMap = new Map<string, SceneLayer>();
    const layerOrder: string[] = [];
    for (const layer of base.layers) {
      layerMap.set(layer.id, structuredCloneSafe(layer));
      layerOrder.push(layer.id);
    }
    const extraLayers: SceneLayer[] = [];
    this.layersMap.forEach((layer, layerId) => {
      if (!layerMap.has(layerId)) {
        extraLayers.push(structuredCloneSafe(layer));
      }
    });
    extraLayers
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
      .forEach((layer) => {
        layerMap.set(layer.id, layer);
        layerOrder.push(layer.id);
      });
    this.layersMeta.forEach((val, key) => {
      const split = splitLastFieldKey(key);
      if (!split) return;
      const [layerId, field] = split;
      const layer = layerMap.get(layerId);
      if (!layer) return;
      if (field === 'visible' && typeof val === 'boolean') {
        layer.visible = val;
      }
    });
    const projectedLayers = layerOrder.map((id) => layerMap.get(id)!);

    // 3. 投影 2D 节点（展平基线 + 兜底快照 + 固化 baseRanks + 活跃 nodeMeta/nodeProps + 重组树）
    interface Flat2DEntry {
      node: WidgetNode;
      parentId: string | null;
      rank: string;
      hasExplicitOrder: boolean;
    }
    const flat2D = new Map<string, Flat2DEntry>();

    const walkBase2D = (list: WidgetNode[], parentId: string | null): void => {
      list.forEach((n, idx) => {
        const clean = stripWidgetChildren(n) as WidgetNode;
        const anchored = this.baseRanks.get(`2D:${clean.id}`);
        flat2D.set(clean.id, {
          node: clean,
          parentId,
          rank: isValidRank(anchored) ? anchored : rankFromIndex(idx),
          hasExplicitOrder: isValidRank(anchored),
        });
        if (n.children?.length) {
          walkBase2D(n.children, n.id);
        }
      });
    };
    walkBase2D(base.nodes, null);

    // 合入协同新增或保存后复活的 2D 节点快照（基线已有时不覆盖）
    this.nodes2D.forEach((snap, id) => {
      if (!flat2D.has(id)) {
        const fb = this.nodeFallbackMeta.get(`2D:${id}`);
        const anchored = this.baseRanks.get(`2D:${id}`);
        const initialRank = isValidRank(anchored)
          ? anchored
          : isValidRank(fb?.order)
            ? fb.order
            : rankFromIndex(flat2D.size);
        flat2D.set(id, {
          node: structuredCloneSafe(snap) as WidgetNode,
          parentId: fb?.parentId ?? null,
          rank: initialRank,
          hasExplicitOrder: isValidRank(anchored) || isValidRank(fb?.order),
        });
      }
    });

    // 解析实时 nodeMeta（最高优先级）
    const deleted2D = new Set<string>();
    this.nodeMeta.forEach((val, key) => {
      const parsed = parseCollabEntryKey(key);
      if (!parsed || parsed.kind !== '2D') return;
      if (parsed.fieldPath === 'deleted' && val === true) {
        deleted2D.add(parsed.nodeId);
      } else if (parsed.fieldPath === 'parentId') {
        const entry = flat2D.get(parsed.nodeId);
        if (entry) {
          entry.parentId = typeof val === 'string' ? val : null;
        }
      } else if (parsed.fieldPath === 'order' && isValidRank(val)) {
        const entry = flat2D.get(parsed.nodeId);
        if (entry) {
          entry.rank = val;
          entry.hasExplicitOrder = true;
        }
      }
    });

    // 过滤已删除节点及祖先已删除/失联的孤儿节点（含环检测）
    const isAlive2D = (id: string, visited = new Set<string>()): boolean => {
      if (visited.has(id)) return false;
      if (deleted2D.has(id)) return false;
      const entry = flat2D.get(id);
      if (!entry) return false;
      if (entry.parentId === null) return true;
      visited.add(id);
      return isAlive2D(entry.parentId, visited);
    };

    const alive2D = new Map<string, Flat2DEntry>();
    for (const [id, entry] of flat2D) {
      if (!isAlive2D(id)) continue;
      const propEntries = propsBy2D.get(id);
      if (propEntries) {
        for (const [fieldPath, val] of propEntries) {
          const fieldMapRemoval = val === null && fieldPath.startsWith('dataBinding.fieldMap.');
          writePathValue(
            entry.node as unknown as Record<string, unknown>,
            fieldPath,
            fieldMapRemoval ? undefined : val,
          );
        }
      }
      alive2D.set(id, entry);
    }

    const childrenByParent = new Map<string | null, Flat2DEntry[]>();
    for (const entry of alive2D.values()) {
      const pKey = entry.parentId;
      let bucket = childrenByParent.get(pKey);
      if (!bucket) {
        bucket = [];
        childrenByParent.set(pKey, bucket);
      }
      bucket.push(entry);
    }

    const sortEntries = (entries: Flat2DEntry[]): Flat2DEntry[] =>
      entries.sort((a, b) => compareRank(a.rank, b.rank) || a.node.id.localeCompare(b.node.id));

    const buildTree = (parentId: string | null): WidgetNode[] => {
      const bucket = childrenByParent.get(parentId);
      if (!bucket || bucket.length === 0) return [];
      sortEntries(bucket);

      if (parentId === null) {
        const byLayer = new Map<string, Flat2DEntry[]>();
        for (const entry of bucket) {
          const lid = entry.node.layerId ?? '';
          let list = byLayer.get(lid);
          if (!list) {
            list = [];
            byLayer.set(lid, list);
          }
          list.push(entry);
        }
        for (const [lid, list] of byLayer.entries()) {
          // 仅在显式执行过图层重排的作用域重算全层 zIndex，避免新增/复制节点覆写同层历史自定义 zIndex
          if (this.layersMeta.get(`2D:root:${lid}${FIELD_SEP}reordered`) === true) {
            list.forEach((e, idx) => {
              if (!explicitZIndex2D.has(e.node.id)) {
                e.node.rect.zIndex = idx + 1;
              }
            });
          }
        }
      } else if (this.layersMeta.get(`2D:parent:${parentId}${FIELD_SEP}reordered`) === true) {
        bucket.forEach((e, idx) => {
          if (!explicitZIndex2D.has(e.node.id)) {
            e.node.rect.zIndex = idx + 1;
          }
        });
      }

      return bucket.map((entry) => {
        const kids = buildTree(entry.node.id);
        if (kids.length > 0) {
          entry.node.children = kids;
        }
        return entry.node;
      });
    };
    const projectedNodes = buildTree(null);

    // 4. 投影 3D 组件（基线先按 sortOrder 稳定排序，再叠加 baseRanks 与实时 nodeMeta/nodeProps）
    interface Flat3DEntry {
      comp: SceneComponentInstance;
      rank: string;
      hasExplicitOrder: boolean;
    }
    const flat3D = new Map<string, Flat3DEntry>();
    sortBase3DComponents(base.components).forEach((c, idx) => {
      const anchored = this.baseRanks.get(`3D:${c.id}`);
      flat3D.set(c.id, {
        comp: structuredCloneSafe(c),
        rank: isValidRank(anchored) ? anchored : rankFromIndex(idx),
        hasExplicitOrder: isValidRank(anchored),
      });
    });
    this.nodes3D.forEach((snap, id) => {
      if (!flat3D.has(id)) {
        const fb = this.nodeFallbackMeta.get(`3D:${id}`);
        const anchored = this.baseRanks.get(`3D:${id}`);
        const initialRank = isValidRank(anchored)
          ? anchored
          : isValidRank(fb?.order)
            ? fb.order
            : rankFromIndex(flat3D.size);
        flat3D.set(id, {
          comp: structuredCloneSafe(snap),
          rank: initialRank,
          hasExplicitOrder: isValidRank(anchored) || isValidRank(fb?.order),
        });
      }
    });

    const deleted3D = new Set<string>();
    this.nodeMeta.forEach((val, key) => {
      const parsed = parseCollabEntryKey(key);
      if (!parsed || parsed.kind !== '3D') return;
      if (parsed.fieldPath === 'deleted' && val === true) {
        deleted3D.add(parsed.nodeId);
      } else if (parsed.fieldPath === 'order' && isValidRank(val)) {
        const entry = flat3D.get(parsed.nodeId);
        if (entry) {
          entry.rank = val;
          entry.hasExplicitOrder = true;
        }
      }
    });

    const alive3D: Flat3DEntry[] = [];
    for (const [id, entry] of flat3D) {
      if (deleted3D.has(id)) continue;
      const propEntries = propsBy3D.get(id);
      if (propEntries) {
        for (const [fieldPath, val] of propEntries) {
          writePathValue(entry.comp as unknown as Record<string, unknown>, fieldPath, val);
        }
      }
      alive3D.push(entry);
    }

    alive3D.sort((a, b) => compareRank(a.rank, b.rank) || a.comp.id.localeCompare(b.comp.id));
    const comp3DByLayer = new Map<string, Flat3DEntry[]>();
    for (const entry of alive3D) {
      const lid = entry.comp.layerId ?? '';
      let list = comp3DByLayer.get(lid);
      if (!list) {
        list = [];
        comp3DByLayer.set(lid, list);
      }
      list.push(entry);
    }
    for (const [lid, list] of comp3DByLayer.entries()) {
      if (this.layersMeta.get(`3D:${lid}${FIELD_SEP}reordered`) === true) {
        list.forEach((e, idx) => {
          if (!explicitSortOrder3D.has(e.comp.id)) {
            e.comp.sortOrder = idx;
          }
        });
      }
    }
    const projectedComponents = alive3D.map((e) => e.comp);

    // 5. 投影事件编排（基线 + 只读 eventSnapshots 兜底 + 实时 eventBindings/eventActions）
    interface BindingAccum {
      id: string;
      exists: boolean;
      rank: string;
      sourceId: string;
      event: string;
      enabled: boolean;
      remark?: string;
    }
    interface ActionAccum {
      bindingId: string;
      id: string;
      exists: boolean;
      rank: string;
      type: ActionType;
      targetId?: string;
      condition?: string;
      delay?: number;
      params: Record<string, unknown>;
    }

    const bindingMap = new Map<string, BindingAccum>();
    const actionMap = new Map<string, ActionAccum>();

    const registerBaseBinding = (b: EventBinding, fallbackRank: string): void => {
      if (!bindingMap.has(b.id)) {
        bindingMap.set(b.id, {
          id: b.id,
          exists: true,
          rank: fallbackRank,
          sourceId: b.sourceId,
          event: b.event,
          enabled: b.enabled !== false,
          remark: b.remark,
        });
      }
      (b.actions ?? []).forEach((a, aIdx) => {
        const compKey = `${b.id}:${a.id}`;
        if (!actionMap.has(compKey)) {
          const anchored = this.baseRanks.get(`act:${b.id}:${a.id}`);
          actionMap.set(compKey, {
            bindingId: b.id,
            id: a.id,
            exists: true,
            rank: isValidRank(anchored) ? anchored : rankFromIndex(aIdx),
            type: a.type,
            targetId: a.targetId,
            condition: a.condition,
            delay: a.delay,
            params: isPlainObject(a.params) ? structuredCloneSafe(a.params) : {},
          });
        }
      });
    };

    base.events.forEach((b, bIdx) => {
      registerBaseBinding(b, rankFromIndex(bIdx));
    });
    // 仅当 base 缺失（如保存后撤销删除）时，从只读兜底快照补全事件与动作基线
    this.eventSnapshots.forEach((rec, bindingId) => {
      const rank = isValidRank(rec.order) ? rec.order : rankFromIndex(bindingMap.size);
      if (!bindingMap.has(bindingId)) {
        registerBaseBinding(rec.binding, rank);
      } else {
        // 即使绑定还在 base，某个被删动作在保存后缺失时也由兜底快照补齐
        (rec.binding.actions ?? []).forEach((a, aIdx) => {
          const compKey = `${bindingId}:${a.id}`;
          if (!actionMap.has(compKey)) {
            const anchored = this.baseRanks.get(`act:${bindingId}:${a.id}`);
            actionMap.set(compKey, {
              bindingId,
              id: a.id,
              exists: true,
              rank: isValidRank(anchored) ? anchored : rankFromIndex(aIdx),
              type: a.type,
              targetId: a.targetId,
              condition: a.condition,
              delay: a.delay,
              params: isPlainObject(a.params) ? structuredCloneSafe(a.params) : {},
            });
          }
        });
      }
    });

    this.eventBindings.forEach((val, key) => {
      const split = splitLastFieldKey(key);
      if (!split) return;
      const [bindingId, field] = split;
      let acc = bindingMap.get(bindingId);
      if (!acc) {
        acc = {
          id: bindingId,
          exists: true,
          rank: rankFromIndex(bindingMap.size),
          sourceId: '',
          event: '',
          enabled: true,
        };
        bindingMap.set(bindingId, acc);
      }
      switch (field) {
        case 'exists':
          acc.exists = Boolean(val);
          break;
        case 'order':
          if (isValidRank(val)) acc.rank = val;
          break;
        case 'sourceId':
          if (typeof val === 'string') acc.sourceId = val;
          break;
        case 'event':
          if (typeof val === 'string') acc.event = val;
          break;
        case 'enabled':
          if (typeof val === 'boolean') acc.enabled = val;
          break;
        case 'remark': {
          const decoded = decodeNullable(val);
          acc.remark = typeof decoded === 'string' ? decoded : undefined;
          break;
        }
      }
    });

    const collabActionParamPaths = new Map<string, Array<[string, unknown]>>();
    this.eventActions.forEach((val, key) => {
      const split = splitLastFieldKey(key);
      if (!split) return;
      const [compositeId, field] = split;
      const colonIdx = compositeId.indexOf(':');
      if (colonIdx <= 0) return;
      const bindingId = compositeId.slice(0, colonIdx);
      const actionId = compositeId.slice(colonIdx + 1);
      if (!actionId) return;

      let acc = actionMap.get(compositeId);
      if (!acc) {
        acc = {
          bindingId,
          id: actionId,
          exists: true,
          rank: rankFromIndex(actionMap.size),
          type: 'CALL_COMPONENT' as ActionType,
          params: {},
        };
        actionMap.set(compositeId, acc);
      }

      if (field.startsWith('params.')) {
        let list = collabActionParamPaths.get(compositeId);
        if (!list) {
          list = [];
          collabActionParamPaths.set(compositeId, list);
        }
        list.push([field.slice('params.'.length), val]);
        return;
      }

      switch (field) {
        case 'exists':
          acc.exists = Boolean(val);
          break;
        case 'order':
          if (isValidRank(val)) acc.rank = val;
          break;
        case 'type':
          if (typeof val === 'string') acc.type = val as ActionType;
          break;
        case 'targetId': {
          const decoded = decodeNullable(val);
          acc.targetId = typeof decoded === 'string' ? decoded : undefined;
          break;
        }
        case 'condition': {
          const decoded = decodeNullable(val);
          acc.condition = typeof decoded === 'string' ? decoded : undefined;
          break;
        }
        case 'delay': {
          const decoded = decodeNullable(val);
          acc.delay = typeof decoded === 'number' ? decoded : undefined;
          break;
        }
      }
    });

    // 先执行 COLLAB_UNDEFINED 删除，再叠加非删除项，确保「对象→原始值」与「原始值→对象」双向切换均无损
    for (const [compositeId, paramEntries] of collabActionParamPaths) {
      const acc = actionMap.get(compositeId);
      if (!acc) continue;
      for (const [subPath, val] of paramEntries) {
        if (val === COLLAB_UNDEFINED) {
          writePathValue(acc.params, subPath, undefined);
        }
      }
      for (const [subPath, val] of paramEntries) {
        if (val !== COLLAB_UNDEFINED) {
          writePathValue(acc.params, subPath, val);
        }
      }
    }

    const actionsByBinding = new Map<string, ActionAccum[]>();
    for (const acc of actionMap.values()) {
      if (!acc.exists) continue;
      let list = actionsByBinding.get(acc.bindingId);
      if (!list) {
        list = [];
        actionsByBinding.set(acc.bindingId, list);
      }
      list.push(acc);
    }

    const projectedEvents: EventBinding[] = [...bindingMap.values()]
      .filter((b) => b.exists)
      .sort((a, b) => compareRank(a.rank, b.rank) || a.id.localeCompare(b.id))
      .map((b) => {
        const acts = (actionsByBinding.get(b.id) ?? [])
          .sort((a, c) => compareRank(a.rank, c.rank) || a.id.localeCompare(c.id))
          .map((a): EventAction => {
            const out: EventAction = {
              id: a.id,
              type: a.type,
              params: a.params,
            };
            if (a.targetId !== undefined) out.targetId = a.targetId;
            if (a.condition !== undefined) out.condition = a.condition;
            if (a.delay !== undefined) out.delay = a.delay;
            return out;
          });
        const out: EventBinding = {
          id: b.id,
          sourceId: b.sourceId,
          event: b.event,
          actions: acts,
          enabled: b.enabled,
        };
        if (b.remark !== undefined) out.remark = b.remark;
        return out;
      });

    // 6. 投影场景全局变量（基线 + 只读 stateVarSnapshots 兜底 + 实时 stateVarsMap，防御原型污染）
    interface VarAccum {
      key: string;
      exists: boolean;
      rank: string;
      label?: string;
      type: PageVariable['type'];
      defaultValue?: unknown;
      value?: unknown;
      hasValue: boolean;
    }
    const varMap = new Map<string, VarAccum>();
    let varIdx = 0;

    for (const v of base.variables ?? []) {
      if (!v || typeof v.key !== 'string' || !v.key.trim() || FORBIDDEN_PATH_SEGMENTS.has(v.key)) {
        continue;
      }
      const hasStateVal = Object.prototype.hasOwnProperty.call(base.stateVars ?? {}, v.key);
      varMap.set(v.key, {
        key: v.key,
        exists: true,
        rank: rankFromIndex(varIdx++),
        label: v.label,
        type: v.type,
        defaultValue: structuredCloneSafe(v.defaultValue),
        value: hasStateVal
          ? structuredCloneSafe(base.stateVars[v.key])
          : structuredCloneSafe(v.defaultValue),
        hasValue: hasStateVal,
      });
    }
    for (const [k, v] of Object.entries(base.stateVars ?? {})) {
      if (FORBIDDEN_PATH_SEGMENTS.has(k) || varMap.has(k)) continue;
      const inferredType: PageVariable['type'] =
        typeof v === 'number'
          ? 'number'
          : typeof v === 'boolean'
            ? 'boolean'
            : typeof v === 'object' && v !== null
              ? 'object'
              : 'string';
      varMap.set(k, {
        key: k,
        exists: true,
        rank: rankFromIndex(varIdx++),
        type: inferredType,
        defaultValue: structuredCloneSafe(v),
        value: structuredCloneSafe(v),
        hasValue: true,
      });
    }

    // 仅当 base 缺失（如保存后撤销删除/重命名）时，从只读兜底表补齐基线变量
    this.stateVarSnapshots.forEach((rec, varKey) => {
      if (FORBIDDEN_PATH_SEGMENTS.has(varKey) || varMap.has(varKey)) return;
      const decodedVal = decodeNullable(rec.value);
      varMap.set(varKey, {
        key: varKey,
        exists: true,
        rank: isValidRank(rec.order) ? rec.order : rankFromIndex(varIdx++),
        label: rec.variable.label,
        type: rec.variable.type,
        defaultValue: structuredCloneSafe(rec.variable.defaultValue),
        value:
          decodedVal !== undefined ? decodedVal : structuredCloneSafe(rec.variable.defaultValue),
        hasValue: decodedVal !== undefined,
      });
    });

    this.stateVarsMap.forEach((val, entryKey) => {
      const split = splitLastFieldKey(entryKey);
      if (!split) return;
      const [varKey, field] = split;
      if (FORBIDDEN_PATH_SEGMENTS.has(varKey)) return;
      let acc = varMap.get(varKey);
      if (!acc) {
        acc = {
          key: varKey,
          exists: true,
          rank: rankFromIndex(varIdx++),
          type: 'string',
          hasValue: false,
        };
        varMap.set(varKey, acc);
      }
      switch (field) {
        case 'exists':
          acc.exists = Boolean(val);
          break;
        case 'order':
          if (isValidRank(val)) acc.rank = val;
          break;
        case 'label': {
          const decoded = decodeNullable(val);
          acc.label = typeof decoded === 'string' && decoded ? decoded : undefined;
          break;
        }
        case 'type':
          if (val === 'string' || val === 'number' || val === 'boolean' || val === 'object') {
            acc.type = val;
          }
          break;
        case 'defaultValue':
          acc.defaultValue = decodeNullable(val);
          break;
        case 'value':
          acc.value = decodeNullable(val);
          acc.hasValue = true;
          break;
      }
    });

    const aliveVars = [...varMap.values()]
      .filter((v) => v.exists)
      .sort((a, b) => compareRank(a.rank, b.rank) || a.key.localeCompare(b.key));

    const projectedVariables: PageVariable[] = aliveVars.map((v) => {
      const out: PageVariable = {
        key: v.key,
        type: v.type,
        defaultValue: structuredCloneSafe(v.defaultValue),
      };
      if (v.label) out.label = v.label;
      return out;
    });
    const projectedStateVars: Record<string, unknown> = {};
    for (const v of aliveVars) {
      if (FORBIDDEN_PATH_SEGMENTS.has(v.key)) continue;
      if (v.hasValue) {
        projectedStateVars[v.key] = structuredCloneSafe(v.value);
      } else if (v.defaultValue !== undefined) {
        projectedStateVars[v.key] = structuredCloneSafe(v.defaultValue);
      }
    }

    return {
      nodes: projectedNodes,
      components: projectedComponents,
      layers: projectedLayers,
      events: projectedEvents,
      variables: projectedVariables,
      stateVars: projectedStateVars,
    };
  }

  /** 将当前 Y.Doc 中的全部协同状态重新回写到 store */
  reapplyAllToStore(source: CollabApplySource = 'sync'): void {
    if (this.destroyed) return;
    if (this.callbacks.onApplyCanvasStructure) {
      if (this.hasAnyData()) {
        this.callbacks.onApplyCanvasStructure(source);
      }
      return;
    }
    const allPatches = this.collectAllNodePatches();
    if (allPatches.length > 0) {
      this.callbacks.onApplyNodeEntries(allPatches, source);
    }
  }

  /** 仅撤销本客户端产生的修改（属性/增删/排序/事件/变量，绝不误撤远端协作者变更） */
  undo(): boolean {
    if (this.destroyed || !this.canEdit || !this.canUndo()) return false;
    this.lastMergeKey = null;
    this.isUndoingOrRedoing = true;
    try {
      this.undoManager.undo();
    } finally {
      this.isUndoingOrRedoing = false;
    }
    this.emitStatus();
    return true;
  }

  /** 重做本客户端已撤销的修改 */
  redo(): boolean {
    if (this.destroyed || !this.canEdit || !this.canRedo()) return false;
    this.lastMergeKey = null;
    this.isUndoingOrRedoing = true;
    try {
      this.undoManager.redo();
    } finally {
      this.isUndoingOrRedoing = false;
    }
    this.emitStatus();
    return true;
  }

  canUndo(): boolean {
    return !this.destroyed && this.canEdit && this.undoManager.canUndo();
  }

  canRedo(): boolean {
    return !this.destroyed && this.canEdit && this.undoManager.canRedo();
  }

  /** 清空本地 redo 栈（混合历史栈在另一侧开启新分支时调用，防止重做已废弃操作） */
  clearRedo(): void {
    if (this.destroyed || this.undoManager.redoStack.length === 0) return;
    this.undoManager.redoStack.length = 0;
    this.emitStatus();
  }

  /** 立即截断当前 UndoManager 合并窗口（便于离散操作或测试验证独立撤销步） */
  stopCapturing(): void {
    if (!this.destroyed) {
      this.lastMergeKey = null;
      this.undoManager.stopCapturing();
    }
  }

  /** 更新当前选中节点感知 */
  setSelectedNode(nodeId: string | null): void {
    if (this.destroyed) return;
    if (this.selectedNodeId === nodeId) return;
    this.selectedNodeId = nodeId;
    if (this.synced && this.transport.connected) {
      this.transport.sendCollabAwareness(this.sceneId, nodeId);
    }
  }

  /** 读取当前 Y.Doc 中指定节点的全部有效属性（已删除的哨兵键不返回，主要用于调试与测试断言） */
  getNodeSnapshot(kind: CollabNodeKind, nodeId: string): Record<string, unknown> {
    const prefix = `${kind}:${nodeId}${FIELD_SEP}`;
    const out: Record<string, unknown> = {};
    this.nodeProps.forEach((value, entryKey) => {
      if (entryKey.startsWith(prefix) && value !== COLLAB_UNDEFINED) {
        out[entryKey.slice(prefix.length)] = structuredCloneSafe(value);
      }
    });
    return out;
  }

  /** 获取当前协同会话快照 */
  getSnapshot(): CollabSessionSnapshot {
    return {
      status: this.status,
      canEdit: this.canEdit,
      members: this.members,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
      version: this.version,
      error: this.error,
    };
  }

  /** 释放协同会话（幂等） */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.outboundBatch = null;
    this.outboundBatchDepth = 0;
    this.atomicDepth = 0;
    this.atomicSeedOps.length = 0;
    this.atomicLocalOps.length = 0;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.transport.leaveCollab(this.sceneId);
    this.disposeDoc();
    this.status = 'idle';
    this.members = [];
    this.synced = false;
  }

  private handleSync(payload: CollabSyncPayload): void {
    this.canEdit = payload.canEdit;
    this.members = payload.members;
    this.version = payload.version;
    this.error = null;
    this.synced = true;
    this.status = 'connected';

    const remoteBytes = base64ToUint8(payload.state);
    let resetUnauthorizedLocal = false;

    // 若账号被判定为只读且同步前本地曾有未授权写入或运行时被回收权限，重建干净 Y.Doc 彻底清除未授权残留
    if (!this.canEdit && (this.hasPendingLocalUpdates || this.needsReadOnlyRecovery)) {
      this.hasPendingLocalUpdates = false;
      this.needsReadOnlyRecovery = false;
      resetUnauthorizedLocal = true;
      this.disposeDoc();
      this.initDoc();
    }

    const remoteStateVector =
      remoteBytes.byteLength > 0 ? Y.encodeStateVectorFromUpdate(remoteBytes) : undefined;

    if (remoteBytes.byteLength > 0) {
      Y.applyUpdate(this.doc, remoteBytes, SYNC_ORIGIN);
    }

    // 把当前文档里已存在的协同状态整体同步到编辑器 store（source='sync' 不误触发 dirty）
    if (this.callbacks.onApplyCanvasStructure) {
      if (this.hasAnyData() || resetUnauthorizedLocal || !this.canEdit) {
        this.callbacks.onApplyCanvasStructure('sync');
      }
    } else {
      const allPatches = this.collectAllNodePatches();
      if (allPatches.length > 0) {
        this.callbacks.onApplyNodeEntries(allPatches, 'sync');
      }
    }

    if (!this.canEdit) {
      this.callbacks.onReadOnlyReset?.();
    }

    // 若离线期间本端有未上行的本地更新，且具备编辑权限，则计算精准增量回推给服务端
    if (this.canEdit && this.hasPendingLocalUpdates) {
      const diff = remoteStateVector
        ? Y.encodeStateAsUpdate(this.doc, remoteStateVector)
        : Y.encodeStateAsUpdate(this.doc);
      // Yjs 空 update 长度为 2 字节（[0, 0]）
      if (diff.byteLength > 2) {
        this.transport.sendCollabUpdate(this.sceneId, uint8ToBase64(diff));
      }
      this.hasPendingLocalUpdates = false;
    }

    if (this.selectedNodeId) {
      this.transport.sendCollabAwareness(this.sceneId, this.selectedNodeId);
    }
    this.emitStatus();
  }

  private handleRemoteUpdate(payload: CollabUpdateServerPayload): void {
    const bytes = base64ToUint8(payload.update);
    if (bytes.byteLength === 0) return;
    Y.applyUpdate(this.doc, bytes, REMOTE_ORIGIN);
  }

  private dispatchOutboundUpdate(update: Uint8Array): void {
    if (this.destroyed || !this.canEdit) return;
    if (this.synced && this.transport.connected) {
      this.transport.sendCollabUpdate(this.sceneId, uint8ToBase64(update));
    } else {
      this.hasPendingLocalUpdates = true;
    }
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (this.destroyed) return;
    const isOutbound =
      origin === LOCAL_ORIGIN || origin === SEED_ORIGIN || origin === this.undoManager;
    if (!isOutbound) return;
    if (!this.canEdit) return;

    if (this.outboundBatch) {
      this.outboundBatch.push(update);
      return;
    }
    this.dispatchOutboundUpdate(update);
  };

  private handleStackItemAdded = (event: { type: 'undo' | 'redo' }): void => {
    if (event.type === 'undo' && !this.isUndoingOrRedoing) {
      this.callbacks.onLocalStackItemAdded?.();
    }
    this.emitStatus();
  };

  /**
   * 在整个 Yjs 事务原子完成后统一派发变更：
   * - 若本次事务涉及任意结构 Map 且提供了 `onApplyCanvasStructure`，一次性触发确定性全画布投影；
   * - 若仅修改了 `nodeProps`，走轻量增量 `onApplyNodeEntries` 原地更新。
   */
  private handleAfterTransaction = (transaction: Y.Transaction): void => {
    if (this.destroyed) return;
    const isRemote = transaction.origin === REMOTE_ORIGIN;
    const isUndo = transaction.origin === this.undoManager;
    if (!isRemote && !isUndo) return;

    const source: CollabApplySource = isUndo ? 'undo' : 'remote';
    const changed = transaction.changed as Map<unknown, Set<string | null>>;
    const structureChanged = this.structureMaps.some((m) => changed.has(m));

    if (structureChanged && this.callbacks.onApplyCanvasStructure) {
      this.callbacks.onApplyCanvasStructure(source);
      return;
    }

    const propChangedKeys = changed.get(this.nodeProps);
    if (!propChangedKeys || propChangedKeys.size === 0) return;

    const grouped = new Map<string, CollabNodePropertyPatch>();
    for (const rawKey of propChangedKeys) {
      if (typeof rawKey !== 'string') continue;
      const parsed = parseCollabEntryKey(rawKey);
      if (!parsed) continue;
      const groupKey = `${parsed.kind}:${parsed.nodeId}`;
      let patch = grouped.get(groupKey);
      if (!patch) {
        patch = { kind: parsed.kind, nodeId: parsed.nodeId, entries: {} };
        grouped.set(groupKey, patch);
      }
      if (this.nodeProps.has(rawKey)) {
        patch.entries[parsed.fieldPath] = decodeNullable(this.nodeProps.get(rawKey));
      } else {
        patch.entries[parsed.fieldPath] = undefined;
      }
    }

    const patches = [...grouped.values()];
    if (patches.length > 0) {
      this.callbacks.onApplyNodeEntries(patches, source);
    }
  };

  private collectAllNodePatches(): CollabNodePropertyPatch[] {
    const grouped = new Map<string, CollabNodePropertyPatch>();
    this.nodeProps.forEach((value, entryKey) => {
      const parsed = parseCollabEntryKey(entryKey);
      if (!parsed) return;
      const groupKey = `${parsed.kind}:${parsed.nodeId}`;
      let patch = grouped.get(groupKey);
      if (!patch) {
        patch = { kind: parsed.kind, nodeId: parsed.nodeId, entries: {} };
        grouped.set(groupKey, patch);
      }
      patch.entries[parsed.fieldPath] = decodeNullable(value);
    });
    return [...grouped.values()];
  }

  private emitStatus = (): void => {
    this.callbacks.onStatusChange?.(this.getSnapshot());
  };
}
