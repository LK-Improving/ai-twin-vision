import * as net from 'node:net';
import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { DeviceIngestService } from './ingest.service';
import type { DeviceEntity, DeviceTelemetryEntity } from './entities';
import type { RealtimeGateway } from '../gateway/realtime.gateway';
import type { AlertService } from './alert.service';

class MiniModbusSim {
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  holding = new Uint16Array(4);

  async start(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.clients.add(socket);
        socket.on('data', (frame: Buffer) => {
          if (frame.length < 12) return;
          const txId = frame.readUInt16BE(0);
          const unitId = frame.readUInt8(6);
          const fc = frame.readUInt8(7);
          const startAddr = frame.readUInt16BE(8);
          const qty = frame.readUInt16BE(10);
          if (startAddr + qty > this.holding.length) {
            const exc = Buffer.alloc(9);
            exc.writeUInt16BE(txId, 0);
            exc.writeUInt16BE(0, 2);
            exc.writeUInt16BE(3, 4);
            exc.writeUInt8(unitId, 6);
            exc.writeUInt8(fc | 0x80, 7);
            exc.writeUInt8(0x02, 8);
            socket.write(exc);
            return;
          }
          const out = Buffer.alloc(9 + qty * 2);
          out.writeUInt16BE(txId, 0);
          out.writeUInt16BE(0, 2);
          out.writeUInt16BE(3 + qty * 2, 4);
          out.writeUInt8(unitId, 6);
          out.writeUInt8(fc, 7);
          out.writeUInt8(qty * 2, 8);
          for (let i = 0; i < qty; i += 1) {
            out.writeUInt16BE(this.holding[startAddr + i] ?? 0, 9 + i * 2);
          }
          socket.write(out);
        });
        socket.on('close', () => this.clients.delete(socket));
        socket.on('error', () => this.clients.delete(socket));
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        resolve((server.address() as net.AddressInfo).port);
      });
    });
  }

  async stop(): Promise<void> {
    this.clients.forEach((s) => s.destroy());
    this.clients.clear();
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((r) => s.close(() => r()));
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

describe('DeviceIngestService (Modbus TCP 端到端链路)', () => {
  let sim: MiniModbusSim;
  let service: DeviceIngestService | null = null;

  beforeEach(() => {
    sim = new MiniModbusSim();
    sim.holding[0] = 685; // 68.5 ℃
  });

  afterEach(async () => {
    if (service) {
      await service.onApplicationShutdown();
      service = null;
    }
    await sim.stop();
  });

  it('完成 Modbus 采数 → 遥测落库 → Socket.IO 广播 → 告警评估 → 断线离线落库 → 重连恢复 → 停机释放', async () => {
    const port = await sim.start();

    const deviceRow: Partial<DeviceEntity> = {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: 'tenant-1',
      deviceCode: 'MODBUS-SIM-01',
      deviceName: '模拟温控器',
      deviceType: 'SENSOR',
      protocol: 'MODBUS',
      connectionConfig: {
        host: '127.0.0.1',
        port,
        slaveId: 1,
        functionCode: 3,
        register: 40001,
        propertyCode: 'temperature',
        scale: 0.1,
        pollIntervalMs: 200,
      },
      status: 0,
      lastOnlineAt: null,
    };

    const telemetryInsert = jest.fn().mockResolvedValue(undefined);
    const deviceUpdate = jest.fn().mockResolvedValue(undefined);
    const broadcastTelemetry = jest.fn();
    const broadcastDeviceStatus = jest.fn();
    const alertEvaluate = jest.fn().mockResolvedValue(undefined);

    const configMock = {
      get: jest.fn().mockReturnValue({
        mqttIngest: {
          enabled: false,
          defaultBrokerUrl: 'mqtt://localhost:1883',
          clientIdPrefix: 'test',
          statusThrottleMs: 1000,
        },
        modbusIngest: {
          enabled: true,
          defaultHost: '127.0.0.1',
          defaultPort: port,
          defaultPollIntervalMs: 200,
          defaultTimeoutMs: 800,
          reconnectMinMs: 120,
          reconnectMaxMs: 400,
        },
        screenTicketTtlSec: 3600,
      }),
    } as unknown as ConfigService;

    const realtimeMock = {
      broadcastTelemetry,
      broadcastDeviceStatus,
    } as unknown as RealtimeGateway;

    const alertMock = {
      evaluate: alertEvaluate,
    } as unknown as AlertService;

    const deviceRepoMock = {
      find: jest.fn().mockResolvedValue([deviceRow]),
      update: deviceUpdate,
    } as unknown as Repository<DeviceEntity>;

    const telemetryRepoMock = {
      insert: telemetryInsert,
    } as unknown as Repository<DeviceTelemetryEntity>;

    service = new DeviceIngestService(
      configMock,
      realtimeMock,
      alertMock,
      deviceRepoMock,
      telemetryRepoMock,
    );

    await service.refresh();

    // 1. 正常采集：遥测落库 + 实时广播 + 告警评估 + 在线落库
    await waitFor(() => telemetryInsert.mock.calls.length >= 1);
    expect(telemetryInsert.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        deviceId: deviceRow.id,
        propertyCode: 'temperature',
        value: 68.5,
      }),
    ]);
    expect(broadcastTelemetry).toHaveBeenCalledWith(
      'tenant-1',
      deviceRow.id,
      expect.objectContaining({
        deviceCode: 'MODBUS-SIM-01',
        points: [expect.objectContaining({ propertyCode: 'temperature', value: 68.5 })],
      }),
    );
    expect(alertEvaluate).toHaveBeenCalledWith(
      'tenant-1',
      { id: deviceRow.id, deviceCode: 'MODBUS-SIM-01' },
      [{ propertyCode: 'temperature', value: 68.5 }],
    );
    expect(service.getLastError(deviceRow.id!)).toBeNull();

    // 2. 模拟器断线：立即广播离线 + 错误信息 + 离线落库 status: 0
    await sim.stop();
    await waitFor(() =>
      broadcastDeviceStatus.mock.calls.some(
        (call) => call[2]?.status === 0 && typeof call[2]?.error === 'string',
      ),
    );
    expect(service.getLastError(deviceRow.id!)).toBeTruthy();
    expect(deviceUpdate).toHaveBeenCalledWith({ id: deviceRow.id }, { status: 0 });

    // 3. 模拟器重启：自动重连恢复，新数值落库，错误清空
    sim.holding[0] = 742; // 74.2 ℃
    await sim.start(port);
    await waitFor(() => telemetryInsert.mock.calls.some((call) => call[0]?.[0]?.value === 74.2));
    expect(service.getLastError(deviceRow.id!)).toBeNull();

    // 4. 停机释放
    await service.onApplicationShutdown();
    const countBeforeWait = telemetryInsert.mock.calls.length;
    await new Promise((r) => setTimeout(r, 350));
    expect(telemetryInsert.mock.calls.length).toBe(countBeforeWait);
  });

  it('多点位部分成功部分越界时，异步遥测落库不应覆盖部分点位错误状态', async () => {
    const port = await sim.start();

    const deviceRow: Partial<DeviceEntity> = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: 'tenant-1',
      deviceCode: 'MODBUS-PARTIAL',
      deviceName: '部分越界设备',
      deviceType: 'SENSOR',
      protocol: 'MODBUS',
      connectionConfig: {
        host: '127.0.0.1',
        port,
        slaveId: 1,
        pollIntervalMs: 300,
        points: [
          { propertyCode: 'temperature', address: 40001, scale: 0.1 },
          { propertyCode: 'bad_reg', address: 40099, scale: 1 },
        ],
      },
      status: 0,
      lastOnlineAt: null,
    };

    // 模拟数据库异步插入延迟 60ms，验证不会覆盖同步上报的部分错误
    const telemetryInsert = jest.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });

    service = new DeviceIngestService(
      {
        get: jest.fn().mockReturnValue({
          mqttIngest: {
            enabled: false,
            defaultBrokerUrl: 'mqtt://localhost:1883',
            clientIdPrefix: 'test',
            statusThrottleMs: 1000,
          },
          modbusIngest: {
            enabled: true,
            defaultHost: '127.0.0.1',
            defaultPort: port,
            defaultPollIntervalMs: 300,
            defaultTimeoutMs: 800,
            reconnectMinMs: 120,
            reconnectMaxMs: 400,
          },
          screenTicketTtlSec: 3600,
        }),
      } as unknown as ConfigService,
      {
        broadcastTelemetry: jest.fn(),
        broadcastDeviceStatus: jest.fn(),
      } as unknown as RealtimeGateway,
      { evaluate: jest.fn().mockResolvedValue(undefined) } as unknown as AlertService,
      {
        find: jest.fn().mockResolvedValue([deviceRow]),
        update: jest.fn().mockResolvedValue(undefined),
      } as unknown as Repository<DeviceEntity>,
      { insert: telemetryInsert } as unknown as Repository<DeviceTelemetryEntity>,
    );

    await service.refresh();
    await waitFor(() => telemetryInsert.mock.calls.length >= 1);
    // 等待延迟的 insert 完成并稳定
    await new Promise((r) => setTimeout(r, 120));

    expect(service.getLastError(deviceRow.id!)).toContain('非法数据地址');
  });

  it('并发调用 refresh() 时合并补刷，不丢失后到的设备变更', async () => {
    let findCalls = 0;
    let releaseFirstFind!: () => void;
    const firstFindGate = new Promise<void>((r) => {
      releaseFirstFind = r;
    });

    const deviceRepoMock = {
      find: jest.fn().mockImplementation(async () => {
        findCalls += 1;
        if (findCalls === 1) await firstFindGate;
        return [];
      }),
      update: jest.fn().mockResolvedValue(undefined),
    } as unknown as Repository<DeviceEntity>;

    service = new DeviceIngestService(
      {
        get: jest.fn().mockReturnValue({
          mqttIngest: {
            enabled: false,
            defaultBrokerUrl: '',
            clientIdPrefix: 't',
            statusThrottleMs: 1000,
          },
          modbusIngest: {
            enabled: true,
            defaultHost: '127.0.0.1',
            defaultPort: 5020,
            defaultPollIntervalMs: 500,
            defaultTimeoutMs: 500,
            reconnectMinMs: 100,
            reconnectMaxMs: 400,
          },
          screenTicketTtlSec: 3600,
        }),
      } as unknown as ConfigService,
      {
        broadcastTelemetry: jest.fn(),
        broadcastDeviceStatus: jest.fn(),
      } as unknown as RealtimeGateway,
      { evaluate: jest.fn().mockResolvedValue(undefined) } as unknown as AlertService,
      deviceRepoMock,
      { insert: jest.fn() } as unknown as Repository<DeviceTelemetryEntity>,
    );

    const p1 = service.refresh();
    // 第一次查库挂起期间并发发起第二次 refresh()
    const p2 = service.refresh();
    releaseFirstFind();
    await Promise.all([p1, p2]);

    // 应触发两次查库（第一次 + 补刷一次），不丢失并发变更
    expect(findCalls).toBe(2);
  });
});
