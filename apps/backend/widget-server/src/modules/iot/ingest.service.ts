import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration';
import { DeviceEntity, DeviceTelemetryEntity } from './entities';
import { RealtimeGateway } from '../gateway/realtime.gateway';
import { MqttDriver } from './drivers/mqtt.driver';
import { ModbusTcpDriver } from './drivers/modbus-tcp.driver';
import { parseModbusDeviceConfig } from './drivers/modbus-tcp.protocol';
import { OpcUaDriver } from './drivers/opcua.driver';
import { parseOpcUaDeviceConfig } from './drivers/opcua.config';
import { AlertService } from './alert.service';
import {
  DriverWriteError,
  type DeviceSubscription,
  type DriverContext,
  type DriverWriteResult,
  type ProtocolDriver,
} from './drivers/driver';

interface ManagedDriver {
  driver: ProtocolDriver;
  signature: string;
}

/**
 * 设备接入服务（Sprint 1 数据底座 + 阶段五 Modbus TCP 只读轮询）。
 *
 * 职责：
 * 1. 启动时拉起 protocol=MQTT / MODBUS 的协议驱动；
 * 2. 报文/寄存器读数 → 标准遥测点 → 批量落库 iot_device_telemetry；
 * 3. 遥测/上下线（含错误信息）通过 RealtimeGateway 广播到订阅房间；
 * 4. 触发告警规则评估；
 * 5. 设备 CRUD 后调用 refresh() 增量重建受影响的驱动连接，停机时彻底释放。
 */
@Injectable()
export class DeviceIngestService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DeviceIngestService.name);
  /** `${protocol}:${endpoint}` → 驱动实例与订阅签名 */
  private drivers = new Map<string, ManagedDriver>();
  /** deviceId → 所在驱动键与设备订阅描述（用于受控属性写指令路由） */
  private deviceDriverIndex = new Map<
    string,
    { driverKey: string; subscription: DeviceSubscription }
  >();
  /** deviceId → 最近一次在线状态落库时间（限流 DB 写入） */
  private lastStatusWrite = new Map<string, number>();
  /** deviceId → 最近一次接入错误（在线恢复无错时清空为 null） */
  private lastErrors = new Map<string, string | null>();
  /** deviceId → 最近一次已广播/落库的状态快照（用于重复离线去重） */
  private lastStatusSnapshot = new Map<string, { online: boolean; error: string | null }>();
  private starting: Promise<void> | null = null;
  private refreshPending = false;

  constructor(
    private readonly config: ConfigService,
    private readonly realtime: RealtimeGateway,
    private readonly alertService: AlertService,
    @InjectRepository(DeviceEntity)
    private readonly deviceRepo: Repository<DeviceEntity>,
    @InjectRepository(DeviceTelemetryEntity)
    private readonly telemetryRepo: Repository<DeviceTelemetryEntity>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // 接入失败不应阻断应用启动（如库表尚未初始化）：记录错误，后续可通过 refresh() 重试
    try {
      await this.refresh();
    } catch (error) {
      this.logger.error(`设备接入初始化失败：${(error as Error).message}`);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.refreshPending = false;
    await Promise.all(
      [...this.drivers.values()].map((entry) => entry.driver.stop().catch(() => undefined)),
    );
    this.drivers.clear();
    this.deviceDriverIndex.clear();
    this.lastStatusWrite.clear();
    this.lastErrors.clear();
    this.lastStatusSnapshot.clear();
  }

  /** 查询设备最近一次接入错误（用于前端列表/详情展示错误状态） */
  getLastError(deviceId: string): string | null {
    return this.lastErrors.get(deviceId) ?? null;
  }

  /** 受控属性下发：将写指令路由到设备对应的协议驱动并同步回读遥测 */
  async writeProperty(
    device: DeviceEntity,
    propertyCode: string,
    value: number | boolean,
    timeoutMs?: number,
  ): Promise<DriverWriteResult> {
    const proto = device.protocol.trim().toUpperCase();
    const normalizedProto = proto === 'OPC_UA' ? 'OPC-UA' : proto;
    if (
      normalizedProto !== 'OPC-UA' &&
      normalizedProto !== 'MODBUS' &&
      normalizedProto !== 'MQTT'
    ) {
      throw new DriverWriteError(
        `协议 ${device.protocol} 暂不支持受控写指令下发`,
        'NOT_ALLOWED',
        'PROTOCOL_UNSUPPORTED',
      );
    }

    const route = this.deviceDriverIndex.get(device.id);
    const managed = route ? this.drivers.get(route.driverKey) : undefined;
    if (!route || !managed || typeof managed.driver.writeProperty !== 'function') {
      throw new DriverWriteError(
        `设备 ${device.deviceCode}（${normalizedProto}）驱动未就绪，请检查配置或连接状态`,
        'FAILED',
        'DRIVER_NOT_READY',
      );
    }

    const result = await managed.driver.writeProperty(
      route.subscription,
      propertyCode,
      value,
      timeoutMs,
    );

    if (typeof result.actualValue === 'number' || typeof result.actualValue === 'boolean') {
      const numeric =
        typeof result.actualValue === 'boolean' ? (result.actualValue ? 1 : 0) : result.actualValue;
      if (Number.isFinite(numeric)) {
        void this.handleTelemetry(route.subscription, [
          { propertyCode, value: numeric, timestamp: new Date().toISOString() },
        ]);
      }
    }

    return result;
  }

  /** 重建受影响的驱动连接（设备增删改后调用；并发调用会自动合并补刷，避免丢更新） */
  async refresh(): Promise<void> {
    const realtimeCfg = this.config.get<AppConfig['realtime']>('realtime')!;
    const mqttEnabled = realtimeCfg.mqttIngest.enabled;
    const modbusEnabled = realtimeCfg.modbusIngest?.enabled ?? true;
    const opcuaEnabled = realtimeCfg.opcuaIngest?.enabled ?? true;
    if (!mqttEnabled && !modbusEnabled && !opcuaEnabled) {
      this.logger.log('MQTT、Modbus 与 OPC-UA 接入均未启用，跳过驱动启动');
      return;
    }
    if (this.starting) {
      this.refreshPending = true;
      return this.starting;
    }
    this.starting = (async () => {
      do {
        this.refreshPending = false;
        await this.doRefresh();
      } while (this.refreshPending);
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doRefresh(): Promise<void> {
    const realtimeCfg = this.config.get<AppConfig['realtime']>('realtime')!;
    const mqttConfig = realtimeCfg.mqttIngest;
    const modbusConfig = realtimeCfg.modbusIngest ?? {
      enabled: true,
      defaultHost: '127.0.0.1',
      defaultPort: 5020,
      defaultPollIntervalMs: 2_000,
      defaultTimeoutMs: 3_000,
      reconnectMinMs: 1_000,
      reconnectMaxMs: 15_000,
    };
    const opcuaConfig = realtimeCfg.opcuaIngest ?? {
      enabled: true,
      defaultEndpointUrl: 'opc.tcp://127.0.0.1:4840/UA/DigitalTwinSim',
      defaultSamplingIntervalMs: 1_000,
      defaultTimeoutMs: 5_000,
      reconnectMinMs: 1_000,
      reconnectMaxMs: 15_000,
    };

    const enabledProtocols: string[] = [];
    if (mqttConfig.enabled) enabledProtocols.push('MQTT', 'mqtt');
    if (modbusConfig.enabled) enabledProtocols.push('MODBUS', 'modbus');
    if (opcuaConfig.enabled) enabledProtocols.push('OPC-UA', 'opc-ua', 'OPC_UA', 'opc_ua');

    // DeleteDateColumn 软删除过滤由 TypeORM 自动生效
    const devices =
      enabledProtocols.length > 0
        ? await this.deviceRepo.find({ where: { protocol: In(enabledProtocols) } })
        : [];

    const activeDeviceIds = new Set(devices.map((d) => d.id));
    for (const id of [...this.lastErrors.keys()]) {
      if (!activeDeviceIds.has(id)) this.lastErrors.delete(id);
    }
    for (const id of [...this.lastStatusWrite.keys()]) {
      if (!activeDeviceIds.has(id)) this.lastStatusWrite.delete(id);
    }
    for (const id of [...this.lastStatusSnapshot.keys()]) {
      if (!activeDeviceIds.has(id)) this.lastStatusSnapshot.delete(id);
    }

    const desired = new Map<
      string,
      {
        protocol: 'MQTT' | 'MODBUS' | 'OPC-UA';
        endpoint: string;
        host?: string;
        port?: number;
        subscriptions: DeviceSubscription[];
        signature: string;
      }
    >();

    let mqttCount = 0;
    let modbusCount = 0;
    let opcuaCount = 0;

    for (const device of devices) {
      const rawProto = device.protocol.trim().toUpperCase();
      const proto = rawProto === 'OPC_UA' ? 'OPC-UA' : rawProto;
      const cfg = (device.connectionConfig ?? {}) as Record<string, unknown>;

      if (proto === 'MQTT' && mqttConfig.enabled) {
        mqttCount += 1;
        const topic =
          typeof cfg.topic === 'string' && cfg.topic
            ? cfg.topic
            : `device/${device.deviceCode}/telemetry`;
        const brokerUrl =
          typeof cfg.url === 'string' && cfg.url ? cfg.url : mqttConfig.defaultBrokerUrl;
        const key = `mqtt:${brokerUrl}`;
        const group = desired.get(key) ?? {
          protocol: 'MQTT' as const,
          endpoint: brokerUrl,
          subscriptions: [],
          signature: '',
        };
        group.subscriptions.push({
          tenantId: device.tenantId,
          deviceId: device.id,
          deviceCode: device.deviceCode,
          topic,
          qos: typeof cfg.qos === 'number' ? cfg.qos : 1,
          config: cfg,
        });
        desired.set(key, group);
      } else if (proto === 'MODBUS' && modbusConfig.enabled) {
        modbusCount += 1;
        let host = modbusConfig.defaultHost;
        let port = modbusConfig.defaultPort;
        try {
          const parsed = parseModbusDeviceConfig(cfg, {
            defaultHost: modbusConfig.defaultHost,
            defaultPort: modbusConfig.defaultPort,
            defaultPollIntervalMs: modbusConfig.defaultPollIntervalMs,
            defaultTimeoutMs: modbusConfig.defaultTimeoutMs,
          });
          host = parsed.host;
          port = parsed.port;
        } catch (error) {
          const msg = (error as Error).message;
          this.logger.warn(`Modbus 设备配置无效（${device.deviceCode}）：${msg}`);
          await this.handleStatus(
            {
              tenantId: device.tenantId,
              deviceId: device.id,
              deviceCode: device.deviceCode,
              topic: `modbus://${host}:${port}`,
              config: cfg,
            },
            false,
            msg,
          );
          continue;
        }

        const endpoint = `${host}:${port}`;
        const key = `modbus:${endpoint}`;
        const group = desired.get(key) ?? {
          protocol: 'MODBUS' as const,
          endpoint,
          host,
          port,
          subscriptions: [],
          signature: '',
        };
        group.subscriptions.push({
          tenantId: device.tenantId,
          deviceId: device.id,
          deviceCode: device.deviceCode,
          topic: `modbus://${endpoint}`,
          config: cfg,
        });
        desired.set(key, group);
      } else if (proto === 'OPC-UA' && opcuaConfig.enabled) {
        opcuaCount += 1;
        let endpointUrl = opcuaConfig.defaultEndpointUrl;
        try {
          const parsed = parseOpcUaDeviceConfig(cfg, {
            defaultEndpointUrl: opcuaConfig.defaultEndpointUrl,
            defaultSamplingIntervalMs: opcuaConfig.defaultSamplingIntervalMs,
            defaultTimeoutMs: opcuaConfig.defaultTimeoutMs,
          });
          endpointUrl = parsed.endpointUrl;
        } catch (error) {
          const msg = (error as Error).message;
          this.logger.warn(`OPC-UA 设备配置无效（${device.deviceCode}）：${msg}`);
          await this.handleStatus(
            {
              tenantId: device.tenantId,
              deviceId: device.id,
              deviceCode: device.deviceCode,
              topic: endpointUrl,
              config: cfg,
            },
            false,
            msg,
          );
          continue;
        }

        const key = `opcua:${endpointUrl}`;
        const group = desired.get(key) ?? {
          protocol: 'OPC-UA' as const,
          endpoint: endpointUrl,
          subscriptions: [],
          signature: '',
        };
        group.subscriptions.push({
          tenantId: device.tenantId,
          deviceId: device.id,
          deviceCode: device.deviceCode,
          topic: endpointUrl,
          config: cfg,
        });
        desired.set(key, group);
      }
    }

    // 计算每个驱动分组的配置签名（配置或设备集合变化时触发重建）
    for (const group of desired.values()) {
      group.signature = JSON.stringify(
        group.subscriptions
          .map((s) => ({
            id: s.deviceId,
            code: s.deviceCode,
            topic: s.topic,
            qos: s.qos ?? null,
            config: s.config ?? null,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
    }

    // 停掉不再需要或配置已变更的驱动
    const keysToStop = [...this.drivers.entries()]
      .filter(([key, entry]) => {
        const next = desired.get(key);
        return !next || next.signature !== entry.signature;
      })
      .map(([key]) => key);

    await Promise.all(
      keysToStop.map(async (key) => {
        const entry = this.drivers.get(key);
        this.drivers.delete(key);
        if (entry) await entry.driver.stop().catch(() => undefined);
      }),
    );

    // 启动新增或需要重建的驱动
    await Promise.all(
      [...desired.entries()].map(async ([key, group]) => {
        if (this.drivers.has(key)) return;
        if (group.protocol === 'MQTT') {
          await this.startMqttDriver(
            key,
            group.endpoint,
            group.subscriptions,
            group.signature,
            mqttConfig,
          );
        } else if (group.protocol === 'MODBUS') {
          await this.startModbusDriver(
            key,
            group.host!,
            group.port!,
            group.subscriptions,
            group.signature,
            modbusConfig,
          );
        } else {
          await this.startOpcUaDriver(
            key,
            group.endpoint,
            group.subscriptions,
            group.signature,
            opcuaConfig,
          );
        }
      }),
    );

    // 刷新设备 → 活跃驱动索引，供写控制路由使用
    const nextIndex = new Map<string, { driverKey: string; subscription: DeviceSubscription }>();
    for (const [key, group] of desired.entries()) {
      if (!this.drivers.has(key)) continue;
      for (const sub of group.subscriptions) {
        nextIndex.set(sub.deviceId, { driverKey: key, subscription: sub });
      }
    }
    this.deviceDriverIndex = nextIndex;

    this.logger.log(
      `设备接入就绪：MQTT ${mqttCount} 台，Modbus ${modbusCount} 台，OPC-UA ${opcuaCount} 台，共 ${this.drivers.size} 个活跃驱动连接`,
    );
  }

  private async startMqttDriver(
    key: string,
    brokerUrl: string,
    subscriptions: DeviceSubscription[],
    signature: string,
    mqttConfig: AppConfig['realtime']['mqttIngest'],
  ): Promise<void> {
    let driverRef: ProtocolDriver | null = null;
    const isCurrent = () => driverRef !== null && this.drivers.get(key)?.driver === driverRef;

    const context: DriverContext = {
      onMessage: (device, _topic, points) => {
        if (!isCurrent()) return;
        void this.handleTelemetry(device, points);
      },
      onStatus: (device, online, errorMessage) => {
        if (!isCurrent()) return;
        void this.handleStatus(device, online, errorMessage);
      },
      onStatusAll: (_online, errorMessage) => {
        if (!isCurrent()) return;
        // Broker 断线：不批量写库，仅由订阅端感知（Socket.IO 心跳）；恢复后首条报文会再置在线
        this.logger.warn(`Broker 断开：${brokerUrl}${errorMessage ? `（${errorMessage}）` : ''}`);
      },
      onError: (source, error) => {
        if (!isCurrent()) return;
        this.logger.warn(`驱动异常 [${source}]：${error.message}`);
      },
    };
    const driver = new MqttDriver(
      {
        url: brokerUrl,
        clientIdPrefix: mqttConfig.clientIdPrefix,
        username: mqttConfig.username,
        password: mqttConfig.password,
      },
      context,
    );
    driverRef = driver;
    this.drivers.set(key, { driver, signature });
    try {
      await driver.start(subscriptions);
    } catch (error) {
      this.drivers.delete(key);
      // 必须显式 stop：mqtt.js 的 reconnectPeriod 会让客户端在后台持续重连，
      // 仅从 drivers 表移除会留下一条无人管理的孤儿连接。
      await driver.stop().catch(() => undefined);
      this.logger.error(`MQTT 驱动启动失败 ${brokerUrl}：${(error as Error).message}`);
    }
  }

  private async startModbusDriver(
    key: string,
    host: string,
    port: number,
    subscriptions: DeviceSubscription[],
    signature: string,
    modbusConfig: AppConfig['realtime']['modbusIngest'],
  ): Promise<void> {
    let driverRef: ProtocolDriver | null = null;
    const isCurrent = () => driverRef !== null && this.drivers.get(key)?.driver === driverRef;

    const context: DriverContext = {
      onMessage: (device, _topic, points) => {
        if (!isCurrent()) return;
        void this.handleTelemetry(device, points);
      },
      onStatus: (device, online, errorMessage) => {
        if (!isCurrent()) return;
        void this.handleStatus(device, online, errorMessage);
      },
      onStatusAll: (online, errorMessage) => {
        if (!isCurrent()) return;
        if (!online) {
          this.logger.warn(
            `Modbus 端点断开：${host}:${port}${errorMessage ? `（${errorMessage}）` : ''}`,
          );
        }
      },
      onError: (source, error) => {
        if (!isCurrent()) return;
        this.logger.warn(`Modbus 驱动异常 [${source}]：${error.message}`);
      },
    };

    const driver = new ModbusTcpDriver(
      {
        host,
        port,
        defaults: {
          defaultHost: modbusConfig.defaultHost,
          defaultPort: modbusConfig.defaultPort,
          defaultPollIntervalMs: modbusConfig.defaultPollIntervalMs,
          defaultTimeoutMs: modbusConfig.defaultTimeoutMs,
        },
        reconnectMinMs: modbusConfig.reconnectMinMs,
        reconnectMaxMs: modbusConfig.reconnectMaxMs,
      },
      context,
    );
    driverRef = driver;
    this.drivers.set(key, { driver, signature });
    try {
      await driver.start(subscriptions);
    } catch (error) {
      this.drivers.delete(key);
      await driver.stop().catch(() => undefined);
      this.logger.error(`Modbus 驱动启动失败 ${host}:${port}：${(error as Error).message}`);
    }
  }

  private async startOpcUaDriver(
    key: string,
    endpointUrl: string,
    subscriptions: DeviceSubscription[],
    signature: string,
    opcuaConfig: AppConfig['realtime']['opcuaIngest'],
  ): Promise<void> {
    let driverRef: ProtocolDriver | null = null;
    const isCurrent = () => driverRef !== null && this.drivers.get(key)?.driver === driverRef;

    const context: DriverContext = {
      onMessage: (device, _topic, points) => {
        if (!isCurrent()) return;
        void this.handleTelemetry(device, points);
      },
      onStatus: (device, online, errorMessage) => {
        if (!isCurrent()) return;
        void this.handleStatus(device, online, errorMessage);
      },
      onStatusAll: (online, errorMessage) => {
        if (!isCurrent()) return;
        if (!online) {
          this.logger.warn(
            `OPC-UA 端点断开：${endpointUrl}${errorMessage ? `（${errorMessage}）` : ''}`,
          );
        }
      },
      onError: (source, error) => {
        if (!isCurrent()) return;
        this.logger.warn(`OPC-UA 驱动异常 [${source}]：${error.message}`);
      },
    };

    const driver = new OpcUaDriver(
      {
        endpointUrl,
        defaults: {
          defaultEndpointUrl: opcuaConfig.defaultEndpointUrl,
          defaultSamplingIntervalMs: opcuaConfig.defaultSamplingIntervalMs,
          defaultTimeoutMs: opcuaConfig.defaultTimeoutMs,
        },
        reconnectMinMs: opcuaConfig.reconnectMinMs,
        reconnectMaxMs: opcuaConfig.reconnectMaxMs,
      },
      context,
    );
    driverRef = driver;
    this.drivers.set(key, { driver, signature });
    try {
      await driver.start(subscriptions);
    } catch (error) {
      this.drivers.delete(key);
      await driver.stop().catch(() => undefined);
      this.logger.error(`OPC-UA 驱动启动失败 ${endpointUrl}：${(error as Error).message}`);
    }
  }

  /** 遥测批量落库 + 实时广播 */
  private async handleTelemetry(
    device: DeviceSubscription,
    points: Array<{ propertyCode: string; value: number; timestamp?: string | number }>,
  ): Promise<void> {
    const rows = points.map((p) => ({
      deviceId: device.deviceId,
      propertyCode: p.propertyCode,
      value: p.value,
      timestamp: p.timestamp === undefined ? new Date() : new Date(p.timestamp),
    }));
    const valid = rows.filter((r) => !Number.isNaN(r.timestamp.getTime()));
    if (valid.length === 0) return;

    try {
      await this.telemetryRepo.insert(valid);
    } catch (error) {
      this.logger.warn(`遥测落库失败（device=${device.deviceCode}）：${(error as Error).message}`);
      return;
    }

    this.realtime.broadcastTelemetry(device.tenantId, device.deviceId, {
      deviceId: device.deviceId,
      deviceCode: device.deviceCode,
      tenantId: device.tenantId,
      points: valid.map((r) => ({
        propertyCode: r.propertyCode,
        value: r.value,
        timestamp: r.timestamp.toISOString(),
      })),
    });

    // 遥测落库广播后评估告警规则（失败不影响遥测主流程）
    // 注意：在线状态由各协议驱动通过 context.onStatus 显式上报，避免异步落库滞后覆盖部分错误或断线离线态
    void this.alertService
      .evaluate(
        device.tenantId,
        { id: device.deviceId, deviceCode: device.deviceCode },
        valid.map((r) => ({ propertyCode: r.propertyCode, value: r.value })),
      )
      .catch((err) =>
        this.logger.warn(`告警评估失败（device=${device.deviceCode}）：${(err as Error).message}`),
      );
  }

  /** 设备上下线：广播 + 状态落库（离线去重立即落库，在线按节流窗口落库） */
  private async handleStatus(
    device: DeviceSubscription,
    online: boolean,
    errorMessage?: string | null,
  ): Promise<void> {
    let nextError: string | null;
    if (errorMessage !== undefined) {
      nextError = errorMessage;
    } else if (online) {
      nextError = null;
    } else {
      nextError = this.lastErrors.get(device.deviceId) ?? null;
    }
    this.lastErrors.set(device.deviceId, nextError);

    // 连续相同离线状态与错误信息做去重，避免远端长期不可达时重连风暴刷屏写库与广播
    const prev = this.lastStatusSnapshot.get(device.deviceId);
    if (!online && prev && !prev.online && prev.error === nextError) {
      return;
    }
    this.lastStatusSnapshot.set(device.deviceId, { online, error: nextError });

    this.realtime.broadcastDeviceStatus(device.tenantId, device.deviceId, {
      deviceId: device.deviceId,
      deviceCode: device.deviceCode,
      tenantId: device.tenantId,
      status: online ? 1 : 0,
      lastOnlineAt: online ? new Date().toISOString() : null,
      error: nextError,
    });

    if (!online) {
      // 离线立即落库，并重置在线节流计时，保证恢复后首条数据可立即写回在线态
      this.lastStatusWrite.delete(device.deviceId);
      try {
        await this.deviceRepo.update({ id: device.deviceId }, { status: 0 });
      } catch {
        // 状态写入失败不影响主流程
      }
      return;
    }

    const now = Date.now();
    const last = this.lastStatusWrite.get(device.deviceId) ?? 0;
    const throttleMs =
      this.config.get<AppConfig['realtime']>('realtime')!.mqttIngest.statusThrottleMs;
    if (now - last < throttleMs) return;
    this.lastStatusWrite.set(device.deviceId, now);

    try {
      await this.deviceRepo.update(
        { id: device.deviceId },
        { status: 1, lastOnlineAt: new Date() },
      );
    } catch {
      // 状态写入失败不影响遥测主流程
    }
  }
}
