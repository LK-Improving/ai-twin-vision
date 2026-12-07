import { Logger } from '@nestjs/common';
import * as net from 'node:net';
import {
  DriverWriteError,
  type DeviceSubscription,
  type DriverContext,
  type DriverWriteResult,
  type ParsedTelemetryPoint,
  type ProtocolDriver,
} from './driver';
import {
  buildReadRegistersRequest,
  buildWriteMultipleRegistersRequest,
  buildWriteSingleRegisterRequest,
  decodeReadRegistersResponse,
  decodeRegisterValue,
  decodeWriteRegisterResponse,
  encodeRegisterValue,
  extractModbusTcpFrames,
  parseModbusDeviceConfig,
  registerCountForType,
  type ModbusDefaults,
  type ModbusDeviceConfig,
  type ModbusPointMapping,
  type ModbusTcpFrame,
} from './modbus-tcp.protocol';

export interface ModbusEndpointOptions {
  host: string;
  port: number;
  defaults: ModbusDefaults;
  reconnectMinMs: number;
  reconnectMaxMs: number;
}

interface PendingRequest {
  resolve: (frame: ModbusTcpFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface BoundModbusDevice {
  subscription: DeviceSubscription;
  config: ModbusDeviceConfig;
  nextPollAt: number;
}

/**
 * Modbus TCP 只读轮询驱动（阶段五首个切片）。
 *
 * 特点：
 * - 一个驱动实例对应一个 `host:port` TCP 端点，可顺序轮询挂载其上的多个从站设备与点位；
 * - 严格只读（仅 FC03/FC04）；
 * - 内置指数退避断线重连（reconnectMinMs → reconnectMaxMs），建连失败不阻断服务；
 * - 异常、断线、超时实时上报 onError 与 onStatus(device, false, errorMessage)；
 * - stop() 幂等彻底清理 socket、定时器与挂起请求，无句柄泄漏。
 */
export class ModbusTcpDriver implements ProtocolDriver {
  readonly protocol = 'MODBUS';
  private readonly logger = new Logger(ModbusTcpDriver.name);

  private socket: net.Socket | null = null;
  private connected = false;
  private stopped = false;
  private recvBuffer: Buffer = Buffer.alloc(0);
  private txSeq = 0;
  private pending = new Map<number, PendingRequest>();

  private devices: BoundModbusDevice[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private polling = false;

  constructor(
    private readonly endpoint: ModbusEndpointOptions,
    private readonly context: DriverContext,
  ) {}

  get endpointKey(): string {
    return `${this.endpoint.host}:${this.endpoint.port}`;
  }

  async start(subscriptions: DeviceSubscription[]): Promise<void> {
    if (subscriptions.length === 0) return;
    this.stopped = false;
    this.devices = [];

    for (const sub of subscriptions) {
      try {
        const config = parseModbusDeviceConfig(sub.config, this.endpoint.defaults);
        this.devices.push({ subscription: sub, config, nextPollAt: 0 });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.context.onError(`modbus:config:${sub.deviceCode}`, error);
        this.context.onStatus(sub, false, error.message);
      }
    }

    if (this.devices.length === 0) return;
    this.connect();
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.socket && !this.pollTimer && !this.reconnectTimer) {
      return;
    }
    this.stopped = true;
    this.clearTimers();
    this.rejectAllPending(new Error('Modbus 驱动已停止'));
    this.destroySocket();
    this.recvBuffer = Buffer.alloc(0);
    this.logger.log(`Modbus TCP 连接已停止：${this.endpointKey}`);
  }

  /** 受控写入保持寄存器（仅允许显式声明 writable: true 且为 FC03 的点位，支持 FC06/FC16 并回读确认） */
  async writeProperty(
    device: DeviceSubscription,
    propertyCode: string,
    value: number | boolean,
    timeoutMs?: number,
  ): Promise<DriverWriteResult> {
    const bound = this.devices.find((d) => d.subscription.deviceId === device.deviceId);
    const point = bound?.config.points.find((p) => p.propertyCode === propertyCode);
    if (!bound || !point) {
      throw new DriverWriteError(
        `Modbus 设备 ${device.deviceCode} 未配置点位 ${propertyCode}`,
        'NOT_ALLOWED',
        'POINT_NOT_FOUND',
      );
    }
    if (!point.writable) {
      throw new DriverWriteError(
        `Modbus 点位 ${propertyCode} 未开启 writable，默认禁止写入`,
        'NOT_ALLOWED',
        'POINT_READ_ONLY',
      );
    }
    if (point.functionCode !== 3) {
      throw new DriverWriteError(
        `Modbus 点位 ${propertyCode} 为只读输入寄存器（FC04），不支持写入`,
        'NOT_ALLOWED',
        'INPUT_REGISTER_READ_ONLY',
      );
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new DriverWriteError(
        `Modbus 保持寄存器点位 ${propertyCode} 仅接受有限数值，不允许写入 ${typeof value}`,
        'NOT_ALLOWED',
        'VALUE_INVALID',
      );
    }
    const numericValue = value;
    if (point.min !== undefined && numericValue < point.min) {
      throw new DriverWriteError(
        `Modbus 点位 ${propertyCode} 写入值 ${numericValue} 低于下限 ${point.min}`,
        'NOT_ALLOWED',
        'OUT_OF_RANGE',
      );
    }
    if (point.max !== undefined && numericValue > point.max) {
      throw new DriverWriteError(
        `Modbus 点位 ${propertyCode} 写入值 ${numericValue} 超过上限 ${point.max}`,
        'NOT_ALLOWED',
        'OUT_OF_RANGE',
      );
    }

    let registerBytes: Buffer;
    try {
      registerBytes = encodeRegisterValue(numericValue, point.dataType, point.scale, point.offset);
    } catch (err) {
      throw new DriverWriteError(
        err instanceof Error ? err.message : String(err),
        'NOT_ALLOWED',
        'ENCODE_INVALID',
      );
    }

    const effectiveTimeout = Math.max(300, timeoutMs ?? bound.config.timeoutMs);
    const txId = this.nextTransactionId();
    const isSingle = registerBytes.length === 2;
    const fc = isSingle ? 6 : 16;
    const packet = isSingle
      ? buildWriteSingleRegisterRequest(txId, bound.config.unitId, point.address, registerBytes)
      : buildWriteMultipleRegistersRequest(txId, bound.config.unitId, point.address, registerBytes);

    let frame: ModbusTcpFrame;
    try {
      frame = await this.sendRequest(txId, packet, effectiveTimeout, '写入');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = msg.includes('超时');
      throw new DriverWriteError(
        msg,
        isTimeout ? 'TIMEOUT' : 'FAILED',
        isTimeout ? 'TIMEOUT' : 'IO_ERROR',
      );
    }

    try {
      decodeWriteRegisterResponse(
        frame,
        fc,
        point.address,
        isSingle ? registerBytes.readUInt16BE(0) : registerBytes.length / 2,
        bound.config.unitId,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const codeMatch = /code=(0x[0-9a-f]+)/i.exec(msg);
      throw new DriverWriteError(
        msg,
        codeMatch?.[1] === '0x01' ? 'NOT_ALLOWED' : 'FAILED',
        codeMatch?.[1] ?? `FC${fc}_ERROR`,
      );
    }

    let actualValue: number | null = null;
    try {
      actualValue = await this.readPoint(bound.config.unitId, point, effectiveTimeout);
    } catch {
      // 写响应已确认，回读失败时置 null，不以目标值冒充回读值
      actualValue = null;
    }

    return {
      receiptCode: `FC${String(fc).padStart(2, '0')}`,
      receiptMessage:
        actualValue !== null
          ? `Modbus 寄存器写入成功并已回读确认（FC${String(fc).padStart(2, '0')}，addr=${point.address}）`
          : `Modbus 寄存器写入已确认（FC${String(fc).padStart(2, '0')}，addr=${point.address}，未完成回读）`,
      actualValue,
    };
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearReconnectTimer();
    this.destroySocket();

    const socket = new net.Socket();
    this.socket = socket;
    socket.setNoDelay(true);

    const connectTimeout = Math.max(
      ...this.devices.map((d) => d.config.timeoutMs),
      this.endpoint.defaults.defaultTimeoutMs,
    );
    socket.setTimeout(connectTimeout);

    socket.on('connect', () => {
      if (this.stopped || this.socket !== socket) return;
      socket.setTimeout(0);
      this.connected = true;
      this.reconnectAttempts = 0;
      this.recvBuffer = Buffer.alloc(0);
      // 重连后重置每台设备的下次轮询时间，立即触发首轮采数
      this.devices.forEach((d) => {
        d.nextPollAt = 0;
      });
      this.logger.log(
        `Modbus TCP 已连接 ${this.endpointKey}（挂载 ${this.devices.length} 台设备）`,
      );
      void this.pollOnceAndSchedule();
    });

    socket.on('data', (chunk: Buffer) => {
      if (this.stopped || this.socket !== socket) return;
      this.handleIncomingData(chunk);
    });

    socket.on('timeout', () => {
      if (this.stopped || this.socket !== socket) return;
      const err = new Error(`Modbus TCP 连接超时（${this.endpointKey}）`);
      this.handleDisconnect(err);
    });

    socket.on('error', (err: Error) => {
      if (this.stopped || this.socket !== socket) return;
      this.handleDisconnect(
        new Error(`Modbus TCP 连接异常（${this.endpointKey}）：${err.message}`),
      );
    });

    socket.on('close', () => {
      if (this.stopped || this.socket !== socket) return;
      this.handleDisconnect(new Error(`Modbus TCP 连接已断开（${this.endpointKey}）`));
    });

    socket.connect(this.endpoint.port, this.endpoint.host);
  }

  private handleIncomingData(chunk: Buffer): void {
    this.recvBuffer =
      this.recvBuffer.length === 0 ? chunk : Buffer.concat([this.recvBuffer, chunk]);

    let extracted: ReturnType<typeof extractModbusTcpFrames>;
    try {
      extracted = extractModbusTcpFrames(this.recvBuffer);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.recvBuffer = Buffer.alloc(0);
      this.handleDisconnect(error);
      return;
    }

    this.recvBuffer = extracted.remaining;
    for (const frame of extracted.frames) {
      const req = this.pending.get(frame.transactionId);
      if (!req) continue;
      this.pending.delete(frame.transactionId);
      clearTimeout(req.timer);
      req.resolve(frame);
    }
  }

  private async pollOnceAndSchedule(): Promise<void> {
    if (this.stopped || !this.connected || this.polling) return;
    this.polling = true;
    try {
      const now = Date.now();
      for (const dev of this.devices) {
        if (this.stopped || !this.connected) break;
        if (now < dev.nextPollAt) continue;
        await this.pollDevice(dev);
        dev.nextPollAt = Date.now() + dev.config.pollIntervalMs;
      }
    } finally {
      this.polling = false;
      if (!this.stopped && this.connected && this.devices.length > 0) {
        const now = Date.now();
        const nextDue = Math.min(...this.devices.map((d) => d.nextPollAt));
        const delay = Math.max(50, nextDue - now);
        this.clearPollTimer();
        this.pollTimer = setTimeout(() => {
          void this.pollOnceAndSchedule();
        }, delay);
        this.pollTimer.unref?.();
      }
    }
  }

  private async pollDevice(dev: BoundModbusDevice): Promise<void> {
    const points: ParsedTelemetryPoint[] = [];
    const errors: string[] = [];

    for (const mapping of dev.config.points) {
      if (this.stopped || !this.connected) return;
      try {
        const value = await this.readPoint(dev.config.unitId, mapping, dev.config.timeoutMs);
        if (this.stopped || !this.connected) return;
        points.push({
          propertyCode: mapping.propertyCode,
          value,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        // 停机或断线引发的 reject 由 stop()/handleDisconnect 统一处理，不作为点位异常上报
        if (this.stopped || !this.connected) return;
        const error = err instanceof Error ? err : new Error(String(err));
        errors.push(`${mapping.propertyCode}: ${error.message}`);
        this.context.onError(`modbus:read:${dev.subscription.deviceCode}`, error);
      }
    }

    if (this.stopped || !this.connected) return;

    if (points.length > 0) {
      this.context.onMessage(
        dev.subscription,
        `modbus://${this.endpointKey}/unit/${dev.config.unitId}`,
        points,
      );
      if (errors.length > 0) {
        // 部分点位成功、部分点位异常：保留遥测同时透出异常摘要
        this.context.onStatus(dev.subscription, true, errors.join('；'));
      } else {
        this.context.onStatus(dev.subscription, true, null);
      }
    } else if (errors.length > 0) {
      this.context.onStatus(dev.subscription, false, errors.join('；'));
    }
  }

  private async readPoint(
    unitId: number,
    mapping: ModbusPointMapping,
    timeoutMs: number,
  ): Promise<number> {
    const quantity = registerCountForType(mapping.dataType);
    const txId = this.nextTransactionId();
    const packet = buildReadRegistersRequest(
      txId,
      unitId,
      mapping.functionCode,
      mapping.address,
      quantity,
    );

    const frame = await this.sendRequest(txId, packet, timeoutMs);
    const regBytes = decodeReadRegistersResponse(frame, mapping.functionCode, quantity, unitId);
    return decodeRegisterValue(regBytes, mapping.dataType, mapping.scale, mapping.offset);
  }

  private sendRequest(
    txId: number,
    packet: Buffer,
    timeoutMs: number,
    actionLabel: '读取' | '写入' = '读取',
  ): Promise<ModbusTcpFrame> {
    return new Promise<ModbusTcpFrame>((resolve, reject) => {
      if (!this.socket || !this.connected || this.stopped) {
        reject(new Error(`Modbus TCP 未连接（${this.endpointKey}）`));
        return;
      }

      const timer = setTimeout(() => {
        this.pending.delete(txId);
        reject(new Error(`Modbus ${actionLabel}超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(txId, { resolve, reject, timer });

      this.socket.write(packet, (err) => {
        if (!err) return;
        const req = this.pending.get(txId);
        if (req) {
          this.pending.delete(txId);
          clearTimeout(req.timer);
          req.reject(new Error(`Modbus 发送失败：${err.message}`));
        }
      });
    });
  }

  private handleDisconnect(error: Error): void {
    const wasActive = this.connected || this.socket !== null;
    this.connected = false;
    this.clearPollTimer();
    this.rejectAllPending(error);
    this.destroySocket();
    this.recvBuffer = Buffer.alloc(0);

    if (wasActive && !this.stopped) {
      this.context.onError(`modbus:${this.endpointKey}`, error);
      this.devices.forEach((dev) => {
        this.context.onStatus(dev.subscription, false, error.message);
      });
      this.context.onStatusAll?.(false, error.message);
      this.scheduleReconnect();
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
      `Modbus TCP ${this.endpointKey} 将在 ${delay}ms 后进行第 ${this.reconnectAttempts} 次重连`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private nextTransactionId(): number {
    this.txSeq = (this.txSeq + 1) & 0xffff;
    if (this.txSeq === 0) this.txSeq = 1;
    return this.txSeq;
  }

  private rejectAllPending(error: Error): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(error);
    }
    this.pending.clear();
  }

  private destroySocket(): void {
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    if (!sock) return;
    sock.removeAllListeners();
    sock.destroy();
  }

  private clearPollTimer(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearPollTimer();
    this.clearReconnectTimer();
  }
}
