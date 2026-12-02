/**
 * 场景节点属性 Yjs 多人协同会话（阶段 5 首版）。
 *
 * 设计边界：
 * - 聚焦「单个场景内 2D/3D 节点属性」实时协同（name、visible、locked、rect、props、
 *   style、componentConfig、position 等可序列化属性），不接管整张画布结构性增删与事件编排。
 * - 使用单层根 `Y.Map<unknown>('nodeProps')` + 复合键 `${kind}:${nodeId}::${fieldPath}`：
 *   彻底避免两个客户端在离线状态下同时首次编辑同一节点时因并发创建子 `Y.Map` 触发
 *   LWW 覆盖丢字段的 CRDT 经典陷阱，确保任意离线/并发场景下不同属性 100% 无损合并。
 * - `applyLocalPatch` 基于 `prevNodeSnapshot` 执行字段级 diff（仅写入真正发生变化的键，
 *   并支持子树键删除同步），避免整包表单提交触发无关字段 LWW 覆盖或撤销误伤。
 * - 使用 `Y.mergeUpdates` 将单次本地编辑的 `SEED_ORIGIN` 基线与 `LOCAL_ORIGIN` 修改合并为
 *   单包发送，避免远端出现“先闪旧值再变新值”的两次渲染抖动。
 * - 使用 `Y.UndoManager` 追踪专属 `LOCAL_ORIGIN`，保证本地 Ctrl+Z 仅撤销本客户端产生的
 *   属性变更，绝不误撤远端协作者的修改，同时将撤销结果同步广播给远端。
 */
import * as Y from 'yjs';
import type {
  CollabErrorPayload,
  CollabMember,
  CollabMembersPayload,
  CollabSyncPayload,
  CollabUpdateServerPayload,
} from '@dt/shared-types';
import { realtime } from '@/services/realtime';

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
   * 若 `prevNodeSnapshot` 中该子树下的某个叶子键在新对象中已不存在，将同步为 Yjs 删除。
   */
  replaceSubtrees?: string[];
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
}

export interface SceneCollabCallbacks {
  /** 远端同步/增量或本地撤销重做产生节点属性变更时回调，写入 Pinia store */
  onApplyNodeEntries: (patches: CollabNodePropertyPatch[], source: CollabApplySource) => void;
  /** 协同连接状态、权限、在线成员、撤销栈状态变化时回调 */
  onStatusChange?: (snapshot: CollabSessionSnapshot) => void;
}

const LOCAL_ORIGIN = 'collab:local';
const REMOTE_ORIGIN = 'collab:remote';
const SEED_ORIGIN = 'collab:seed';
const FIELD_SEP = '::';
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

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

/** 按点路径将值写回目标对象（自动创建中间纯对象，防御原型污染） */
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
  /** 单层根 Y.Map，键格式 `${kind}:${nodeId}::${fieldPath}` */
  private nodeProps!: Y.Map<unknown>;
  private undoManager!: Y.UndoManager;
  private readonly captureTimeoutMs: number;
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
  private destroyed = false;
  /** 合并同一次 applyLocalPatch 内的 SEED + LOCAL 两条更新为单包发往远端 */
  private outboundBatch: Uint8Array[] | null = null;

  constructor(
    sceneId: string,
    callbacks: SceneCollabCallbacks,
    transport: CollabTransport = realtime,
    options?: { captureTimeoutMs?: number },
  ) {
    this.sceneId = sceneId;
    this.callbacks = callbacks;
    this.transport = transport;
    this.captureTimeoutMs = options?.captureTimeoutMs ?? 500;
    this.initDoc();
  }

  private initDoc(): void {
    this.doc = new Y.Doc();
    this.nodeProps = this.doc.getMap<unknown>('nodeProps');
    this.undoManager = new Y.UndoManager(this.nodeProps, {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout: this.captureTimeoutMs,
    });
    this.doc.on('update', this.handleDocUpdate);
    this.nodeProps.observe(this.handleNodePropsEvent);
    this.undoManager.on('stack-item-added', this.emitStatus);
    this.undoManager.on('stack-item-popped', this.emitStatus);
  }

  private disposeDoc(): void {
    this.doc.off('update', this.handleDocUpdate);
    this.nodeProps.unobserve(this.handleNodePropsEvent);
    this.undoManager.off('stack-item-added', this.emitStatus);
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
        } else if (
          payload.code === 'PERMISSION_DENIED' ||
          payload.code === 'FORBIDDEN' ||
          payload.code === 'SCENE_NOT_FOUND'
        ) {
          this.status = 'error';
          this.canEdit = false;
        }
        this.emitStatus();
      }),
    );

    await this.transport.ensure();
    if (this.destroyed) return;
    this.transport.joinCollab(this.sceneId);
  }

  /**
   * 写入本地节点属性变更（带字段级 diff 过滤、子树键删除同步与单包合并广播）：
   * - 只读成员返回 false（不写入 Y.Doc 也不上行）；
   * - 对比 `prevNodeSnapshot`（或 Y.Map 当前值）仅写入真正发生变化的键，避免整包表单提交
   *   触发无关字段 LWW 覆盖或本地撤销误伤；
   * - 首次编辑某字段前，在 `SEED_ORIGIN` 事务中记录旧值作为撤销基线；
   * - 在 `LOCAL_ORIGIN` 事务中写入新值/删除移除键，并合并为单条 Yjs update 广播给远端。
   */
  applyLocalPatch(
    kind: CollabNodeKind,
    nodeId: string,
    patch: Record<string, unknown>,
    prevNodeSnapshot?: Record<string, unknown>,
    options?: CollabPatchOptions,
  ): boolean {
    if (this.destroyed || !this.canEdit) return false;

    const flatEntries = flattenPropertyPatch(patch);
    const nextPathSet = new Set(flatEntries.map(([p]) => p));

    // 1. 仅保留值实际发生变化的字段（过滤整包表单里未修改的字段）
    const changedSets: Array<[string, unknown, unknown]> = [];
    for (const [fieldPath, nextVal] of flatEntries) {
      const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
      const prevVal = prevNodeSnapshot
        ? readPathValue(prevNodeSnapshot, fieldPath)
        : this.nodeProps.get(entryKey);
      if (prevNodeSnapshot && isDeepEqual(prevVal, nextVal)) {
        continue;
      }
      changedSets.push([fieldPath, nextVal, prevVal]);
    }

    // 2. 检测声明为整树替换的子树（如 style）中被删除的叶子键
    const deletedPaths: Array<[string, unknown]> = [];
    const replaceSubtrees = options?.replaceSubtrees ?? [];
    if (replaceSubtrees.length > 0) {
      const nodePrefix = `${kind}:${nodeId}${FIELD_SEP}`;
      for (const rootKey of replaceSubtrees) {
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
        this.nodeProps.forEach((_val, entryKey) => {
          if (entryKey.startsWith(subPrefix)) {
            candidateKeys.add(entryKey.slice(nodePrefix.length));
          }
        });
        for (const fieldPath of candidateKeys) {
          if (!nextPathSet.has(fieldPath)) {
            const prevVal = prevNodeSnapshot
              ? readPathValue(prevNodeSnapshot, fieldPath)
              : this.nodeProps.get(buildCollabEntryKey(kind, nodeId, fieldPath));
            deletedPaths.push([fieldPath, prevVal]);
          }
        }
      }
    }

    if (changedSets.length === 0 && deletedPaths.length === 0) {
      return false;
    }

    // 3. 合并 SEED_ORIGIN 与 LOCAL_ORIGIN 产生的更新为单包广播，避免远端先闪旧值再变新值
    this.outboundBatch = [];
    try {
      const seedEntries: Array<[string, unknown]> = [];
      for (const [fieldPath, , prevVal] of changedSets) {
        const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
        if (!this.nodeProps.has(entryKey) && prevVal !== undefined) {
          seedEntries.push([entryKey, structuredCloneSafe(prevVal)]);
        }
      }
      for (const [fieldPath, prevVal] of deletedPaths) {
        const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
        if (!this.nodeProps.has(entryKey) && prevVal !== undefined) {
          seedEntries.push([entryKey, structuredCloneSafe(prevVal)]);
        }
      }

      if (seedEntries.length > 0) {
        this.doc.transact(() => {
          for (const [entryKey, prevVal] of seedEntries) {
            if (!this.nodeProps.has(entryKey)) {
              this.nodeProps.set(entryKey, prevVal);
            }
          }
        }, SEED_ORIGIN);
      }

      this.doc.transact(() => {
        for (const [fieldPath, nextVal] of changedSets) {
          this.nodeProps.set(buildCollabEntryKey(kind, nodeId, fieldPath), nextVal);
        }
        for (const [fieldPath] of deletedPaths) {
          const entryKey = buildCollabEntryKey(kind, nodeId, fieldPath);
          if (this.nodeProps.has(entryKey)) {
            this.nodeProps.delete(entryKey);
          }
        }
      }, LOCAL_ORIGIN);
    } finally {
      const batch = this.outboundBatch;
      this.outboundBatch = null;
      if (batch && batch.length > 0) {
        const merged = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
        this.dispatchOutboundUpdate(merged);
      }
    }

    return true;
  }

  /** 将当前 Y.Doc 中全部协同节点属性重新回写到 store（用于结构快照撤销后叠加远端属性） */
  reapplyAllToStore(source: CollabApplySource = 'sync'): void {
    if (this.destroyed) return;
    const allPatches = this.collectAllNodePatches();
    if (allPatches.length > 0) {
      this.callbacks.onApplyNodeEntries(allPatches, source);
    }
  }

  /** 仅撤销本客户端产生的节点属性修改（不影响远端协作者变更） */
  undo(): boolean {
    if (this.destroyed || !this.canEdit || !this.canUndo()) return false;
    this.undoManager.undo();
    this.emitStatus();
    return true;
  }

  /** 重做本客户端已撤销的节点属性修改 */
  redo(): boolean {
    if (this.destroyed || !this.canEdit || !this.canRedo()) return false;
    this.undoManager.redo();
    this.emitStatus();
    return true;
  }

  canUndo(): boolean {
    return !this.destroyed && this.canEdit && this.undoManager.canUndo();
  }

  canRedo(): boolean {
    return !this.destroyed && this.canEdit && this.undoManager.canRedo();
  }

  /** 立即截断当前 UndoManager 合并窗口（便于离散操作或测试验证独立撤销步） */
  stopCapturing(): void {
    if (!this.destroyed) {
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

  /** 读取当前 Y.Doc 中指定节点的全部属性（主要用于调试与测试断言） */
  getNodeSnapshot(kind: CollabNodeKind, nodeId: string): Record<string, unknown> {
    const prefix = `${kind}:${nodeId}${FIELD_SEP}`;
    const out: Record<string, unknown> = {};
    this.nodeProps.forEach((value, entryKey) => {
      if (entryKey.startsWith(prefix)) {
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

    // 若账号被判定为只读且同步前本地曾有未授权写入，重建干净 Y.Doc 彻底清除未授权残留
    if (!this.canEdit && this.hasPendingLocalUpdates) {
      this.hasPendingLocalUpdates = false;
      this.disposeDoc();
      this.initDoc();
    }

    const remoteStateVector =
      remoteBytes.byteLength > 0 ? Y.encodeStateVectorFromUpdate(remoteBytes) : undefined;

    if (remoteBytes.byteLength > 0) {
      Y.applyUpdate(this.doc, remoteBytes, REMOTE_ORIGIN);
    }

    // 把当前文档里已存在的协同节点属性整体同步到编辑器 store（source='sync' 不误触发 dirty）
    const allPatches = this.collectAllNodePatches();
    if (allPatches.length > 0) {
      this.callbacks.onApplyNodeEntries(allPatches, 'sync');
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

  private handleNodePropsEvent = (
    event: Y.YMapEvent<unknown>,
    transaction: Y.Transaction,
  ): void => {
    if (this.destroyed) return;
    const isRemote = transaction.origin === REMOTE_ORIGIN;
    const isUndo = transaction.origin === this.undoManager;
    if (!isRemote && !isUndo) return;

    const grouped = new Map<string, CollabNodePropertyPatch>();
    event.changes.keys.forEach((change, entryKey) => {
      const parsed = parseCollabEntryKey(entryKey);
      if (!parsed) return;
      const groupKey = `${parsed.kind}:${parsed.nodeId}`;
      let patch = grouped.get(groupKey);
      if (!patch) {
        patch = { kind: parsed.kind, nodeId: parsed.nodeId, entries: {} };
        grouped.set(groupKey, patch);
      }
      if (change.action === 'delete') {
        patch.entries[parsed.fieldPath] = undefined;
      } else {
        patch.entries[parsed.fieldPath] = structuredCloneSafe(this.nodeProps.get(entryKey));
      }
    });

    const patches = [...grouped.values()];
    if (patches.length > 0) {
      this.callbacks.onApplyNodeEntries(patches, isUndo ? 'undo' : 'remote');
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
      patch.entries[parsed.fieldPath] = structuredCloneSafe(value);
    });
    return [...grouped.values()];
  }

  private emitStatus = (): void => {
    this.callbacks.onStatusChange?.(this.getSnapshot());
  };
}
