#!/usr/bin/env node
/**
 * 本地 OPC-UA 设备模拟器（阶段 6.3）。
 *
 * 用法：
 *   pnpm iot:sim:opcua
 *   pnpm --filter @dt/widget-server exec node ../../../scripts/opcua-simulator.mjs --host 127.0.0.1 --port 4840 --interval 1000
 *
 * 暴露节点（Namespace 1，端点默认 opc.tcp://127.0.0.1:4840/UA/DigitalTwinSim）：
 *   只读遥测节点（AccessLevel: CurrentRead，写入返回 BadNotWritable）：
 *     - ns=1;s=Device1.Temperature       (Double，向 TargetTemperature 平滑收敛并叠加微幅波动)
 *     - ns=1;s=Device1.Pressure          (Double，只读压力 kPa)
 *     - ns=1;s=Device1.PowerKw           (Double，只读功率 kW)
 *   读写控制节点（AccessLevel: CurrentRead | CurrentWrite）：
 *     - ns=1;s=Device1.TargetTemperature (Double，目标温度设定值，初始 65.0，范围 0..150)
 *     - ns=1;s=Device1.ValveOpen         (Boolean，阀门开关，初始 true)
 *     - ns=1;s=Device1.FanSpeed          (Int32，风机转速 RPM，初始 1200，范围 0..3000)
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const widgetServerRequire = createRequire(
  new URL('../apps/backend/widget-server/package.json', import.meta.url),
);
// 使用原生异步 ESM import() 加载 node-opcua，不依赖 require(esm) 开关
const [{ OPCUAServer }, { DataType, StatusCodes, Variant }] = await Promise.all([
  import(pathToFileURL(widgetServerRequire.resolve('node-opcua-server')).href),
  import(pathToFileURL(widgetServerRequire.resolve('node-opcua-client')).href),
]);

function parseArgs(argv) {
  const args = {
    host: '127.0.0.1',
    port: 4840,
    intervalMs: 1000,
    resourcePath: '/UA/DigitalTwinSim',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--host' && val) {
      args.host = val;
      i += 1;
    } else if (key === '--port' && val) {
      const p = Number(val);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) args.port = p;
      else console.warn(`[opcua-sim] 无效端口 "${val}"，回退默认 ${args.port}`);
      i += 1;
    } else if (key === '--interval' && val) {
      const ms = Number(val);
      if (Number.isFinite(ms) && ms >= 200) args.intervalMs = Math.round(ms);
      else console.warn(`[opcua-sim] 无效刷新周期 "${val}"，回退默认 ${args.intervalMs}ms`);
      i += 1;
    } else if (key === '--path' && val) {
      args.resourcePath = val.startsWith('/') ? val : `/${val}`;
      i += 1;
    }
  }
  return args;
}

const opts = parseArgs(process.argv.slice(2));

const state = {
  temperature: 65.0,
  pressure: 101.3,
  powerKw: 128.5,
  targetTemperature: 65.0,
  valveOpen: true,
  fanSpeed: 1200,
};

let tick = 0;
function stepSimulation() {
  tick += 1;
  // 实际温度缓慢向目标设定温度逼近，并受阀门和风机转速微调
  const cooling = state.valveOpen ? (state.fanSpeed / 3000) * 1.2 : -0.8;
  const delta = (state.targetTemperature - state.temperature) * 0.25;
  state.temperature = Number(
    (state.temperature + delta + Math.sin(tick * 0.3) * 0.6 - cooling * 0.1).toFixed(2),
  );
  state.pressure = Number(
    (101.3 + (state.valveOpen ? -1.5 : 3.2) + Math.cos(tick * 0.25) * 0.8).toFixed(2),
  );
  state.powerKw = Number(
    (90 + (state.fanSpeed / 3000) * 65 + Math.sin(tick * 0.2) * 2.5).toFixed(2),
  );
}

async function main() {
  const server = new OPCUAServer({
    port: opts.port,
    hostname: opts.host,
    resourcePath: opts.resourcePath,
    allowAnonymous: true,
    buildInfo: {
      productName: 'DigitalTwinOpcUaSimulator',
      buildNumber: '6.3.0',
      buildDate: new Date(),
    },
  });

  await server.initialize();

  const addressSpace = server.engine.addressSpace;
  const namespace = addressSpace.getOwnNamespace();
  const deviceFolder = namespace.addObject({
    organizedBy: addressSpace.rootFolder.objects,
    browseName: 'Device1',
  });

  // 只读遥测节点（未提供 set 且 userAccessLevel/accessLevel 仅 CurrentRead）
  namespace.addVariable({
    componentOf: deviceFolder,
    nodeId: 'ns=1;s=Device1.Temperature',
    browseName: 'Temperature',
    dataType: 'Double',
    minimumSamplingInterval: 200,
    accessLevel: 'CurrentRead',
    userAccessLevel: 'CurrentRead',
    value: {
      get: () => new Variant({ dataType: DataType.Double, value: state.temperature }),
    },
  });

  namespace.addVariable({
    componentOf: deviceFolder,
    nodeId: 'ns=1;s=Device1.Pressure',
    browseName: 'Pressure',
    dataType: 'Double',
    minimumSamplingInterval: 200,
    accessLevel: 'CurrentRead',
    userAccessLevel: 'CurrentRead',
    value: {
      get: () => new Variant({ dataType: DataType.Double, value: state.pressure }),
    },
  });

  namespace.addVariable({
    componentOf: deviceFolder,
    nodeId: 'ns=1;s=Device1.PowerKw',
    browseName: 'PowerKw',
    dataType: 'Double',
    minimumSamplingInterval: 200,
    accessLevel: 'CurrentRead',
    userAccessLevel: 'CurrentRead',
    value: {
      get: () => new Variant({ dataType: DataType.Double, value: state.powerKw }),
    },
  });

  // 读写控制节点
  namespace.addVariable({
    componentOf: deviceFolder,
    nodeId: 'ns=1;s=Device1.TargetTemperature',
    browseName: 'TargetTemperature',
    dataType: 'Double',
    minimumSamplingInterval: 200,
    accessLevel: 'CurrentRead | CurrentWrite',
    userAccessLevel: 'CurrentRead | CurrentWrite',
    value: {
      get: () => new Variant({ dataType: DataType.Double, value: state.targetTemperature }),
      set: (variant) => {
        const next = Number(variant.value);
        if (!Number.isFinite(next) || next < 0 || next > 150) {
          return StatusCodes.BadOutOfRange;
        }
        state.targetTemperature = Number(next.toFixed(2));
        console.log(`[opcua-sim] TargetTemperature 已更新为 ${state.targetTemperature}`);
        return StatusCodes.Good;
      },
    },
  });

  namespace.addVariable({
    componentOf: deviceFolder,
    nodeId: 'ns=1;s=Device1.ValveOpen',
    browseName: 'ValveOpen',
    dataType: 'Boolean',
    minimumSamplingInterval: 200,
    accessLevel: 'CurrentRead | CurrentWrite',
    userAccessLevel: 'CurrentRead | CurrentWrite',
    value: {
      get: () => new Variant({ dataType: DataType.Boolean, value: state.valveOpen }),
      set: (variant) => {
        state.valveOpen = Boolean(variant.value);
        console.log(`[opcua-sim] ValveOpen 已更新为 ${state.valveOpen}`);
        return StatusCodes.Good;
      },
    },
  });

  namespace.addVariable({
    componentOf: deviceFolder,
    nodeId: 'ns=1;s=Device1.FanSpeed',
    browseName: 'FanSpeed',
    dataType: 'Int32',
    minimumSamplingInterval: 200,
    accessLevel: 'CurrentRead | CurrentWrite',
    userAccessLevel: 'CurrentRead | CurrentWrite',
    value: {
      get: () => new Variant({ dataType: DataType.Int32, value: state.fanSpeed }),
      set: (variant) => {
        const next = Number(variant.value);
        if (!Number.isInteger(next) || next < 0 || next > 3000) {
          return StatusCodes.BadOutOfRange;
        }
        state.fanSpeed = next;
        console.log(`[opcua-sim] FanSpeed 已更新为 ${state.fanSpeed}`);
        return StatusCodes.Good;
      },
    },
  });

  await server.start();
  const endpointUrl = server.getEndpointUrl();
  console.log(`[opcua-sim] OPC-UA 模拟器已启动：${endpointUrl}`);
  console.log(
    '[opcua-sim] 只读节点：ns=1;s=Device1.Temperature, ns=1;s=Device1.Pressure, ns=1;s=Device1.PowerKw',
  );
  console.log(
    '[opcua-sim] 读写节点：ns=1;s=Device1.TargetTemperature, ns=1;s=Device1.ValveOpen, ns=1;s=Device1.FanSpeed',
  );

  const timer = setInterval(stepSimulation, opts.intervalMs);
  timer.unref?.();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    console.log('\n[opcua-sim] 正在关闭 OPC-UA 模拟器...');
    await server.shutdown(500).catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[opcua-sim] 启动失败：', err);
  process.exit(1);
});
