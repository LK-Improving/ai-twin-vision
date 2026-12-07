import { ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { OPCUAServer } from 'node-opcua-server';
import type { Variant } from 'node-opcua-client';
import { BizCode, Permissions, RealtimeServerEvent } from '@dt/shared-types';
import { RealtimeGateway } from '../gateway/realtime.gateway';
import { DeviceCommandQueryDto, SendDeviceCommandDto } from './dto/device.dto';

const hostRequire = (
  process as NodeJS.Process & {
    getBuiltinModule: (id: string) => { createRequire: (file: string) => NodeRequire };
  }
)
  .getBuiltinModule('node:module')
  .createRequire(__filename);
const nativeImport = <T>(specifier: string): Promise<T> =>
  Promise.resolve(hostRequire(specifier) as T);
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { OPERATION_LOG_KEY } from '../../common/decorators/operation-log.decorator';
import { DeviceController } from './device.controller';
import { DeviceCommandService } from './device-command.service';
import { DeviceIngestService } from './ingest.service';
import { DriverWriteError } from './drivers/driver';
import type { DeviceCommandEntity, DeviceEntity } from './entities';

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

describe('阶段 6.3：受控设备写控制（权限 / 审计 / 回执）与 OPC-UA 端到端链路', () => {
  jest.setTimeout(25_000);

  let server: OPCUAServer | null = null;
  let ingestService: DeviceIngestService | null = null;

  afterEach(async () => {
    if (ingestService) {
      await ingestService.onApplicationShutdown().catch(() => undefined);
      ingestService = null;
    }
    if (server) {
      await server.shutdown(200).catch(() => undefined);
      server = null;
    }
  });

  it('DeviceController.sendCommand 强制声明 device:control 细粒度权限与 @OperationLog 审计', () => {
    const reflector = new Reflector();
    const perms = reflector.get<string[]>(PERMISSIONS_KEY, DeviceController.prototype.sendCommand);
    const opLog = reflector.get<{ module: string; action: string }>(
      OPERATION_LOG_KEY,
      DeviceController.prototype.sendCommand,
    );
    expect(perms).toEqual([Permissions.DEVICE_CONTROL]);
    expect(opLog).toEqual({ module: '设备控制', action: '下发写指令' });
  });

  it('通过 DeviceCommandService → DeviceIngestService → 真实 OPC-UA Server 完成写控制、审计落库与回执广播', async () => {
    const [{ OPCUAServer: OpcUaServerCtor }, { DataType, StatusCodes, Variant: VariantCtor }] =
      await Promise.all([
        nativeImport<typeof import('node-opcua-server')>('node-opcua-server'),
        nativeImport<typeof import('node-opcua-client')>('node-opcua-client'),
      ]);
    const state = { temperature: 62.0, targetTemperature: 65.0 };
    server = new OpcUaServerCtor({
      port: 0,
      hostname: '127.0.0.1',
      resourcePath: '/UA/ControlE2E',
      allowAnonymous: true,
    });
    await server.initialize();
    const ns = server.engine.addressSpace!.getOwnNamespace();
    const folder = ns.addObject({
      organizedBy: server.engine.addressSpace!.rootFolder.objects,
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
          state.targetTemperature = Number(variant.value);
          return StatusCodes.Good;
        },
      },
    });
    await server.start();
    const endpointUrl = server.getEndpointUrl();

    const device: DeviceEntity = {
      id: '550e8400-e29b-41d4-a716-446655440001',
      tenantId: '10000000-0000-4000-8000-000000000001',
      deviceCode: 'OPC-CTRL-01',
      deviceName: '温控机组-1',
      deviceType: 'THERMOSTAT',
      protocol: 'OPC-UA',
      connectionConfig: {
        endpointUrl,
        samplingIntervalMs: 250,
        points: [
          {
            propertyCode: 'temperature',
            nodeId: 'ns=1;s=Device1.Temperature',
            dataType: 'Double',
            writable: false,
          },
          {
            propertyCode: 'target_temperature',
            nodeId: 'ns=1;s=Device1.TargetTemperature',
            dataType: 'Double',
            writable: true,
            min: 0,
            max: 150,
          },
        ],
      },
      status: 0,
      lastOnlineAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    };

    const telemetryRows: Array<{ propertyCode: string; value: number }> = [];
    const savedCommands: DeviceCommandEntity[] = [];
    let cmdSeq = 0;

    const configMock = {
      get: jest.fn(() => ({
        mqttIngest: {
          enabled: false,
          defaultBrokerUrl: 'mqtt://127.0.0.1:1883',
          clientIdPrefix: 'dt-test',
          statusThrottleMs: 30_000,
        },
        modbusIngest: {
          enabled: false,
          defaultHost: '127.0.0.1',
          defaultPort: 5020,
          defaultPollIntervalMs: 2000,
          defaultTimeoutMs: 3000,
          reconnectMinMs: 1000,
          reconnectMaxMs: 15000,
        },
        opcuaIngest: {
          enabled: true,
          defaultEndpointUrl: endpointUrl,
          defaultSamplingIntervalMs: 250,
          defaultTimeoutMs: 4000,
          reconnectMinMs: 200,
          reconnectMaxMs: 1000,
        },
      })),
    };

    const realtimeMock = {
      broadcastTelemetry: jest.fn(),
      broadcastDeviceStatus: jest.fn(),
      broadcastDeviceCommandReceipt: jest.fn(),
    };
    const alertMock = { evaluate: jest.fn().mockResolvedValue(undefined) };

    const deviceRepoMock = {
      find: jest.fn().mockResolvedValue([device]),
      findOne: jest.fn(async ({ where }: { where: { id: string; tenantId: string } }) =>
        where.id === device.id && where.tenantId === device.tenantId ? device : null,
      ),
      update: jest.fn().mockResolvedValue(undefined),
    };

    const propertyRepoMock = {
      findOne: jest.fn(async ({ where }: { where: { deviceId: string; propertyCode: string } }) =>
        where.propertyCode === 'target_temperature' ? { minValue: '10', maxValue: '120' } : null,
      ),
    };

    const telemetryRepoMock = {
      insert: jest.fn(async (rows: Array<{ propertyCode: string; value: number }>) => {
        telemetryRows.push(...rows);
      }),
      createQueryBuilder: jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({ value: 65.0 }),
      })),
    };

    const commandRepoMock = {
      create: jest.fn((data: Partial<DeviceCommandEntity>) => ({
        id: `cmd-${++cmdSeq}`,
        ...data,
      })),
      save: jest.fn(async (entity: DeviceCommandEntity) => {
        const idx = savedCommands.findIndex((c) => c.id === entity.id);
        if (idx >= 0) savedCommands[idx] = { ...entity };
        else savedCommands.push({ ...entity });
        return entity;
      }),
      createQueryBuilder: jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn(async () => [savedCommands, savedCommands.length]),
      })),
    };

    ingestService = new DeviceIngestService(
      configMock as never,
      realtimeMock as never,
      alertMock as never,
      deviceRepoMock as never,
      telemetryRepoMock as never,
    );
    await ingestService.refresh();
    await waitUntil(() => telemetryRows.some((r) => r.propertyCode === 'temperature'));

    const commandService = new DeviceCommandService(
      deviceRepoMock as never,
      propertyRepoMock as never,
      telemetryRepoMock as never,
      commandRepoMock as never,
      ingestService,
      realtimeMock as never,
    );

    const operator = {
      userId: '40000000-0000-4000-8000-000000000001',
      username: 'admin',
      clientIp: '10.0.0.8',
    };

    // 1) 正常受控写指令 → ACKED + 回读值 + 审计 + 回执广播 + 遥测更新
    const receipt = await commandService.sendCommand(
      device.tenantId,
      device.id,
      { propertyCode: 'target_temperature', value: 78.5, reason: '产线提温工单#102' },
      operator,
    );
    expect(receipt).toMatchObject({
      deviceId: device.id,
      propertyCode: 'target_temperature',
      previousValue: 65,
      targetValue: 78.5,
      actualValue: 78.5,
      status: 'ACKED',
      receiptCode: 'Good',
      reason: '产线提温工单#102',
      operatorName: 'admin',
      clientIp: '10.0.0.8',
    });
    expect(state.targetTemperature).toBe(78.5);
    expect(realtimeMock.broadcastDeviceCommandReceipt).toHaveBeenCalledWith(
      device.tenantId,
      device.id,
      expect.objectContaining({ status: 'ACKED', receiptCode: 'Good', actualValue: 78.5 }),
    );
    expect(
      telemetryRows.some((r) => r.propertyCode === 'target_temperature' && r.value === 78.5),
    ).toBe(true);

    // 2) 超出物模型上限（120）→ 拦截并落库 REJECTED 审计 + 抛 40013
    await expect(
      commandService.sendCommand(
        device.tenantId,
        device.id,
        { propertyCode: 'target_temperature', value: 135 },
        operator,
      ),
    ).rejects.toMatchObject({ bizCode: BizCode.DEVICE_WRITE_NOT_ALLOWED });
    expect(savedCommands.at(-1)?.status).toBe('REJECTED');
    expect(savedCommands.at(-1)?.receiptCode).toBe('OUT_OF_RANGE');

    // 3) 只读点位写入 → 拦截并落库 REJECTED 审计 + 抛 40013
    await expect(
      commandService.sendCommand(
        device.tenantId,
        device.id,
        { propertyCode: 'temperature', value: 42 },
        operator,
      ),
    ).rejects.toMatchObject({ bizCode: BizCode.DEVICE_WRITE_NOT_ALLOWED });
    expect(savedCommands.at(-1)?.status).toBe('REJECTED');
    expect(savedCommands.at(-1)?.receiptCode).toBe('POINT_READ_ONLY');

    // 4) 跨租户隔离 → 抛 40010 (DEVICE_NOT_FOUND)
    await expect(
      commandService.sendCommand(
        '99999999-0000-4000-8000-000000000001',
        device.id,
        { propertyCode: 'target_temperature', value: 70 },
        operator,
      ),
    ).rejects.toMatchObject({ bizCode: BizCode.DEVICE_NOT_FOUND });

    // 5) 审计流水查询返回完整历史（3 条：1 ACKED + 2 REJECTED）
    const history = await commandService.listCommands(device.tenantId, device.id, {
      page: 1,
      limit: 20,
    });
    expect(history.total).toBe(3);
    expect(history.dataList.map((item) => item.status)).toEqual(['ACKED', 'REJECTED', 'REJECTED']);
  });

  it('驱动超时或协议不支持时正确分类为 TIMEOUT(40015) / REJECTED(40013)', async () => {
    const httpDevice = {
      id: '550e8400-e29b-41d4-a716-446655440002',
      tenantId: 'tenant-1',
      deviceCode: 'HTTP-01',
      protocol: 'HTTP',
    } as DeviceEntity;

    const saved: DeviceCommandEntity[] = [];
    const realtimeMock = { broadcastDeviceCommandReceipt: jest.fn() };
    const ingestMock = {
      writeProperty: jest
        .fn()
        .mockRejectedValueOnce(
          new DriverWriteError('协议 HTTP 不支持', 'NOT_ALLOWED', 'PROTOCOL_UNSUPPORTED'),
        )
        .mockRejectedValueOnce(new DriverWriteError('写入超时', 'TIMEOUT', 'TIMEOUT')),
    };

    const service = new DeviceCommandService(
      { findOne: jest.fn().mockResolvedValue(httpDevice) } as never,
      { findOne: jest.fn().mockResolvedValue(null) } as never,
      {
        createQueryBuilder: jest.fn(() => ({
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null),
        })),
      } as never,
      {
        create: jest.fn((d: Partial<DeviceCommandEntity>) => ({
          id: `c-${saved.length + 1}`,
          ...d,
        })),
        save: jest.fn(async (e: DeviceCommandEntity) => {
          const i = saved.findIndex((x) => x.id === e.id);
          if (i >= 0) saved[i] = { ...e };
          else saved.push({ ...e });
          return e;
        }),
      } as never,
      ingestMock as never,
      realtimeMock as never,
    );

    const op = { userId: 'u-1', username: 'admin' };
    await expect(
      service.sendCommand('tenant-1', httpDevice.id, { propertyCode: 'p', value: 1 }, op),
    ).rejects.toMatchObject({ bizCode: BizCode.DEVICE_WRITE_NOT_ALLOWED });
    expect(saved.at(-1)?.status).toBe('REJECTED');

    await expect(
      service.sendCommand('tenant-1', httpDevice.id, { propertyCode: 'p', value: 1 }, op),
    ).rejects.toMatchObject({ bizCode: BizCode.DEVICE_COMMAND_TIMEOUT });
    expect(saved.at(-1)?.status).toBe('TIMEOUT');
  });

  it('回归 #1/#4/#5/#7/#8：公开大屏隔离控制回执、物模型拦布尔绕过、DTO 校验生效、写后落库失败不误判 FAILED、不伪造 actualValue', async () => {
    // 1) #1 公开大屏票据连接不加入 deviceCommandRoom，收不到 device:command-receipt
    const gateway = new RealtimeGateway(
      {} as never,
      { get: jest.fn() } as never,
      { handleDisconnect: jest.fn().mockResolvedValue([]) } as never,
    );
    const emitted: Array<{ room: string; event: string }> = [];
    (gateway as unknown as { server: unknown }).server = {
      to: (room: string) => ({
        emit: (event: string) => emitted.push({ room, event }),
      }),
    };
    const screenRooms: string[] = [];
    const userRooms: string[] = [];
    gateway.handleSubscribe(
      {
        data: {
          user: { tenantId: 't-1' },
          screen: { sceneId: 'scene-1' },
        },
        join: (room: string) => screenRooms.push(room),
      } as never,
      { deviceIds: ['dev-1'] },
    );
    gateway.handleSubscribe(
      {
        data: { user: { tenantId: 't-1' } },
        join: (room: string) => userRooms.push(room),
      } as never,
      { deviceIds: ['dev-1'] },
    );
    gateway.broadcastDeviceCommandReceipt('t-1', 'dev-1', { status: 'ACKED' });
    expect(screenRooms).toContain('t:t-1:device:dev-1');
    expect(screenRooms).not.toContain('t:t-1:device-cmd:dev-1');
    expect(userRooms).toContain('t:t-1:device-cmd:dev-1');
    expect(emitted).toEqual([
      { room: 't:t-1:device-cmd:dev-1', event: RealtimeServerEvent.DEVICE_COMMAND_RECEIPT },
    ]);

    // 2) #5 全局 ValidationPipe 对 DeviceCommandQueryDto 与 SendDeviceCommandDto 生效
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    await expect(
      pipe.transform(
        { status: 'INVALID_STATUS', page: '-1' },
        { type: 'query', metatype: DeviceCommandQueryDto },
      ),
    ).rejects.toThrow();
    const cleanQuery = (await pipe.transform(
      { status: 'ACKED', page: '2', limit: '10', extra: 'strip' },
      { type: 'query', metatype: DeviceCommandQueryDto },
    )) as Record<string, unknown>;
    expect(cleanQuery).toMatchObject({ status: 'ACKED', page: 2, limit: 10 });
    expect(cleanQuery.extra).toBeUndefined();
    await expect(
      pipe.transform(
        { propertyCode: '   ', value: 12 },
        { type: 'body', metatype: SendDeviceCommandDto },
      ),
    ).rejects.toThrow();

    // 3) #4 数值物模型拒绝布尔绕过 + #7/#8 写后落库异常不覆写为 FAILED 且不伪造 actualValue
    const modbusDevice = {
      id: '550e8400-e29b-41d4-a716-446655440009',
      tenantId: 't-1',
      deviceCode: 'MB-01',
      protocol: 'MODBUS',
    } as DeviceEntity;
    const savedRows: DeviceCommandEntity[] = [];
    let saveCalls = 0;
    const cmdService = new DeviceCommandService(
      { findOne: jest.fn().mockResolvedValue(modbusDevice) } as never,
      {
        findOne: jest.fn(async ({ where }: { where: { propertyCode: string } }) =>
          where.propertyCode === 'speed'
            ? { propertyType: 'NUMBER', minValue: '10', maxValue: '120' }
            : null,
        ),
      } as never,
      {
        createQueryBuilder: jest.fn(() => ({
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null),
        })),
      } as never,
      {
        create: jest.fn((d: Partial<DeviceCommandEntity>) => ({
          id: `c-${savedRows.length + 1}`,
          ...d,
        })),
        save: jest.fn(async (e: DeviceCommandEntity) => {
          saveCalls += 1;
          // 模拟写控制成功后的第二次 save（ACKED 落库）发生 DB 故障
          if (e.status === 'ACKED' && saveCalls >= 3) {
            throw new Error('DB transient error');
          }
          savedRows.push({ ...e });
          return e;
        }),
      } as never,
      {
        writeProperty: jest.fn().mockResolvedValue({
          receiptCode: 'PUBACK',
          receiptMessage: '已发布（未回读）',
          actualValue: null,
        }),
      } as never,
      { broadcastDeviceCommandReceipt: jest.fn() } as never,
    );

    const op = { userId: 'u-1', username: 'admin' };
    await expect(
      cmdService.sendCommand('t-1', modbusDevice.id, { propertyCode: 'speed', value: true }, op),
    ).rejects.toMatchObject({ bizCode: BizCode.DEVICE_WRITE_NOT_ALLOWED });
    expect(savedRows.at(-1)?.receiptCode).toBe('TYPE_MISMATCH');

    const acked = await cmdService.sendCommand(
      't-1',
      modbusDevice.id,
      { propertyCode: 'mode', value: 3 },
      op,
    );
    expect(acked.status).toBe('ACKED');
    expect(acked.actualValue).toBeNull();
  });
});
