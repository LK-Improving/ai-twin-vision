/**
 * 实时推送（WebSocket）契约。
 *
 * 通道：Socket.IO，默认路径 /socket.io。
 * 握手鉴权：客户端在 auth 中携带 accessToken（JWT 双 Token 中的 Access Token）。
 * 订阅模型（房间名以 RealtimeGateway.deviceRoom / sceneRoom 为准，带租户前缀做隔离）：
 * - 房间 `t:{tenantId}:device:{deviceId}` —— 遥测与状态按设备分发；
 * - 房间 `t:{tenantId}:scene:{sceneId}` —— 场景级事件（告警联动、数据源刷新）按场景分发。
 */

/** 客户端 → 服务端事件名 */
export enum RealtimeClientEvent {
  /** 订阅：{ deviceIds?: string[], sceneId?: string } */
  SUBSCRIBE = 'subscribe',
  /** 取消订阅：{ deviceIds?: string[], sceneId?: string } */
  UNSUBSCRIBE = 'unsubscribe',
  /** 心跳 ping（可选，Socket.IO 自带 ping/pong，此事件用于业务层保活确认） */
  PING = 'ping',
  /** 加入场景协同房间：CollabJoinPayload */
  COLLAB_JOIN = 'collab:join',
  /** 离开场景协同房间：CollabLeavePayload */
  COLLAB_LEAVE = 'collab:leave',
  /** 上行 Yjs 增量更新（base64）：CollabUpdateClientPayload */
  COLLAB_UPDATE = 'collab:update',
  /** 上行在线选区感知：CollabAwarenessPayload */
  COLLAB_AWARENESS = 'collab:awareness',
}

/** 服务端 → 客户端事件名 */
export enum RealtimeServerEvent {
  /** 订阅结果确认 */
  SUBSCRIBED = 'subscribed',
  /** 遥测推送：TelemetryPushPayload */
  TELEMETRY = 'telemetry',
  /** 设备上下线推送：DeviceStatusPayload */
  DEVICE_STATUS = 'device:status',
  /** 告警触发推送：AlertTriggeredPayload（Sprint 2 规则引擎启用） */
  ALERT_TRIGGERED = 'alert:triggered',
  /** 受控设备写指令回执推送：DeviceCommandReceiptPayload（阶段 6.3） */
  DEVICE_COMMAND_RECEIPT = 'device:command-receipt',
  /** 协同房间初始/重连同步快照：CollabSyncPayload */
  COLLAB_SYNC = 'collab:sync',
  /** 下行 Yjs 增量更新广播：CollabUpdateServerPayload */
  COLLAB_UPDATE = 'collab:update',
  /** 协同房间在线成员变化：CollabMembersPayload */
  COLLAB_MEMBERS = 'collab:members',
  /** 协同错误通知（权限不足、只读拦截、场景不存在等）：CollabErrorPayload */
  COLLAB_ERROR = 'collab:error',
  /** 协同房间重置通知（如版本回滚导致房间状态清空，通知在线端放弃旧状态并重载）：CollabResetPayload */
  COLLAB_RESET = 'collab:reset',
  /** 服务端错误（如鉴权失败后主动断开前通知） */
  ERROR = 'error',
}

/** subscribe / unsubscribe 事件负载 */
export interface RealtimeSubscribePayload {
  sceneId?: string;
  deviceIds?: string[];
}

/** 遥测推送负载：一次上报可携带多个属性点 */
export interface TelemetryPushPayload {
  deviceId: string;
  deviceCode: string;
  tenantId: string;
  points: Array<{
    propertyCode: string;
    value: number;
    timestamp: string;
  }>;
}

/** 设备状态推送负载 */
export interface DeviceStatusPayload {
  deviceId: string;
  deviceCode: string;
  tenantId: string;
  /** 0-离线 1-在线 */
  status: number;
  lastOnlineAt: string | null;
  /** 可选：离线或采集失败时的错误说明（在线时为空或 null） */
  error?: string | null;
}

/** 告警触发推送负载（与 iot_alert_event 对齐，规则引擎 Sprint 2 启用） */
export interface AlertTriggeredPayload {
  eventId: string;
  tenantId: string;
  ruleId: string;
  ruleName: string;
  deviceId: string | null;
  deviceCode: string | null;
  propertyCode: string;
  triggerValue: number;
  alertLevel: number;
  message: string;
  triggeredAt: string;
  /** 0-触发(进入告警) 2-恢复(回到安全区间)。前端据此高亮/清除 */
  status: number;
  /** 三维场景表现（flash/highlight/ripple），由 notify_channel.sceneEffect 下发 */
  sceneEffect?: { type: 'FLASH' | 'HIGHLIGHT' | 'RIPPLE'; color?: string; targetId?: string };
}

/** 设备控制指令回执推送负载 */
export interface DeviceCommandReceiptPayload {
  commandId: string;
  tenantId: string;
  deviceId: string;
  deviceCode: string;
  protocol: string;
  propertyCode: string;
  targetValue: number | boolean;
  actualValue: number | boolean | null;
  status: 'PENDING' | 'ACKED' | 'FAILED' | 'TIMEOUT' | 'REJECTED';
  receiptCode: string | null;
  receiptMessage: string | null;
  operatorId: string;
  operatorName: string;
  latencyMs: number | null;
  completedAt: string | null;
}

/** 遥测聚合历史点（降采样结果） */
export interface TelemetryHistoryPoint {
  /** 聚合桶起始时间（ISO） */
  timestamp: string;
  propertyCode: string;
  aggValue: number;
  maxValue: number;
  minValue: number;
  /** 桶内原始样本数，可用于判断数据密度 */
  sampleCount: number;
}

/* ---------------- Yjs 场景节点属性多人协同（阶段 5 首版） ---------------- */

/** 协同错误码 */
export type CollabErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'SCENE_NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'READ_ONLY'
  | 'NOT_JOINED'
  | 'INVALID_UPDATE'
  | 'PAYLOAD_TOO_LARGE';

/** 协同房间在线成员 */
export interface CollabMember {
  /** Socket 连接 ID（同一用户多标签页可区分） */
  clientId: string;
  userId: string;
  username: string;
  /** 展示配色（服务端按 userId 稳定分配） */
  color: string;
  /** 是否拥有编辑权限（scene:edit） */
  canEdit: boolean;
  /** 当前选中的节点 ID（2D WidgetNode.id 或 3D SceneComponentInstance.id） */
  selectedNodeId: string | null;
}

/** collab:join 请求负载 */
export interface CollabJoinPayload {
  sceneId: string;
}

/** collab:leave 请求负载 */
export interface CollabLeavePayload {
  sceneId: string;
}

/** 客户端上行 Yjs 增量更新 */
export interface CollabUpdateClientPayload {
  sceneId: string;
  /** Base64 编码的 Yjs binary update */
  update: string;
}

/** 服务端下行 Yjs 增量更新广播 */
export interface CollabUpdateServerPayload {
  sceneId: string;
  /** Base64 编码的 Yjs binary update */
  update: string;
  /** 发送方 Socket clientId */
  senderClientId: string;
  /** 发送方用户 ID */
  senderUserId: string;
}

/** 客户端上行在线选区感知 */
export interface CollabAwarenessPayload {
  sceneId: string;
  selectedNodeId: string | null;
}

/** 服务端下发协同房间初始/重连同步快照 */
export interface CollabSyncPayload {
  sceneId: string;
  /** Base64 编码的 Y.encodeStateAsUpdate(doc) 完整状态 */
  state: string;
  /** 当前连接是否具备编辑权限 */
  canEdit: boolean;
  /** 当前房间在线成员列表 */
  members: CollabMember[];
  /** 当前持久化文档版本号（未落盘过时为 0） */
  version: number;
}

/** 服务端下发在线成员列表更新 */
export interface CollabMembersPayload {
  sceneId: string;
  members: CollabMember[];
}

/** 服务端下发协同错误 */
export interface CollabErrorPayload {
  sceneId?: string;
  code: CollabErrorCode;
  message: string;
}

/** 服务端下发协同房间重置通知（版本回滚后强制在线端放弃旧 Y.Doc 并重载场景） */
export interface CollabResetPayload {
  sceneId: string;
  reason: 'rollback';
  versionNo?: number;
}
