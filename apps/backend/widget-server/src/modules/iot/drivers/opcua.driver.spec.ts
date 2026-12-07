import type { OPCUAServer } from 'node-opcua-server';
import type { Variant } from 'node-opcua-client';
import { coerceOpcUaWriteValue, parseOpcUaDeviceConfig, type OpcUaDefaults } from './opcua.config';
import { OpcUaDriver } from './opcua.driver';
import { MqttDriver } from './mqtt.driver';
import { DriverWriteError, type DeviceSubscription, type DriverContext } from './driver';

const hostRequire = (
  process as NodeJS.Process & {
    getBuiltinModule: (id: string) => { createRequire: (file: string) => NodeRequire };
  }
)
  .getBuiltinModule('node:module')
  .createRequire(__filename);
const nativeImport = <T>(specifier: string): Promise<T> =>
  Promise.resolve(hostRequire(specifier) as T);

const DEFAULTS: OpcUaDefaults = {
  defaultEndpointUrl: 'opc.tcp://127.0.0.1:4840/UA/DigitalTwinSim',
  defaultSamplingIntervalMs: 300,
  defaultTimeoutMs: 4_000,
};

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

describe('OPC-UA 配置解析与校验', () => {
  it('支持多点位与单点平铺写法，writable 默认 false', () => {
    const flat = parseOpcUaDeviceConfig(
      {
        endpointUrl: 'opc.tcp://127.0.0.1:4840/UA/Test',
        nodeId: 'ns=1;s=Device1.Temperature',
        propertyCode: 'temperature',
        samplingInterval: 500,
      },
      DEFAULTS,
    );
    expect(flat.endpointUrl).toBe('opc.tcp://127.0.0.1:4840/UA/Test');
    expect(flat.samplingIntervalMs).toBe(500);
    expect(flat.points).toEqual([
      {
        propertyCode: 'temperature',
        nodeId: 'ns=1;s=Device1.Temperature',
        dataType: 'Double',
        writable: false,
        min: undefined,
        max: undefined,
      },
    ]);

    const multi = parseOpcUaDeviceConfig(
      {
        points: [
          { propertyCode: 'temp', nodeId: 'ns=1;s=T', dataType: 'Double' },
          {
            propertyCode: 'valve',
            nodeId: 'ns=1;s=V',
            dataType: 'Boolean',
            writable: true,
          },
        ],
      },
      DEFAULTS,
    );
    expect(multi.points[0].writable).toBe(false);
    expect(multi.points[1].writable).toBe(true);
    expect(multi.points[1].dataType).toBe('Boolean');
  });

  it('拒绝非法端点地址、非法 NodeId、重复属性与非法上下限', () => {
    expect(() =>
      parseOpcUaDeviceConfig(
        { endpointUrl: 'http://127.0.0.1:4840', nodeId: 'ns=1;s=A' },
        DEFAULTS,
      ),
    ).toThrow('opc.tcp://');
    expect(() => parseOpcUaDeviceConfig({ nodeId: 'bad-node-id' }, DEFAULTS)).toThrow('NodeId');
    expect(() =>
      parseOpcUaDeviceConfig(
        {
          points: [
            { propertyCode: 'dup', nodeId: 'ns=1;s=A' },
            { propertyCode: 'dup', nodeId: 'ns=1;s=B' },
          ],
        },
        DEFAULTS,
      ),
    ).toThrow('重复');
    expect(() =>
      parseOpcUaDeviceConfig({ nodeId: 'ns=1;s=A', min: 100, max: 10 }, DEFAULTS),
    ).toThrow('上下限');
  });

  it('coerceOpcUaWriteValue 校验整数、布尔与上下限', () => {
    const intPoint = {
      propertyCode: 'fan_speed',
      nodeId: 'ns=1;s=Fan',
      dataType: 'Int32' as const,
      writable: true,
      min: 0,
      max: 3000,
    };
    expect(coerceOpcUaWriteValue(intPoint, 1500)).toBe(1500);
    expect(() => coerceOpcUaWriteValue(intPoint, 12.5)).toThrow('整数');
    expect(() => coerceOpcUaWriteValue(intPoint, 3500)).toThrow('上限');

    const boolPoint = {
      propertyCode: 'valve',
      nodeId: 'ns=1;s=Valve',
      dataType: 'Boolean' as const,
      writable: true,
    };
    expect(coerceOpcUaWriteValue(boolPoint, true)).toBe(true);
    expect(coerceOpcUaWriteValue(boolPoint, 0)).toBe(false);
    expect(() => coerceOpcUaWriteValue(boolPoint, 2)).toThrow('Boolean');

    // #6 兼容 02_seed.sql ENV-003 的 endpoint 键名
    const seedCfg = parseOpcUaDeviceConfig(
      { endpoint: 'opc.tcp://192.168.1.50:4840', nodeId: 'ns=2;s=Env' },
      DEFAULTS,
    );
    expect(seedCfg.endpointUrl).toBe('opc.tcp://192.168.1.50:4840');

    // #10c Float 单精度溢出拒绝
    const floatPoint = {
      propertyCode: 'ratio',
      nodeId: 'ns=1;s=Ratio',
      dataType: 'Float' as const,
      writable: true,
    };
    expect(() => coerceOpcUaWriteValue(floatPoint, 1e39)).toThrow('Float32');
  });

  it('回归 #7：MqttDriver 拦截空数组白名单与通配符 commandTopic，PUBACK 不伪造 actualValue', async () => {
    const driver = new MqttDriver(
      { url: 'mqtt://127.0.0.1:1883', clientIdPrefix: 'test' },
      { onMessage: jest.fn(), onStatus: jest.fn(), onError: jest.fn() },
    );
    const publish = jest.fn(
      (_t: string, _p: string, _o: unknown, cb: (err?: Error | null) => void) => cb(null),
    );
    (driver as unknown as { client: unknown }).client = { connected: true, publish };

    const baseSub: DeviceSubscription = {
      tenantId: 't-1',
      deviceId: 'd-1',
      deviceCode: 'MQTT-1',
      topic: 'device/MQTT-1/telemetry',
    };

    // 空数组白名单必须拒绝一切写操作
    await expect(
      driver.writeProperty(
        { ...baseSub, config: { commandTopic: 'device/MQTT-1/cmd', writablePoints: [] } },
        'temp',
        20,
      ),
    ).rejects.toMatchObject({ kind: 'NOT_ALLOWED', receiptCode: 'POINT_READ_ONLY' });

    // 通配符 commandTopic 必须拒绝
    await expect(
      driver.writeProperty({ ...baseSub, config: { commandTopic: 'device/+/cmd' } }, 'temp', 20),
    ).rejects.toMatchObject({ kind: 'NOT_ALLOWED', receiptCode: 'INVALID_COMMAND_TOPIC' });

    // 正常发布返回 PUBACK 且 actualValue 为 null
    const receipt = await driver.writeProperty(
      { ...baseSub, config: { commandTopic: 'device/MQTT-1/cmd', writablePoints: ['temp'] } },
      'temp',
      20,
    );
    expect(receipt.receiptCode).toBe('PUBACK');
    expect(receipt.actualValue).toBeNull();
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe('OpcUaDriver 真实 OPC-UA 服务端读写与断线重连集成测试', () => {
  jest.setTimeout(25_000);

  let server: OPCUAServer | null = null;
  let driver: OpcUaDriver | null = null;

  afterEach(async () => {
    if (driver) {
      await driver.stop().catch(() => undefined);
      driver = null;
    }
    if (server) {
      await server.shutdown(200).catch(() => undefined);
      server = null;
    }
  });

  async function startTestOpcUaServer(port = 0): Promise<{
    server: OPCUAServer;
    endpointUrl: string;
    state: { temperature: number; targetTemperature: number; valveOpen: boolean };
  }> {
    const [{ OPCUAServer: OpcUaServerCtor }, { DataType, StatusCodes, Variant: VariantCtor }] =
      await Promise.all([
        nativeImport<typeof import('node-opcua-server')>('node-opcua-server'),
        nativeImport<typeof import('node-opcua-client')>('node-opcua-client'),
      ]);
    const state = { temperature: 66.4, targetTemperature: 65.0, valveOpen: true };
    const srv = new OpcUaServerCtor({
      port,
      hostname: '127.0.0.1',
      resourcePath: '/UA/TestSim',
      allowAnonymous: true,
    });
    await srv.initialize();
    const addressSpace = srv.engine.addressSpace!;
    const ns = addressSpace.getOwnNamespace();
    const folder = ns.addObject({
      organizedBy: addressSpace.rootFolder.objects,
      browseName: 'Device1',
    });

    ns.addVariable({
      componentOf: folder,
      nodeId: 'ns=1;s=Device1.Temperature',
      browseName: 'Temperature',
      dataType: 'Double',
      accessLevel: 'CurrentRead',
      userAccessLevel: 'CurrentRead',
      value: {
        get: () => new VariantCtor({ dataType: DataType.Double, value: state.temperature }),
      },
    });

    ns.addVariable({
      componentOf: folder,
      nodeId: 'ns=1;s=Device1.TargetTemperature',
      browseName: 'TargetTemperature',
      dataType: 'Double',
      accessLevel: 'CurrentRead | CurrentWrite',
      userAccessLevel: 'CurrentRead | CurrentWrite',
      value: {
        get: () => new VariantCtor({ dataType: DataType.Double, value: state.targetTemperature }),
        set: (variant: Variant) => {
          const v = Number(variant.value);
          if (v < 0 || v > 150) return StatusCodes.BadOutOfRange;
          state.targetTemperature = v;
          return StatusCodes.Good;
        },
      },
    });

    ns.addVariable({
      componentOf: folder,
      nodeId: 'ns=1;s=Device1.ValveOpen',
      browseName: 'ValveOpen',
      dataType: 'Boolean',
      accessLevel: 'CurrentRead | CurrentWrite',
      userAccessLevel: 'CurrentRead | CurrentWrite',
      value: {
        get: () => new VariantCtor({ dataType: DataType.Boolean, value: state.valveOpen }),
        set: (variant: Variant) => {
          state.valveOpen = Boolean(variant.value);
          return StatusCodes.Good;
        },
      },
    });

    await srv.start();
    return { server: srv, endpointUrl: srv.getEndpointUrl(), state };
  }

  it('完成首值采集、数值/布尔受控写入回读、只读拦截与服务端 BadNotWritable / BadOutOfRange 透传', async () => {
    const started = await startTestOpcUaServer(0);
    server = started.server;

    const received = new Map<string, number>();
    const statuses: Array<{ online: boolean; error?: string | null }> = [];
    const context: DriverContext = {
      onMessage: (_dev, _topic, points) => {
        for (const pt of points) received.set(pt.propertyCode, pt.value);
      },
      onStatus: (_dev, online, errorMessage) => {
        statuses.push({ online, error: errorMessage });
      },
      onError: () => undefined,
    };

    const sub: DeviceSubscription = {
      tenantId: 'tenant-1',
      deviceId: 'dev-opcua-1',
      deviceCode: 'OPCUA-001',
      topic: started.endpointUrl,
      config: {
        endpointUrl: started.endpointUrl,
        samplingIntervalMs: 250,
        points: [
          {
            propertyCode: 'temperature',
            nodeId: 'ns=1;s=Device1.Temperature',
            dataType: 'Double',
            writable: false,
          },
          {
            // 客户端故意放开 writable，验证 OPC-UA 服务端 AccessLevel 只读拦截（BadNotWritable）
            propertyCode: 'temperature_server_ro',
            nodeId: 'ns=1;s=Device1.Temperature',
            dataType: 'Double',
            writable: true,
          },
          {
            propertyCode: 'target_temperature',
            nodeId: 'ns=1;s=Device1.TargetTemperature',
            dataType: 'Double',
            writable: true,
            min: 0,
            max: 200,
          },
          {
            propertyCode: 'valve_open',
            nodeId: 'ns=1;s=Device1.ValveOpen',
            dataType: 'Boolean',
            writable: true,
          },
        ],
      },
    };

    driver = new OpcUaDriver(
      {
        endpointUrl: started.endpointUrl,
        defaults: DEFAULTS,
        reconnectMinMs: 200,
        reconnectMaxMs: 1_000,
      },
      context,
    );

    await driver.start([sub]);
    await waitUntil(
      () =>
        received.get('temperature') === 66.4 &&
        received.get('target_temperature') === 65 &&
        received.get('valve_open') === 1,
    );
    expect(statuses.some((s) => s.online && s.error === null)).toBe(true);

    // 1) 受控写入数值点并回读确认
    const numReceipt = await driver.writeProperty(sub, 'target_temperature', 82.5);
    expect(numReceipt.receiptCode).toBe('Good');
    expect(numReceipt.actualValue).toBe(82.5);
    expect(started.state.targetTemperature).toBe(82.5);

    // 2) 受控写入布尔点并回读确认
    const boolReceipt = await driver.writeProperty(sub, 'valve_open', false);
    expect(boolReceipt.receiptCode).toBe('Good');
    expect(boolReceipt.actualValue).toBe(false);
    expect(started.state.valveOpen).toBe(false);

    // 3) 点位配置为只读时在驱动本地直接拒绝
    await expect(driver.writeProperty(sub, 'temperature', 50)).rejects.toMatchObject({
      name: 'DriverWriteError',
      kind: 'NOT_ALLOWED',
      receiptCode: 'POINT_READ_ONLY',
    } satisfies Partial<DriverWriteError>);

    // 4) 服务端 AccessLevel 为 CurrentRead 时透传 BadNotWritable
    await expect(driver.writeProperty(sub, 'temperature_server_ro', 50)).rejects.toMatchObject({
      name: 'DriverWriteError',
      kind: 'NOT_ALLOWED',
      receiptCode: 'BadNotWritable',
    } satisfies Partial<DriverWriteError>);

    // 5) 服务端范围拒绝（>150）透传 BadOutOfRange
    await expect(driver.writeProperty(sub, 'target_temperature', 180)).rejects.toMatchObject({
      name: 'DriverWriteError',
      kind: 'FAILED',
      receiptCode: 'BadOutOfRange',
    } satisfies Partial<DriverWriteError>);

    // 6) 服务端断开后立即上报离线状态
    await server.shutdown(200);
    server = null;
    await waitUntil(() => statuses.some((s) => !s.online));
    await driver.stop();
  });
});
