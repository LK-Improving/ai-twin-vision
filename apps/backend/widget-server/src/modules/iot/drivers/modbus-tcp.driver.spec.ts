import * as net from 'node:net';
import { ModbusTcpDriver } from './modbus-tcp.driver';
import type { DeviceSubscription, DriverContext, ParsedTelemetryPoint } from './driver';

/** 测试专用轻量 Modbus TCP 模拟器（可自由启停以模拟断线重连） */
class TestModbusServer {
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  holding = new Uint16Array(8);
  input = new Uint16Array(8);
  requestCount = 0;

  constructor(private readonly unitId = 1) {}

  async start(port = 0): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.clients.add(socket);
        let buf: Buffer = Buffer.alloc(0);

        socket.on('data', (chunk: Buffer) => {
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          while (buf.length >= 7) {
            const len = buf.readUInt16BE(4);
            const total = 6 + len;
            if (buf.length < total) break;
            const frame = buf.subarray(0, total);
            buf = buf.subarray(total);
            this.requestCount += 1;
            const resp = this.handleFrame(frame);
            if (resp) socket.write(resp);
          }
        });

        socket.on('close', () => this.clients.delete(socket));
        socket.on('error', () => this.clients.delete(socket));
      });

      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        const addr = server.address() as net.AddressInfo;
        resolve(addr.port);
      });
    });
  }

  async stop(): Promise<void> {
    for (const sock of this.clients) {
      sock.destroy();
    }
    this.clients.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handleFrame(frame: Buffer): Buffer {
    const txId = frame.readUInt16BE(0);
    const unitId = frame.readUInt8(6);
    const fc = frame.readUInt8(7);
    const startAddr = frame.readUInt16BE(8);
    const qty = frame.readUInt16BE(10);

    if (unitId !== this.unitId) {
      return this.exceptionFrame(txId, unitId, fc, 0x0b);
    }
    if (fc !== 3 && fc !== 4) {
      return this.exceptionFrame(txId, unitId, fc, 0x01);
    }
    const table = fc === 3 ? this.holding : this.input;
    if (startAddr + qty > table.length) {
      return this.exceptionFrame(txId, unitId, fc, 0x02);
    }

    const byteCount = qty * 2;
    const out = Buffer.alloc(9 + byteCount);
    out.writeUInt16BE(txId, 0);
    out.writeUInt16BE(0, 2);
    out.writeUInt16BE(3 + byteCount, 4);
    out.writeUInt8(unitId, 6);
    out.writeUInt8(fc, 7);
    out.writeUInt8(byteCount, 8);
    for (let i = 0; i < qty; i += 1) {
      out.writeUInt16BE(table[startAddr + i], 9 + i * 2);
    }
    return out;
  }

  private exceptionFrame(txId: number, unitId: number, fc: number, code: number): Buffer {
    const out = Buffer.alloc(9);
    out.writeUInt16BE(txId, 0);
    out.writeUInt16BE(0, 2);
    out.writeUInt16BE(3, 4);
    out.writeUInt8(unitId, 6);
    out.writeUInt8(fc | 0x80, 7);
    out.writeUInt8(code, 8);
    return out;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

describe('ModbusTcpDriver 真实 TCP 集成测试', () => {
  let sim: TestModbusServer;
  let driver: ModbusTcpDriver | null = null;

  beforeEach(() => {
    sim = new TestModbusServer(1);
    sim.holding[0] = 652; // 65.2 ℃
    sim.input[0] = 2205; // 220.5 V
  });

  afterEach(async () => {
    if (driver) {
      await driver.stop();
      driver = null;
    }
    await sim.stop();
  });

  it('正常连接并按点位映射采集 FC03/FC04 数值点，stop() 后停止轮询并释放资源', async () => {
    const port = await sim.start();
    const received: ParsedTelemetryPoint[][] = [];
    const statuses: Array<{ online: boolean; error?: string | null }> = [];

    const context: DriverContext = {
      onMessage: (_dev, _topic, points) => received.push(points),
      onStatus: (_dev, online, error) => statuses.push({ online, error }),
      onError: () => undefined,
    };

    driver = new ModbusTcpDriver(
      {
        host: '127.0.0.1',
        port,
        defaults: {
          defaultHost: '127.0.0.1',
          defaultPort: port,
          defaultPollIntervalMs: 250,
          defaultTimeoutMs: 1000,
        },
        reconnectMinMs: 100,
        reconnectMaxMs: 500,
      },
      context,
    );

    const sub: DeviceSubscription = {
      tenantId: 't-1',
      deviceId: 'dev-1',
      deviceCode: 'MODBUS-001',
      topic: `modbus://127.0.0.1:${port}`,
      config: {
        host: '127.0.0.1',
        port,
        slaveId: 1,
        pollIntervalMs: 250,
        points: [
          { propertyCode: 'temperature', address: 40001, scale: 0.1 },
          { propertyCode: 'voltage', address: 30001, scale: 0.1 },
        ],
      },
    };

    await driver.start([sub]);
    await waitFor(() => received.length >= 1);

    expect(received[0]).toEqual([
      expect.objectContaining({ propertyCode: 'temperature', value: 65.2 }),
      expect.objectContaining({ propertyCode: 'voltage', value: 220.5 }),
    ]);
    expect(statuses.some((s) => s.online && !s.error)).toBe(true);

    // 验证 stop() 彻底释放：停止后请求计数不再增长
    await driver.stop();
    const countAfterStop = sim.requestCount;
    await new Promise((r) => setTimeout(r, 400));
    expect(sim.requestCount).toBe(countAfterStop);
  });

  it('寄存器越界返回 Modbus 异常码 0x02 时正确上报错误状态', async () => {
    const port = await sim.start();
    const errors: string[] = [];
    const statuses: Array<{ online: boolean; error?: string | null }> = [];

    driver = new ModbusTcpDriver(
      {
        host: '127.0.0.1',
        port,
        defaults: {
          defaultHost: '127.0.0.1',
          defaultPort: port,
          defaultPollIntervalMs: 250,
          defaultTimeoutMs: 1000,
        },
        reconnectMinMs: 100,
        reconnectMaxMs: 500,
      },
      {
        onMessage: () => undefined,
        onStatus: (_dev, online, error) => statuses.push({ online, error }),
        onError: (_src, err) => errors.push(err.message),
      },
    );

    await driver.start([
      {
        tenantId: 't-1',
        deviceId: 'dev-err',
        deviceCode: 'MODBUS-ERR',
        topic: `modbus://127.0.0.1:${port}`,
        config: {
          host: '127.0.0.1',
          port,
          slaveId: 1,
          register: 40099, // 越界地址（模拟器仅 8 个寄存器）
          propertyCode: 'bad_point',
          pollIntervalMs: 250,
        },
      },
    ]);

    await waitFor(() => statuses.some((s) => !s.online && Boolean(s.error)));
    expect(errors.some((e) => e.includes('非法数据地址'))).toBe(true);
    expect(statuses.some((s) => !s.online && s.error?.includes('非法数据地址'))).toBe(true);
  });

  it('模拟器断线后上报离线错误，重启模拟器后自动重连并恢复采数', async () => {
    const port = await sim.start();
    const values: number[] = [];
    const statuses: Array<{ online: boolean; error?: string | null }> = [];

    driver = new ModbusTcpDriver(
      {
        host: '127.0.0.1',
        port,
        defaults: {
          defaultHost: '127.0.0.1',
          defaultPort: port,
          defaultPollIntervalMs: 200,
          defaultTimeoutMs: 800,
        },
        reconnectMinMs: 120,
        reconnectMaxMs: 400,
      },
      {
        onMessage: (_dev, _topic, points) => {
          values.push(...points.map((p) => p.value));
        },
        onStatus: (_dev, online, error) => statuses.push({ online, error }),
        onError: () => undefined,
      },
    );

    await driver.start([
      {
        tenantId: 't-1',
        deviceId: 'dev-reconn',
        deviceCode: 'MODBUS-RECONN',
        topic: `modbus://127.0.0.1:${port}`,
        config: {
          host: '127.0.0.1',
          port,
          slaveId: 1,
          register: 40001,
          propertyCode: 'temperature',
          scale: 0.1,
          pollIntervalMs: 200,
        },
      },
    ]);

    // 1. 首次正常采数
    await waitFor(() => values.includes(65.2));

    // 2. 强行停止模拟器，模拟断线
    await sim.stop();
    await waitFor(() => statuses.some((s) => !s.online && Boolean(s.error)));

    // 3. 修改寄存器值并在同一端口重启模拟器，验证自动重连恢复
    sim.holding[0] = 789; // 78.9 ℃
    await sim.start(port);
    await waitFor(() => values.includes(78.9), 5000);

    const lastStatus = statuses[statuses.length - 1];
    expect(lastStatus.online).toBe(true);
    expect(lastStatus.error).toBeNull();
  });

  it('在轮询进行中调用 stop() 不应上报「Modbus 驱动已停止」伪错误', async () => {
    const port = await sim.start();
    const errors: string[] = [];
    const statuses: Array<{ online: boolean; error?: string | null }> = [];
    let gotFirst = false;

    driver = new ModbusTcpDriver(
      {
        host: '127.0.0.1',
        port,
        defaults: {
          defaultHost: '127.0.0.1',
          defaultPort: port,
          defaultPollIntervalMs: 200,
          defaultTimeoutMs: 1000,
        },
        reconnectMinMs: 100,
        reconnectMaxMs: 500,
      },
      {
        onMessage: () => {
          gotFirst = true;
        },
        onStatus: (_dev, online, error) => statuses.push({ online, error }),
        onError: (_src, err) => errors.push(err.message),
      },
    );

    await driver.start([
      {
        tenantId: 't-1',
        deviceId: 'dev-stop',
        deviceCode: 'MODBUS-STOP',
        topic: `modbus://127.0.0.1:${port}`,
        config: {
          host: '127.0.0.1',
          port,
          slaveId: 1,
          register: 40001,
          propertyCode: 'temperature',
          pollIntervalMs: 200,
        },
      },
    ]);

    await waitFor(() => gotFirst);
    await driver.stop();
    await new Promise((r) => setTimeout(r, 150));

    expect(errors.some((e) => e.includes('已停止'))).toBe(false);
    expect(statuses.some((s) => s.error?.includes('已停止'))).toBe(false);
  });

  it('同端点挂载多台不同 pollIntervalMs 的设备时，各自按独立周期轮询', async () => {
    const port = await sim.start();
    let fastCount = 0;
    let slowCount = 0;

    driver = new ModbusTcpDriver(
      {
        host: '127.0.0.1',
        port,
        defaults: {
          defaultHost: '127.0.0.1',
          defaultPort: port,
          defaultPollIntervalMs: 200,
          defaultTimeoutMs: 1000,
        },
        reconnectMinMs: 100,
        reconnectMaxMs: 500,
      },
      {
        onMessage: (dev) => {
          if (dev.deviceId === 'dev-fast') fastCount += 1;
          if (dev.deviceId === 'dev-slow') slowCount += 1;
        },
        onStatus: () => undefined,
        onError: () => undefined,
      },
    );

    await driver.start([
      {
        tenantId: 't-1',
        deviceId: 'dev-fast',
        deviceCode: 'MODBUS-FAST',
        topic: `modbus://127.0.0.1:${port}`,
        config: {
          host: '127.0.0.1',
          port,
          slaveId: 1,
          register: 40001,
          propertyCode: 't',
          pollIntervalMs: 200,
        },
      },
      {
        tenantId: 't-1',
        deviceId: 'dev-slow',
        deviceCode: 'MODBUS-SLOW',
        topic: `modbus://127.0.0.1:${port}`,
        config: {
          host: '127.0.0.1',
          port,
          slaveId: 1,
          register: 40001,
          propertyCode: 't',
          pollIntervalMs: 2000,
        },
      },
    ]);

    await waitFor(() => fastCount >= 3, 2500);
    expect(slowCount).toBe(1);
  });
});
