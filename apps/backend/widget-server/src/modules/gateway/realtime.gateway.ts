import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import type { AppConfig } from '../../config/configuration';
import {
  RealtimeClientEvent,
  RealtimeServerEvent,
  type CollabAwarenessPayload,
  type CollabErrorPayload,
  type CollabJoinPayload,
  type CollabLeavePayload,
  type CollabMembersPayload,
  type CollabUpdateClientPayload,
  type CollabUpdateServerPayload,
  type RealtimeSubscribePayload,
} from '@dt/shared-types';
import { CollabService, type CollabClientIdentity } from './collab.service';

/**
 * 实时推送网关（Sprint 1）。
 *
 * - 握手鉴权：客户端 connect 时传 { auth: { token: accessToken } }，
 *   服务端用 Access Token 密钥验签；无效则断开。15 分钟过期由客户端重连时重新携带。
 * - 订阅模型：device:{deviceId} 房间收遥测/状态；scene:{sceneId} 房间收场景级事件。
 *   房间名带 tenantId 前缀做隔离，避免跨租户投递。
 * - 广播入口：RealtimeGateway 的 broadcastXxx 方法由 IotModule / 告警模块调用。
 */
@WebSocketGateway({
  path: '/socket.io',
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
})
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly collabService: CollabService,
  ) {}

  afterInit(): void {
    this.collabService.setOnRoomReset((notice) => {
      this.server?.to(notice.roomKey).emit(RealtimeServerEvent.COLLAB_RESET, notice.payload);
      this.server?.in(notice.roomKey).socketsLeave(notice.roomKey);
    });
    this.logger.log('实时推送网关已就绪（/socket.io）');
  }

  async handleConnection(client: Socket): Promise<void> {
    const token = client.handshake.auth?.token as string | undefined;
    if (!token) {
      this.emitErrorAndDisconnect(client, '缺少访问令牌');
      return;
    }
    try {
      const secret = this.config.get<AppConfig['jwt']>('jwt')!.accessSecret;
      const payload = this.jwtService.verify<{
        sub?: string;
        tenantId: string;
        username?: string;
        scope?: string;
        sceneId?: string;
      }>(token, { secret });

      // 大屏票据（/screen/:token 用发布令牌换取）：只读、限场景，无登录用户身份
      if (payload.scope === 'screen') {
        if (!payload.sceneId) {
          this.emitErrorAndDisconnect(client, '大屏票据缺少场景标识');
          return;
        }
        client.data.screen = { sceneId: payload.sceneId, tenantId: payload.tenantId };
        client.data.user = {
          userId: `screen:${payload.sceneId}`,
          tenantId: payload.tenantId,
          username: 'screen',
        };
        return;
      }

      client.data.user = {
        userId: payload.sub,
        tenantId: payload.tenantId,
        username: payload.username,
      };
    } catch {
      this.emitErrorAndDisconnect(client, '访问令牌无效或已过期');
    }
  }

  handleDisconnect(client: Socket): void {
    this.logger.debug(`客户端断开：${client.id}`);
    void this.collabService
      .handleDisconnect(client.id)
      .then((notices) => {
        for (const notice of notices) {
          const payload: CollabMembersPayload = {
            sceneId: notice.sceneId,
            members: notice.members,
          };
          this.server?.to(notice.roomKey).emit(RealtimeServerEvent.COLLAB_MEMBERS, payload);
        }
      })
      .catch((err) => {
        this.logger.error(`断开清理协同会话失败（client=${client.id}）：${String(err)}`);
      });
  }

  @SubscribeMessage(RealtimeClientEvent.SUBSCRIBE)
  handleSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: RealtimeSubscribePayload,
  ): { event: string; data: { deviceIds: string[]; sceneId: string | null } } {
    const user = client.data.user as { tenantId: string } | undefined;
    const screen = client.data.screen as { sceneId: string } | undefined;
    const deviceIds = Array.isArray(payload?.deviceIds) ? payload.deviceIds.slice(0, 200) : [];
    deviceIds.forEach((id) => {
      client.join(this.deviceRoom(user!.tenantId, id));
      // 公开大屏票据仅允许订阅遥测/状态/告警，禁止加入受控写指令回执房间（防泄露操作人与内网点位信息）
      if (!screen) {
        client.join(this.deviceCommandRoom(user!.tenantId, id));
      }
    });
    // 大屏票据只能订阅票据绑定的场景，避免拿一枚令牌窃听同租户其他场景
    const sceneId = screen ? screen.sceneId : (payload?.sceneId ?? null);
    if (sceneId) client.join(this.sceneRoom(user!.tenantId, sceneId));
    return {
      event: RealtimeServerEvent.SUBSCRIBED,
      data: { deviceIds, sceneId },
    };
  }

  @SubscribeMessage(RealtimeClientEvent.UNSUBSCRIBE)
  handleUnsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: RealtimeSubscribePayload,
  ): void {
    const user = client.data.user as { tenantId: string } | undefined;
    const screen = client.data.screen as { sceneId: string } | undefined;
    (payload?.deviceIds ?? []).forEach((id) => {
      client.leave(this.deviceRoom(user!.tenantId, id));
      if (!screen) {
        client.leave(this.deviceCommandRoom(user!.tenantId, id));
      }
    });
    if (payload?.sceneId) client.leave(this.sceneRoom(user!.tenantId, payload.sceneId));
  }

  /* ---------------- Yjs 场景节点属性多人协同（阶段 5 首版） ---------------- */

  @SubscribeMessage(RealtimeClientEvent.COLLAB_JOIN)
  async handleCollabJoin(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CollabJoinPayload,
  ): Promise<void> {
    const identity = this.extractCollabIdentity(client);
    const sceneId = payload?.sceneId ?? '';
    const result = await this.collabService.joinRoom(identity, sceneId, () => client.connected);
    if (!result.ok) {
      if (client.connected) {
        const errPayload: CollabErrorPayload = {
          sceneId: sceneId || undefined,
          code: result.code,
          message: result.message,
        };
        client.emit(RealtimeServerEvent.COLLAB_ERROR, errPayload);
      }
      return;
    }

    // 极端竞态下若 await 返回后客户端已断开，立即清理并退出，杜绝幽灵成员
    if (!client.connected) {
      await this.collabService.leaveRoom(client.id, identity.tenantId, sceneId);
      return;
    }

    await client.join(result.roomKey);
    client.emit(RealtimeServerEvent.COLLAB_SYNC, result.sync);
    const membersPayload: CollabMembersPayload = {
      sceneId,
      members: result.sync.members,
    };
    client.to(result.roomKey).emit(RealtimeServerEvent.COLLAB_MEMBERS, membersPayload);
  }

  @SubscribeMessage(RealtimeClientEvent.COLLAB_LEAVE)
  async handleCollabLeave(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CollabLeavePayload,
  ): Promise<void> {
    const identity = this.extractCollabIdentity(client);
    const sceneId = payload?.sceneId ?? '';
    if (!sceneId || !identity.tenantId) return;

    const notice = await this.collabService.leaveRoom(client.id, identity.tenantId, sceneId);
    if (!notice) return;
    await client.leave(notice.roomKey);
    const membersPayload: CollabMembersPayload = {
      sceneId: notice.sceneId,
      members: notice.members,
    };
    this.server?.to(notice.roomKey).emit(RealtimeServerEvent.COLLAB_MEMBERS, membersPayload);
  }

  @SubscribeMessage(RealtimeClientEvent.COLLAB_UPDATE)
  async handleCollabUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CollabUpdateClientPayload,
  ): Promise<void> {
    const identity = this.extractCollabIdentity(client);
    const sceneId = payload?.sceneId ?? '';
    const result = await this.collabService.applyClientUpdate(
      identity,
      sceneId,
      payload?.update ?? '',
    );
    if (!result.ok) {
      if (client.connected) {
        const errPayload: CollabErrorPayload = {
          sceneId: sceneId || undefined,
          code: result.code,
          message: result.message,
        };
        client.emit(RealtimeServerEvent.COLLAB_ERROR, errPayload);
      }
      return;
    }

    const broadcastPayload: CollabUpdateServerPayload = {
      sceneId,
      update: result.update,
      senderClientId: client.id,
      senderUserId: result.senderUserId,
    };
    client.to(result.roomKey).emit(RealtimeServerEvent.COLLAB_UPDATE, broadcastPayload);
  }

  @SubscribeMessage(RealtimeClientEvent.COLLAB_AWARENESS)
  handleCollabAwareness(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CollabAwarenessPayload,
  ): void {
    const identity = this.extractCollabIdentity(client);
    const sceneId = payload?.sceneId ?? '';
    if (!sceneId) return;
    const updated = this.collabService.updateAwareness(
      identity,
      sceneId,
      payload?.selectedNodeId ?? null,
    );
    if (!updated) return;
    const membersPayload: CollabMembersPayload = {
      sceneId,
      members: updated.members,
    };
    this.server?.to(updated.roomKey).emit(RealtimeServerEvent.COLLAB_MEMBERS, membersPayload);
  }

  private extractCollabIdentity(client: Socket): CollabClientIdentity {
    const user = client.data.user as
      { userId?: string; tenantId?: string; username?: string } | undefined;
    const screen = client.data.screen as { sceneId?: string } | undefined;
    return {
      clientId: client.id,
      userId: user?.userId ?? '',
      tenantId: user?.tenantId ?? '',
      username: user?.username ?? '',
      isScreenTicket: Boolean(screen),
    };
  }

  /* ---------------- 大屏公开访问票据（Sprint B） ---------------- */

  /**
   * 签发大屏只读票据：用发布令牌换取一枚短时效 JWT，仅供 /screen/:token 的
   * Socket.IO 握手使用。票据用与 Access Token 相同的密钥签名，因此网关能直接验签；
   * 通过 scope=screen 与登录用户区分开，并在订阅时限定场景范围。
   */
  issueScreenTicket(sceneId: string, tenantId: string): { token: string; expiresIn: number } {
    const secret = this.config.get<AppConfig['jwt']>('jwt')!.accessSecret;
    const expiresIn = this.config.get<AppConfig['realtime']>('realtime')!.screenTicketTtlSec;
    const token = this.jwtService.sign(
      { scope: 'screen', sceneId, tenantId, username: 'screen' },
      { secret, expiresIn },
    );
    return { token, expiresIn };
  }

  /* ---------------- 广播入口（供业务模块调用） ---------------- */

  /** 按设备房间广播遥测（订阅方为绑定该设备的节点） */
  broadcastTelemetry(tenantId: string, deviceId: string, payload: unknown): void {
    if (!this.server) return;
    this.server
      .to(this.deviceRoom(tenantId, deviceId))
      .emit(RealtimeServerEvent.TELEMETRY, payload);
  }

  /** 广播设备上下线 */
  broadcastDeviceStatus(tenantId: string, deviceId: string, payload: unknown): void {
    if (!this.server) return;
    this.server
      .to(this.deviceRoom(tenantId, deviceId))
      .emit(RealtimeServerEvent.DEVICE_STATUS, payload);
  }

  /** 广播受控设备写指令回执（阶段 6.3；仅推送给已认证用户订阅的独立控制回执房间，隔离公开大屏票据） */
  broadcastDeviceCommandReceipt(tenantId: string, deviceId: string, payload: unknown): void {
    if (!this.server) return;
    this.server
      .to(this.deviceCommandRoom(tenantId, deviceId))
      .emit(RealtimeServerEvent.DEVICE_COMMAND_RECEIPT, payload);
  }

  /** 广播告警（设备房间 + 场景房间，Sprint 2 规则引擎调用） */
  broadcastAlert(tenantId: string, sceneIds: string[], payload: Record<string, unknown>): void {
    if (!this.server) return;
    const deviceId = (payload.deviceId as string | null | undefined) ?? null;
    if (deviceId) {
      this.server
        .to(this.deviceRoom(tenantId, deviceId))
        .emit(RealtimeServerEvent.ALERT_TRIGGERED, payload);
    }
    sceneIds.forEach((sceneId) =>
      this.server
        .to(this.sceneRoom(tenantId, sceneId))
        .emit(RealtimeServerEvent.ALERT_TRIGGERED, payload),
    );
  }

  /** 在线客户端数（健康检查用） */
  get clientsCount(): number {
    return this.server?.sockets.sockets.size ?? 0;
  }

  private deviceRoom(tenantId: string, deviceId: string): string {
    return `t:${tenantId}:device:${deviceId}`;
  }

  private deviceCommandRoom(tenantId: string, deviceId: string): string {
    return `t:${tenantId}:device-cmd:${deviceId}`;
  }

  private sceneRoom(tenantId: string, sceneId: string): string {
    return `t:${tenantId}:scene:${sceneId}`;
  }

  private emitErrorAndDisconnect(client: Socket, message: string): void {
    client.emit(RealtimeServerEvent.ERROR, { message });
    client.disconnect(true);
    this.logger.warn(`握手鉴权失败：${message}`);
  }
}
