import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as Y from 'yjs';
import {
  Permissions,
  RoleCode,
  type CollabErrorCode,
  type CollabMember,
  type CollabResetPayload,
  type CollabSyncPayload,
} from '@dt/shared-types';
import { SceneCollabDocEntity, SceneEntity } from '../scene/entities';
import { AuthzService } from '../user/authz.service';

/** 协作者头像稳定配色板 */
const COLLAB_PALETTE = [
  '#00eaff',
  '#ffcc00',
  '#ff6b6b',
  '#51cf66',
  '#cc5de8',
  '#ff922b',
  '#339af0',
  '#20c997',
];

/** 单次增量更新上限（512 KB），覆盖完整画布批量复制/删除同时防止恶意大包撑爆内存与广播通道 */
const MAX_UPDATE_BYTES = 512 * 1024;
/** 防抖落盘延迟（毫秒） */
const DEFAULT_PERSIST_DEBOUNCE_MS = 500;

export interface CollabClientIdentity {
  clientId: string;
  userId: string;
  tenantId: string;
  username: string;
  isScreenTicket?: boolean;
}

export interface CollabResultError {
  ok: false;
  code: CollabErrorCode;
  message: string;
}

export type JoinRoomResult =
  | {
      ok: true;
      roomKey: string;
      sync: CollabSyncPayload;
    }
  | CollabResultError;

export type ApplyUpdateResult =
  | {
      ok: true;
      roomKey: string;
      senderUserId: string;
      update: string;
    }
  | CollabResultError;

export interface LeaveRoomNotice {
  sceneId: string;
  roomKey: string;
  members: CollabMember[];
}

export interface RoomResetNotice {
  roomKey: string;
  payload: CollabResetPayload;
}

interface CollabRoomState {
  sceneId: string;
  tenantId: string;
  roomKey: string;
  doc: Y.Doc;
  version: number;
  members: Map<string, CollabMember>;
  dirty: boolean;
  lastUpdatedBy: string | null;
  persistTimer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
}

/** 优先使用用户的确定性色；房间内冲突时选择未使用的颜色。 */
function pickMemberColor(userId: string, members: Iterable<CollabMember>): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  const used = new Set(Array.from(members, (member) => member.color));
  const start = hash % COLLAB_PALETTE.length;
  for (let i = 0; i < COLLAB_PALETTE.length; i += 1) {
    const color = COLLAB_PALETTE[(start + i) % COLLAB_PALETTE.length];
    if (!used.has(color)) return color;
  }
  return COLLAB_PALETTE[start];
}

/** 基础 UUID v4/通用格式校验，避免非法 sceneId 直接打到 Postgres uuid 列报错 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 场景 Yjs 多人协同服务（阶段 6.4：支持完整画布结构与属性实时协同）。
 *
 * 职责：
 * 1. 按 `t:{tenantId}:collab:{sceneId}` 隔离维护内存 Y.Doc 与在线成员；
 * 2. 基于 SceneEntity 租户归属 + AuthzService（scene:view / scene:edit）做读写权限控制；
 * 3. 防抖持久化 Y.encodeStateAsUpdate 到 biz_scene_collab_doc，房间清空/进程退出时强制刷盘；
 * 4. 服务端重启后首次加入房间时从数据库重建 Y.Doc，支持断线与重启恢复。
 */
@Injectable()
export class CollabService implements OnModuleDestroy {
  private readonly logger = new Logger(CollabService.name);
  private readonly rooms = new Map<string, CollabRoomState>();
  /** 并发首次加载同一房间时复用 Promise，避免重复建两个 Y.Doc */
  private readonly loadingRooms = new Map<string, Promise<CollabRoomState>>();
  /** 记录每个 socket 已加入的 roomKey 集合，便于 disconnect 清理 */
  private readonly clientRooms = new Map<string, Set<string>>();
  private readonly persistDebounceMs: number;
  private onRoomResetCallback: ((notice: RoomResetNotice) => void) | null = null;

  constructor(
    @InjectRepository(SceneEntity)
    private readonly sceneRepo: Repository<SceneEntity>,
    @InjectRepository(SceneCollabDocEntity)
    private readonly collabDocRepo: Repository<SceneCollabDocEntity>,
    private readonly authzService: AuthzService,
  ) {
    this.persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS;
  }

  /** 注册房间重置广播回调（由 RealtimeGateway 在初始化时注入，避免循环依赖） */
  setOnRoomReset(callback: ((notice: RoomResetNotice) => void) | null): void {
    this.onRoomResetCallback = callback;
  }

  /** 构建带租户隔离的协同房间名 */
  collabRoomKey(tenantId: string, sceneId: string): string {
    return `t:${tenantId}:collab:${sceneId}`;
  }

  /**
   * 客户端加入场景协同房间：
   * - 拒绝大屏公开票据；
   * - 校验场景存在且属于当前租户；
   * - 校验 RBAC 权限（至少 scene:view；具备 scene:edit 方可写入）；
   * - 若内存尚未加载则从数据库恢复持久化 Yjs 状态。
   */
  async joinRoom(
    identity: CollabClientIdentity,
    sceneId: string,
    isStillConnected?: () => boolean,
  ): Promise<JoinRoomResult> {
    if (identity.isScreenTicket) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        message: '公开大屏只读票据不支持加入多人协同编辑',
      };
    }
    if (!identity.userId || !identity.tenantId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: '缺少有效的用户身份信息',
      };
    }
    if (!sceneId || !UUID_RE.test(sceneId)) {
      return {
        ok: false,
        code: 'SCENE_NOT_FOUND',
        message: '场景不存在或标识无效',
      };
    }

    const scene = await this.sceneRepo.findOne({
      where: { id: sceneId, tenantId: identity.tenantId, deletedAt: IsNull() },
      select: ['id', 'tenantId'],
    });
    if (!scene) {
      return {
        ok: false,
        code: 'SCENE_NOT_FOUND',
        message: '场景不存在或无权访问',
      };
    }

    const { canView, canEdit } = await this.resolvePermissions(identity.userId);
    if (!canView) {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message: '缺少查看场景权限，无法加入协同会话',
      };
    }

    const room = await this.ensureRoomLoaded(identity.tenantId, sceneId);

    // 防止异步 await 期间客户端已断开连接导致幽灵成员永久残留与内存泄漏
    if (isStillConnected && !isStillConnected()) {
      if (
        room.members.size === 0 &&
        !room.dirty &&
        !room.flushing &&
        this.rooms.get(room.roomKey) === room
      ) {
        room.doc.destroy();
        this.rooms.delete(room.roomKey);
      }
      return {
        ok: false,
        code: 'NOT_JOINED',
        message: '连接已断开，取消加入协同房间',
      };
    }

    const existing = room.members.get(identity.clientId);
    const member: CollabMember = {
      clientId: identity.clientId,
      userId: identity.userId,
      username: identity.username || '未命名用户',
      color: existing?.color ?? pickMemberColor(identity.userId, room.members.values()),
      canEdit,
      selectedNodeId: existing?.selectedNodeId ?? null,
    };
    room.members.set(identity.clientId, member);

    let joined = this.clientRooms.get(identity.clientId);
    if (!joined) {
      joined = new Set();
      this.clientRooms.set(identity.clientId, joined);
    }
    joined.add(room.roomKey);

    const state = Buffer.from(Y.encodeStateAsUpdate(room.doc)).toString('base64');
    return {
      ok: true,
      roomKey: room.roomKey,
      sync: {
        sceneId,
        state,
        canEdit,
        members: [...room.members.values()],
        version: room.version,
      },
    };
  }

  /**
   * 应用客户端提交的 Yjs 增量更新：
   * - 校验成员已加入且实时复核编辑权限（支持长连接期间权限吊销即时生效）；
   * - 校验载荷格式与大小；
   * - 应用到内存 Y.Doc 并触发防抖落盘。
   */
  async applyClientUpdate(
    identity: CollabClientIdentity,
    sceneId: string,
    updateBase64: string,
  ): Promise<ApplyUpdateResult> {
    if (identity.isScreenTicket) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        message: '公开大屏只读票据禁止提交协同变更',
      };
    }
    const roomKey = this.collabRoomKey(identity.tenantId, sceneId);
    const room = this.rooms.get(roomKey);
    if (!room) {
      return {
        ok: false,
        code: 'NOT_JOINED',
        message: '尚未加入该场景协同房间',
      };
    }
    const member = room.members.get(identity.clientId);
    if (!member) {
      return {
        ok: false,
        code: 'NOT_JOINED',
        message: '当前连接未加入该场景协同房间',
      };
    }
    if (!member.canEdit) {
      return {
        ok: false,
        code: 'READ_ONLY',
        message: '当前账号仅有只读权限，无法修改协同场景',
      };
    }
    // 实时复核权限（AuthzService 内置 Redis 缓存），防止长连接期间被吊销 scene:edit 后继续写入
    const latestPerms = await this.resolvePermissions(identity.userId);
    if (!latestPerms.canEdit) {
      member.canEdit = false;
      return {
        ok: false,
        code: 'READ_ONLY',
        message: '编辑权限已被回收，当前连接已切换为只读',
      };
    }
    // 复核期间若房间已失效或成员已退出，直接拒绝
    if (this.rooms.get(roomKey) !== room || !room.members.has(identity.clientId)) {
      return {
        ok: false,
        code: 'NOT_JOINED',
        message: '当前连接已离开该场景协同房间',
      };
    }
    if (typeof updateBase64 !== 'string' || updateBase64.length === 0) {
      return {
        ok: false,
        code: 'INVALID_UPDATE',
        message: '协同更新数据不能为空',
      };
    }
    // Base64 膨胀约 4/3，先做字符串长度快速拦截
    if (updateBase64.length > Math.ceil((MAX_UPDATE_BYTES * 4) / 3) + 16) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: `协同更新体积超过限制（最大 ${MAX_UPDATE_BYTES / 1024}KB）`,
      };
    }

    let bytes: Uint8Array;
    try {
      const buf = Buffer.from(updateBase64, 'base64');
      if (buf.byteLength === 0 || buf.byteLength > MAX_UPDATE_BYTES) {
        return {
          ok: false,
          code: buf.byteLength === 0 ? 'INVALID_UPDATE' : 'PAYLOAD_TOO_LARGE',
          message: buf.byteLength === 0 ? '协同更新解码结果为空' : '协同更新体积超过限制',
        };
      }
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      Y.applyUpdate(room.doc, bytes, identity.clientId);
    } catch (err) {
      this.logger.warn(
        `非法 Yjs 更新（scene=${sceneId} client=${identity.clientId}）：${String(err)}`,
      );
      return {
        ok: false,
        code: 'INVALID_UPDATE',
        message: '协同更新数据包格式无效',
      };
    }

    room.dirty = true;
    room.lastUpdatedBy = identity.userId;
    this.schedulePersist(room);

    return {
      ok: true,
      roomKey,
      senderUserId: identity.userId,
      update: updateBase64,
    };
  }

  /** 更新成员当前选中节点感知，返回更新后的成员列表（未加入时返回 null） */
  updateAwareness(
    identity: CollabClientIdentity,
    sceneId: string,
    selectedNodeId: string | null,
  ): { roomKey: string; members: CollabMember[] } | null {
    const roomKey = this.collabRoomKey(identity.tenantId, sceneId);
    const room = this.rooms.get(roomKey);
    const member = room?.members.get(identity.clientId);
    if (!room || !member) return null;
    // 严格校验输入类型与长度，防止恶意大对象或超长字符串放大房间广播流量
    const normalized =
      typeof selectedNodeId === 'string' && selectedNodeId.trim().length > 0
        ? selectedNodeId.trim().slice(0, 128)
        : null;
    member.selectedNodeId = normalized;
    return {
      roomKey,
      members: [...room.members.values()],
    };
  }

  /**
   * 重置指定场景的协同文档（用于场景版本回滚后清除旧协同增量）：
   * - 清空持久化记录与内存 Y.Doc，并驱逐旧房间内全部在线成员，防止未刷新客户端继续上行旧 update；
   * - 触发网关广播 `collab:reset`，通知其他在线协作者立即清零脏状态并重载场景。
   */
  async resetRoom(
    tenantId: string,
    sceneId: string,
    options?: { reason?: 'rollback'; versionNo?: number },
  ): Promise<void> {
    const roomKey = this.collabRoomKey(tenantId, sceneId);
    const room = this.rooms.get(roomKey);
    if (room) {
      if (room.persistTimer) {
        clearTimeout(room.persistTimer);
        room.persistTimer = null;
      }
      if (room.flushing) {
        try {
          await room.flushing;
        } catch {
          /* 旧刷盘异常忽略，下面即将清理数据库与内存 */
        }
      }
      for (const clientId of room.members.keys()) {
        const joined = this.clientRooms.get(clientId);
        if (joined) {
          joined.delete(roomKey);
          if (joined.size === 0) this.clientRooms.delete(clientId);
        }
      }
      room.members.clear();
      room.dirty = false;
      room.version = 0;
      room.doc.destroy();
      this.rooms.delete(roomKey);
    }
    await this.collabDocRepo.delete({ sceneId, tenantId });
    this.onRoomResetCallback?.({
      roomKey,
      payload: {
        sceneId,
        reason: options?.reason ?? 'rollback',
        versionNo: options?.versionNo,
      },
    });
  }

  /** 客户端主动离开指定协同房间 */
  async leaveRoom(
    clientId: string,
    tenantId: string,
    sceneId: string,
  ): Promise<LeaveRoomNotice | null> {
    const roomKey = this.collabRoomKey(tenantId, sceneId);
    return this.detachClientFromRoom(clientId, roomKey);
  }

  /** 客户端断开连接时退出其全部协同房间 */
  async handleDisconnect(clientId: string): Promise<LeaveRoomNotice[]> {
    const joined = this.clientRooms.get(clientId);
    if (!joined || joined.size === 0) return [];
    const roomKeys = [...joined];
    this.clientRooms.delete(clientId);

    const notices: LeaveRoomNotice[] = [];
    for (const roomKey of roomKeys) {
      const notice = await this.detachClientFromRoom(clientId, roomKey);
      if (notice) notices.push(notice);
    }
    return notices;
  }

  /** 立即将指定房间刷盘到数据库（供房间清空、关机或测试调用） */
  async flushRoom(tenantId: string, sceneId: string): Promise<boolean> {
    const room = this.rooms.get(this.collabRoomKey(tenantId, sceneId));
    if (!room) return false;
    return this.persistRoom(room);
  }

  /** 当前活跃协同房间数（监控/测试用） */
  getActiveRoomCount(): number {
    return this.rooms.size;
  }

  async onModuleDestroy(): Promise<void> {
    await this.flushAllAndDestroy();
  }

  /** 关机或重启前刷盘全部脏文档并释放所有内存 Y.Doc */
  async flushAllAndDestroy(): Promise<void> {
    const allRooms = [...this.rooms.values()];
    for (const room of allRooms) {
      if (room.persistTimer) {
        clearTimeout(room.persistTimer);
        room.persistTimer = null;
      }
      try {
        await this.persistRoom(room);
      } catch (err) {
        this.logger.error(`关机刷盘失败（scene=${room.sceneId}）：${String(err)}`);
      }
      room.doc.destroy();
    }
    this.rooms.clear();
    this.loadingRooms.clear();
    this.clientRooms.clear();
  }

  private async detachClientFromRoom(
    clientId: string,
    roomKey: string,
  ): Promise<LeaveRoomNotice | null> {
    const room = this.rooms.get(roomKey);
    const joined = this.clientRooms.get(clientId);
    if (joined) {
      joined.delete(roomKey);
      if (joined.size === 0) this.clientRooms.delete(clientId);
    }
    if (!room) return null;
    if (!room.members.delete(clientId)) return null;

    const members = [...room.members.values()];
    const notice: LeaveRoomNotice = {
      sceneId: room.sceneId,
      roomKey: room.roomKey,
      members,
    };

    // 房间最后一人离开：立即刷盘并释放内存文档，防止长生命周期泄漏
    if (room.members.size === 0) {
      if (room.persistTimer) {
        clearTimeout(room.persistTimer);
        room.persistTimer = null;
      }
      try {
        await this.persistRoom(room);
      } catch (err) {
        this.logger.error(`房间清空刷盘失败（scene=${room.sceneId}）：${String(err)}`);
      }
      // 刷盘期间若无新成员重新加入，且确认无待落盘脏数据与在途刷盘，才安全销毁内存 Y.Doc
      if (
        room.members.size === 0 &&
        !room.dirty &&
        !room.flushing &&
        this.rooms.get(roomKey) === room
      ) {
        room.doc.destroy();
        this.rooms.delete(roomKey);
      }
    }

    return notice;
  }

  private async ensureRoomLoaded(tenantId: string, sceneId: string): Promise<CollabRoomState> {
    const roomKey = this.collabRoomKey(tenantId, sceneId);
    const existing = this.rooms.get(roomKey);
    if (existing) return existing;

    const inflight = this.loadingRooms.get(roomKey);
    if (inflight) return inflight;

    const loadPromise = this.loadRoomFromDb(tenantId, sceneId, roomKey).finally(() => {
      this.loadingRooms.delete(roomKey);
    });
    this.loadingRooms.set(roomKey, loadPromise);
    return loadPromise;
  }

  private async loadRoomFromDb(
    tenantId: string,
    sceneId: string,
    roomKey: string,
  ): Promise<CollabRoomState> {
    const doc = new Y.Doc();
    let version = 0;

    const persisted = await this.collabDocRepo.findOne({
      where: { sceneId, tenantId },
    });
    if (persisted?.docState && persisted.docState.byteLength > 0) {
      try {
        const bytes = new Uint8Array(
          persisted.docState.buffer,
          persisted.docState.byteOffset,
          persisted.docState.byteLength,
        );
        Y.applyUpdate(doc, bytes, 'db:restore');
        version = persisted.version;
      } catch (err) {
        this.logger.error(
          `恢复持久化 Yjs 文档失败（scene=${sceneId}），已重置为空文档：${String(err)}`,
        );
      }
    }

    const room: CollabRoomState = {
      sceneId,
      tenantId,
      roomKey,
      doc,
      version,
      members: new Map(),
      dirty: false,
      lastUpdatedBy: persisted?.updatedBy ?? null,
      persistTimer: null,
      flushing: null,
    };
    this.rooms.set(roomKey, room);
    return room;
  }

  private schedulePersist(room: CollabRoomState): void {
    if (room.persistTimer) {
      clearTimeout(room.persistTimer);
    }
    room.persistTimer = setTimeout(() => {
      room.persistTimer = null;
      void this.persistRoom(room).catch((err) => {
        this.logger.error(`协同文档防抖落盘失败（scene=${room.sceneId}）：${String(err)}`);
      });
    }, this.persistDebounceMs);
  }

  private async persistRoom(room: CollabRoomState): Promise<boolean> {
    if (room.flushing) {
      await room.flushing;
    }
    if (!room.dirty) return false;

    const run = (async () => {
      // 循环刷盘直到无新脏更新，避免刷盘期间并发写入遗漏
      while (room.dirty) {
        room.dirty = false;
        const encoded = Buffer.from(Y.encodeStateAsUpdate(room.doc));
        const nextVersion = room.version + 1;
        await this.collabDocRepo.save({
          sceneId: room.sceneId,
          tenantId: room.tenantId,
          docState: encoded,
          version: nextVersion,
          updatedBy: room.lastUpdatedBy,
        });
        room.version = nextVersion;
      }
    })();

    room.flushing = run;
    try {
      await run;
      return true;
    } catch (err) {
      // 落盘失败恢复 dirty 标记，并重新调度防抖重试（房间仍存活时）
      room.dirty = true;
      if (this.rooms.get(room.roomKey) === room && room.members.size > 0) {
        this.schedulePersist(room);
      }
      throw err;
    } finally {
      room.flushing = null;
    }
  }

  private async resolvePermissions(
    userId: string,
  ): Promise<{ canView: boolean; canEdit: boolean }> {
    const roles = await this.authzService.getRoleCodes(userId);
    if (roles.includes(RoleCode.SUPER_ADMIN)) {
      return { canView: true, canEdit: true };
    }
    const perms = await this.authzService.getPermissionCodes(userId);
    return {
      canView: perms.includes(Permissions.SCENE_VIEW),
      canEdit: perms.includes(Permissions.SCENE_EDIT),
    };
  }
}
