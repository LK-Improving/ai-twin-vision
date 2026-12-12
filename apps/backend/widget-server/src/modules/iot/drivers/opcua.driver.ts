import { Logger } from '@nestjs/common';
import type {
  ClientMonitoredItem,
  ClientSession,
  ClientSubscription,
  DataValue,
  OPCUAClient,
  StatusCode,
} from 'node-opcua-client';
import {
  DriverWriteError,
  type DeviceSubscription,
  type DriverContext,
  type DriverWriteResult,
  type ParsedTelemetryPoint,
  type ProtocolDriver,
} from './driver';
import {
  coerceOpcUaWriteValue,
  opcUaRawToTelemetryNumber,
  parseOpcUaDeviceConfig,
  type OpcUaDataTypeName,
  type OpcUaDefaults,
  type OpcUaDeviceConfig,
  type OpcUaPointMapping,
} from './opcua.config';

type OpcUaClientModule = typeof import('node-opcua-client');

// node-opcua-client >= 2.18x 为原生 ESM：
// Node 22.12+/24 下优先通过宿主原生 node:module.createRequire 加载（兼容 CommonJS 编译产物与 Jest），
// 其他环境回退原生动态 import()。
const nativeImport = new Function('specifier', 'return import(specifier);') as <T>(
  specifier: string,
) => Promise<T>;

function getHostRequire(): NodeRequire | null {
  const getBuiltin = (
    process as NodeJS.Process & {
      getBuiltinModule?: (
        id: string,
      ) => { createRequire: (file: string) => NodeRequire } | undefined;
    }
  ).getBuiltinModule;
  return getBuiltin ? (getBuiltin('node:module')?.createRequire(__filename) ?? null) : null;
}

let cachedOpcUaModule: Promise<OpcUaClientModule> | null = null;
function loadOpcUaClient(): Promise<OpcUaClientModule> {
  if (!cachedOpcUaModule) {
    cachedOpcUaModule = (async () => {
      const hostRequire = getHostRequire();
      if (hostRequire) {
        try {
          return hostRequire('node-opcua-client') as OpcUaClientModule;
        } catch {
          // Node < 22.12 未默认开启 require(esm) 时自动回退原生动态 import()
        }
      }
      return nativeImport<OpcUaClientModule>('node-opcua-client');
    })().catch((err) => {
      // 失败时不永久缓存被拒绝的 Promise，确保后续重连可恢复
      cachedOpcUaModule = null;
      throw err;
    });
  }
  return cachedOpcUaModule;
}

export interface OpcUaEndpointOptions {
  endpointUrl: string;
  defaults: OpcUaDefaults;
  reconnectMinMs: number;
  reconnectMaxMs: number;
}

interface BoundOpcUaDevice {
  subscription: DeviceSubscription;
  config: OpcUaDeviceConfig;
  pointsByCode: Map<string, OpcUaPointMapping>;
  /** 点位级异常表：避免多点位部分异常时在线/离线状态反复抖动 */
  pointErrors: Map<string, string>;
}

function resolveOpcUaDataType(
  opcua: OpcUaClientModule,
  name: OpcUaDataTypeName,
): OpcUaClientModule['DataType'][keyof OpcUaClientModule['DataType']] {
  const map: Record<OpcUaDataTypeName, number> = {
    Double: opcua.DataType.Double,
    Float: opcua.DataType.Float,
    Int32: opcua.DataType.Int32,
    UInt32: opcua.DataType.UInt32,
    Int16: opcua.DataType.Int16,
    UInt16: opcua.DataType.UInt16,
    Boolean: opcua.DataType.Boolean,
  };
  return map[name] as OpcUaClientModule['DataType'][keyof OpcUaClientModule['DataType']];
}

/**
 * OPC-UA 工业协议驱动（阶段 6.3）。
 *
 * 能力与边界：
 * - 单端点复用一条 OPCUAClient + ClientSession，承载同端点下的多台设备与多点位；
 * - 优先使用标准 OPC-UA Subscription + MonitoredItem 订阅变化，建连后立即批量首读；
 * - 支持受控写控制 writeProperty()：强校验点位 writable 白名单、数据类型与 min/max，
 *   写入后校验服务端 StatusCode 并执行回读确认；
 * - 断线或建连失败按指数退避重连，stop() 幂等彻底关闭订阅、会话与连接，零句柄泄漏。
 */
export class OpcUaDriver implements ProtocolDriver {
  readonly protocol = 'OPC-UA';
  private readonly logger = new Logger(OpcUaDriver.name);

  private client: OPCUAClient | null = null;
  private session: ClientSession | null = null;
  private subscription: ClientSubscription | null = null;
  private monitoredItems: ClientMonitoredItem[] = [];

  private devices: BoundOpcUaDevice[] = [];
  private connected = false;
  private stopped = false;
  private connecting = false;
  private connectSeq = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;

  constructor(
    private readonly endpoint: OpcUaEndpointOptions,
    private readonly context: DriverContext,
  ) {}

  get endpointUrl(): string {
    return this.endpoint.endpointUrl;
  }

  async start(subscriptions: DeviceSubscription[]): Promise<void> {
    if (subscriptions.length === 0) return;
    this.stopped = false;
    this.devices = [];

    for (const sub of subscriptions) {
      try {
        const config = parseOpcUaDeviceConfig(sub.config, this.endpoint.defaults);
        const pointsByCode = new Map(config.points.map((pt) => [pt.propertyCode, pt]));
        this.devices.push({
          subscription: sub,
          config,
          pointsByCode,
          pointErrors: new Map(),
        });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.context.onError(`opcua:config:${sub.deviceCode}`, error);
        this.context.onStatus(sub, false, error.message);
      }
    }

    if (this.devices.length === 0) return;
    // 异步拉起连接，建连失败不阻塞应用启动，内部按指数退避重连
    void this.connect();
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.client && !this.session && !this.reconnectTimer) {
      return;
    }
    this.stopped = true;
    this.clearReconnectTimer();
    await this.teardownConnection();
    this.logger.log(`OPC-UA 连接已停止：${this.endpointUrl}`);
  }

  /** 受控写入 OPC-UA 节点并执行回读确认 */
  async writeProperty(
    device: DeviceSubscription,
    propertyCode: string,
    value: number | boolean,
    timeoutMs?: number,
  ): Promise<DriverWriteResult> {
    const bound = this.devices.find((d) => d.subscription.deviceId === device.deviceId);
    const point = bound?.pointsByCode.get(propertyCode);
    if (!bound || !point) {
      throw new DriverWriteError(
        `OPC-UA 设备 ${device.deviceCode} 未配置点位 ${propertyCode}`,
        'NOT_ALLOWED',
        'POINT_NOT_FOUND',
      );
    }
    if (!point.writable) {
      throw new DriverWriteError(
        `OPC-UA 点位 ${propertyCode}（${point.nodeId}）配置为只读，禁止写入`,
        'NOT_ALLOWED',
        'POINT_READ_ONLY',
      );
    }

    let coercedValue: number | boolean;
    try {
      coercedValue = coerceOpcUaWriteValue(point, value);
    } catch (err) {
      throw new DriverWriteError(
        err instanceof Error ? err.message : String(err),
        'NOT_ALLOWED',
        'VALUE_INVALID',
      );
    }

    const session = this.session;
    if (this.stopped || !this.connected || !session) {
      throw new DriverWriteError(
        `OPC-UA 端点未连接（${this.endpointUrl}）`,
        'FAILED',
        'NOT_CONNECTED',
      );
    }

    const effectiveTimeout = Math.max(500, timeoutMs ?? bound.config.timeoutMs);
    const opcua = await loadOpcUaClient();
    const statusCode = await this.withTimeout<StatusCode>(
      session.write({
        nodeId: point.nodeId,
        attributeId: opcua.AttributeIds.Value,
        value: {
          value: {
            dataType: resolveOpcUaDataType(opcua, point.dataType),
            value: coercedValue,
          },
        },
      }),
      effectiveTimeout,
      `OPC-UA 写入超时（${effectiveTimeout}ms，nodeId=${point.nodeId}）`,
    );

    if (!statusCode.isGood()) {
      const codeName = statusCode.name || statusCode.toString();
      const isReadOnlyDenied =
        codeName === 'BadNotWritable' ||
        codeName === 'BadUserAccessDenied' ||
        codeName === 'BadWriteNotSupported';
      throw new DriverWriteError(
        `OPC-UA 节点写入被拒绝（${point.nodeId}，status=${codeName}）`,
        isReadOnlyDenied ? 'NOT_ALLOWED' : 'FAILED',
        codeName,
      );
    }

    // 写入成功后执行一次轻量回读，仅回读成功时填写 actualValue（失败置 null，不以目标值伪造回读）
    let actualValue: number | boolean | null = null;
    try {
      const readBack = await this.withTimeout<DataValue>(
        session.read({ nodeId: point.nodeId, attributeId: opcua.AttributeIds.Value }),
        effectiveTimeout,
        `OPC-UA 写后回读超时（${effectiveTimeout}ms）`,
      );
      if (readBack.statusCode.isGood()) {
        const raw = readBack.value?.value;
        if (typeof raw === 'boolean') {
          actualValue = raw;
        } else {
          const num = opcUaRawToTelemetryNumber(raw);
          if (num !== null) actualValue = num;
        }
      }
    } catch {
      actualValue = null;
    }

    return {
      receiptCode: statusCode.name || 'Good',
      receiptMessage:
        actualValue !== null
          ? `OPC-UA 节点 ${point.nodeId} 写入成功并已回读确认`
          : `OPC-UA 节点 ${point.nodeId} 写入已确认（未完成回读）`,
      actualValue,
    };
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    const seq = ++this.connectSeq;
    this.clearReconnectTimer();

    let disconnectErr: Error | null = null;
    try {
      const opcua = await loadOpcUaClient();
      if (this.stopped || seq !== this.connectSeq) return;

      const client = opcua.OPCUAClient.create({
        applicationName: 'DigitalTwinPlatformOpcUaClient',
        endpointMustExist: false,
        securityMode: opcua.MessageSecurityMode.None,
        securityPolicy: opcua.SecurityPolicy.None,
        connectionStrategy: {
          initialDelay: 500,
          maxRetry: 0,
        },
        requestedSessionTimeout: 60_000,
      });
      this.client = client;

      const timeoutMs = Math.max(
        ...this.devices.map((d) => d.config.timeoutMs),
        this.endpoint.defaults.defaultTimeoutMs,
      );

      // 若 connect 超时后底层 Promise 晚到 resolve，必须主动 disconnect 防止孤儿 TCP 连接泄漏
      const connectPromise = client.connect(this.endpointUrl).then(() => {
        if (this.stopped || this.client !== client) {
          void client.disconnect().catch(() => undefined);
        }
      });
      await this.withTimeout(connectPromise, timeoutMs, `OPC-UA 连接超时（${this.endpointUrl}）`);
      if (this.stopped || this.client !== client || seq !== this.connectSeq) {
        await client.disconnect().catch(() => undefined);
        return;
      }

      // 若 createSession 超时后底层 Promise 晚到 resolve，立即关闭孤儿会话
      const sessionPromise = client.createSession().then((created) => {
        if (this.stopped || this.client !== client || seq !== this.connectSeq) {
          void created.close().catch(() => undefined);
        }
        return created;
      });
      const session = await this.withTimeout(
        sessionPromise,
        timeoutMs,
        `OPC-UA 会话创建超时（${this.endpointUrl}）`,
      );
      if (this.stopped || this.client !== client || seq !== this.connectSeq) {
        await session.close().catch(() => undefined);
        await client.disconnect().catch(() => undefined);
        return;
      }

      this.session = session;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.devices.forEach((d) => d.pointErrors.clear());

      client.on('connection_lost', () => {
        if (this.stopped || this.client !== client) return;
        void this.handleDisconnect(new Error(`OPC-UA 连接已断开（${this.endpointUrl}）`));
      });
      client.on('close', () => {
        if (this.stopped || this.client !== client) return;
        void this.handleDisconnect(new Error(`OPC-UA 通道已关闭（${this.endpointUrl}）`));
      });

      this.logger.log(`OPC-UA 已连接 ${this.endpointUrl}（挂载 ${this.devices.length} 台设备）`);

      // 首轮批量读取所有点位，保证建连后立刻产出最新值（带超时防悬挂）
      await this.readAllDevicesOnce(session, opcua, timeoutMs);
      if (this.stopped || this.session !== session) return;

      // 建立 OPC-UA Subscription + MonitoredItem 持续监听数据变化（带超时防悬挂）
      await this.setupSubscription(session, opcua, timeoutMs);
    } catch (err) {
      if (!this.stopped) {
        disconnectErr = err instanceof Error ? err : new Error(String(err));
      }
    } finally {
      this.connecting = false;
      if (disconnectErr && !this.stopped) {
        await this.handleDisconnect(disconnectErr, true);
      } else if (!this.stopped && !this.connected && !this.reconnectTimer) {
        // 建连初始化期间若收到 connection_lost，等 connecting 复位后再补调度重连，杜绝死锁
        this.scheduleReconnect();
      }
    }
  }

  private async readAllDevicesOnce(
    session: ClientSession,
    opcua: OpcUaClientModule,
    timeoutMs: number,
  ): Promise<void> {
    for (const dev of this.devices) {
      if (this.stopped || this.session !== session) return;
      const nodesToRead = dev.config.points.map((pt) => ({
        nodeId: pt.nodeId,
        attributeId: opcua.AttributeIds.Value,
      }));
      try {
        const results = await this.withTimeout(
          session.read(nodesToRead),
          Math.max(timeoutMs, dev.config.timeoutMs),
          `OPC-UA 首轮读取超时（${dev.subscription.deviceCode}）`,
        );
        if (this.stopped || this.session !== session) return;

        const points: ParsedTelemetryPoint[] = [];
        dev.pointErrors.clear();

        results.forEach((dv, idx) => {
          const mapping = dev.config.points[idx];
          if (!dv.statusCode.isGood()) {
            const msg = `${mapping.propertyCode}: OPC-UA 读取失败（${dv.statusCode.name || dv.statusCode.toString()}）`;
            dev.pointErrors.set(mapping.propertyCode, msg);
            this.context.onError(`opcua:read:${dev.subscription.deviceCode}`, new Error(msg));
            return;
          }
          const num = opcUaRawToTelemetryNumber(dv.value?.value);
          if (num === null) {
            dev.pointErrors.set(
              mapping.propertyCode,
              `${mapping.propertyCode}: 节点值无法转为数值`,
            );
            return;
          }
          points.push({
            propertyCode: mapping.propertyCode,
            value: num,
            timestamp: (dv.sourceTimestamp ?? new Date()).toISOString(),
          });
        });

        const errorSummary =
          dev.pointErrors.size > 0 ? [...dev.pointErrors.values()].join('；') : null;
        if (points.length > 0) {
          this.context.onMessage(dev.subscription, this.endpointUrl, points);
          this.context.onStatus(dev.subscription, true, errorSummary);
        } else if (errorSummary) {
          this.context.onStatus(dev.subscription, false, errorSummary);
        }
      } catch (err) {
        if (this.stopped || this.session !== session) return;
        const error = err instanceof Error ? err : new Error(String(err));
        this.context.onError(`opcua:read:${dev.subscription.deviceCode}`, error);
        this.context.onStatus(dev.subscription, false, error.message);
      }
    }
  }

  private async setupSubscription(
    session: ClientSession,
    opcua: OpcUaClientModule,
    timeoutMs: number,
  ): Promise<void> {
    const minInterval = Math.max(
      200,
      Math.min(...this.devices.map((d) => d.config.samplingIntervalMs)),
    );
    const subscription = await this.withTimeout<ClientSubscription>(
      session.createSubscription2({
        requestedPublishingInterval: minInterval,
        requestedLifetimeCount: 100,
        requestedMaxKeepAliveCount: 10,
        maxNotificationsPerPublish: 100,
        publishingEnabled: true,
        priority: 10,
      }),
      timeoutMs,
      `OPC-UA 创建订阅超时（${this.endpointUrl}）`,
    );
    if (this.stopped || this.session !== session) {
      await subscription.terminate().catch(() => undefined);
      return;
    }

    this.subscription = subscription;
    this.monitoredItems = [];

    for (const dev of this.devices) {
      for (const mapping of dev.config.points) {
        if (this.stopped || this.session !== session) return;
        try {
          const item = await this.withTimeout(
            subscription.monitor(
              { nodeId: mapping.nodeId, attributeId: opcua.AttributeIds.Value },
              {
                samplingInterval: dev.config.samplingIntervalMs,
                discardOldest: true,
                queueSize: 1,
              },
              opcua.TimestampsToReturn.Both,
            ),
            Math.max(timeoutMs, dev.config.timeoutMs),
            `OPC-UA 订阅节点超时（${mapping.nodeId}）`,
          );
          if (this.stopped || this.session !== session) return;
          item.on('changed', (dataValue: DataValue) => {
            if (this.stopped || this.session !== session) return;
            if (!dataValue.statusCode.isGood()) {
              const errMsg = `${mapping.propertyCode}: OPC-UA 状态异常（${dataValue.statusCode.name || dataValue.statusCode.toString()}）`;
              dev.pointErrors.set(mapping.propertyCode, errMsg);
              this.context.onError(`opcua:sub:${dev.subscription.deviceCode}`, new Error(errMsg));
              const allFailed = dev.pointErrors.size >= dev.config.points.length;
              this.context.onStatus(
                dev.subscription,
                !allFailed,
                [...dev.pointErrors.values()].join('；'),
              );
              return;
            }
            const num = opcUaRawToTelemetryNumber(dataValue.value?.value);
            if (num === null) return;
            dev.pointErrors.delete(mapping.propertyCode);
            this.context.onMessage(dev.subscription, this.endpointUrl, [
              {
                propertyCode: mapping.propertyCode,
                value: num,
                timestamp: (dataValue.sourceTimestamp ?? new Date()).toISOString(),
              },
            ]);
            const remainingErrors =
              dev.pointErrors.size > 0 ? [...dev.pointErrors.values()].join('；') : null;
            this.context.onStatus(dev.subscription, true, remainingErrors);
          });
          this.monitoredItems.push(item);
        } catch (err) {
          if (this.stopped || this.session !== session) return;
          const error = err instanceof Error ? err : new Error(String(err));
          const errMsg = `订阅节点 ${mapping.nodeId} 失败：${error.message}`;
          dev.pointErrors.set(mapping.propertyCode, errMsg);
          this.context.onError(`opcua:monitor:${dev.subscription.deviceCode}`, error);
          const allFailed = dev.pointErrors.size >= dev.config.points.length;
          this.context.onStatus(
            dev.subscription,
            !allFailed,
            [...dev.pointErrors.values()].join('；'),
          );
        }
      }
    }
  }

  private async handleDisconnect(error: Error, forceNotify = false): Promise<void> {
    const hadSessionOrClient = this.connected || this.client !== null || this.session !== null;
    await this.teardownConnection();

    if ((hadSessionOrClient || forceNotify) && !this.stopped) {
      this.context.onError(`opcua:${this.endpointUrl}`, error);
      for (const dev of this.devices) {
        this.context.onStatus(dev.subscription, false, error.message);
      }
      this.context.onStatusAll?.(false, error.message);
      if (!this.connecting) {
        this.scheduleReconnect();
      }
    }
  }

  private async teardownConnection(): Promise<void> {
    this.connected = false;
    const items = this.monitoredItems;
    this.monitoredItems = [];
    for (const item of items) {
      item.removeAllListeners();
    }

    const sub = this.subscription;
    this.subscription = null;
    if (sub) {
      sub.removeAllListeners();
      await sub.terminate().catch(() => undefined);
    }

    const session = this.session;
    this.session = null;
    if (session) {
      await session.close().catch(() => undefined);
    }

    const client = this.client;
    this.client = null;
    if (client) {
      client.removeAllListeners();
      await client.disconnect().catch(() => undefined);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      this.endpoint.reconnectMinMs * Math.pow(2, this.reconnectAttempts),
      this.endpoint.reconnectMaxMs,
    );
    this.reconnectAttempts += 1;
    this.logger.warn(
      `OPC-UA ${this.endpointUrl} 将在 ${delay}ms 后进行第 ${this.reconnectAttempts} 次重连`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new DriverWriteError(message, 'TIMEOUT', 'TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}
