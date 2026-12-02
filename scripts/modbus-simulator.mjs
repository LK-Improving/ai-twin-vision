#!/usr/bin/env node
/**
 * 本地 Modbus TCP 只读设备模拟器（阶段五首个切片）。
 *
 * 用法：
 *   pnpm iot:sim:modbus
 *   node scripts/modbus-simulator.mjs --host 127.0.0.1 --port 5020 --unit-id 1 --interval 1500
 *
 * 寄存器映射（Unit ID 默认 1）：
 *   FC03 保持寄存器：
 *     - 地址 0 (Modicon 40001): temperature × 10（uint16，初始 650 = 65.0 ℃，按正弦微幅波动）
 *     - 地址 1 (Modicon 40002): load        × 10（uint16，初始 720 = 72.0 %）
 *     - 地址 2..3 (40003..40004): power_kw  （float32 BE，初始 128.5 kW）
 *   FC04 输入寄存器：
 *     - 地址 0 (Modicon 30001): voltage     × 10（uint16，初始 2200 = 220.0 V）
 *     - 地址 1 (Modicon 30002): current     × 10（uint16，初始 156 = 15.6 A）
 *
 * 严格只读：收到写功能码（如 FC05/FC06/FC15/FC16）返回异常码 0x01（非法功能码）。
 */
import net from 'node:net';

function parseArgs(argv) {
  const args = {
    host: '127.0.0.1',
    port: 5020,
    unitId: 1,
    intervalMs: 1500,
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
      else console.warn(`[modbus-sim] 无效端口 "${val}"，回退默认 ${args.port}`);
      i += 1;
    } else if (key === '--unit-id' && val) {
      const u = Number(val);
      if (Number.isInteger(u) && u >= 0 && u <= 255) args.unitId = u;
      else console.warn(`[modbus-sim] 无效 unitId "${val}"，回退默认 ${args.unitId}`);
      i += 1;
    } else if (key === '--interval' && val) {
      const ms = Number(val);
      if (Number.isFinite(ms) && ms >= 200) args.intervalMs = Math.round(ms);
      else console.warn(`[modbus-sim] 无效刷新周期 "${val}"，回退默认 ${args.intervalMs}ms`);
      i += 1;
    }
  }
  return args;
}

const opts = parseArgs(process.argv.slice(2));

/** 保持寄存器（FC03）与输入寄存器（FC04），各 16 个 16-bit 寄存器 */
const holdingRegisters = new Uint16Array(16);
const inputRegisters = new Uint16Array(16);

function writeFloat32BE(target, startAddr, value) {
  const buf = Buffer.alloc(4);
  buf.writeFloatBE(value, 0);
  target[startAddr] = buf.readUInt16BE(0);
  target[startAddr + 1] = buf.readUInt16BE(2);
}

let tick = 0;
function updateSimulatedValues() {
  tick += 1;
  const temp = 65.0 + Math.sin(tick * 0.35) * 8.5; // 56.5 ~ 73.5 ℃
  const load = 72.0 + Math.cos(tick * 0.25) * 12.0; // 60.0 ~ 84.0 %
  const powerKw = 128.5 + Math.sin(tick * 0.2) * 15.0; // 113.5 ~ 143.5 kW
  const voltage = 220.0 + Math.sin(tick * 0.5) * 2.5; // 217.5 ~ 222.5 V
  const current = 15.6 + Math.cos(tick * 0.4) * 1.8; // 13.8 ~ 17.4 A

  holdingRegisters[0] = Math.round(temp * 10);
  holdingRegisters[1] = Math.round(load * 10);
  writeFloat32BE(holdingRegisters, 2, powerKw);

  inputRegisters[0] = Math.round(voltage * 10);
  inputRegisters[1] = Math.round(current * 10);
}

updateSimulatedValues();

function buildExceptionFrame(txId, unitId, functionCode, exceptionCode) {
  const buf = Buffer.alloc(9);
  buf.writeUInt16BE(txId, 0);
  buf.writeUInt16BE(0x0000, 2);
  buf.writeUInt16BE(3, 4);
  buf.writeUInt8(unitId, 6);
  buf.writeUInt8(functionCode | 0x80, 7);
  buf.writeUInt8(exceptionCode, 8);
  return buf;
}

function buildReadResponseFrame(txId, unitId, functionCode, registers, startAddr, quantity) {
  const byteCount = quantity * 2;
  const buf = Buffer.alloc(9 + byteCount);
  buf.writeUInt16BE(txId, 0);
  buf.writeUInt16BE(0x0000, 2);
  buf.writeUInt16BE(3 + byteCount, 4);
  buf.writeUInt8(unitId, 6);
  buf.writeUInt8(functionCode, 7);
  buf.writeUInt8(byteCount, 8);
  for (let i = 0; i < quantity; i += 1) {
    buf.writeUInt16BE(registers[startAddr + i], 9 + i * 2);
  }
  return buf;
}

function handleModbusFrame(frame) {
  const txId = frame.readUInt16BE(0);
  const protocolId = frame.readUInt16BE(2);
  const unitId = frame.readUInt8(6);
  const functionCode = frame.readUInt8(7);

  if (protocolId !== 0) return null;
  // Unit ID 不匹配时返回 0x0b（目标从站未响应）；允许 0（广播/默认）与 255（TCP 缺省）
  if (unitId !== opts.unitId && unitId !== 0 && unitId !== 255) {
    return buildExceptionFrame(txId, unitId, functionCode, 0x0b);
  }

  if (functionCode !== 3 && functionCode !== 4) {
    return buildExceptionFrame(txId, unitId, functionCode, 0x01);
  }

  if (frame.length < 12) {
    return buildExceptionFrame(txId, unitId, functionCode, 0x03);
  }

  const startAddr = frame.readUInt16BE(8);
  const quantity = frame.readUInt16BE(10);
  const table = functionCode === 3 ? holdingRegisters : inputRegisters;

  if (quantity < 1 || quantity > 125) {
    return buildExceptionFrame(txId, unitId, functionCode, 0x03);
  }
  if (startAddr + quantity > table.length) {
    return buildExceptionFrame(txId, unitId, functionCode, 0x02);
  }

  return buildReadResponseFrame(txId, unitId, functionCode, table, startAddr, quantity);
}

const clients = new Set();

const server = net.createServer((socket) => {
  clients.add(socket);
  let buf = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    while (buf.length >= 7) {
      const protocolId = buf.readUInt16BE(2);
      const length = buf.readUInt16BE(4);
      // 校验 MBAP 头合法性：protocolId 必须为 0，length 至少含 unitId(1)+fc(1)=2，上限 260
      if (protocolId !== 0 || length < 2 || length > 260) {
        console.warn(
          `[modbus-sim] 收到非法 MBAP 帧头（protocolId=${protocolId}, length=${length}），断开连接`,
        );
        buf = Buffer.alloc(0);
        socket.destroy();
        return;
      }
      const totalLen = 6 + length;
      if (buf.length < totalLen) break;
      const frame = buf.subarray(0, totalLen);
      buf = buf.subarray(totalLen);
      const resp = handleModbusFrame(frame);
      if (resp) socket.write(resp);
    }
  });

  socket.on('close', () => {
    clients.delete(socket);
  });

  socket.on('error', () => {
    clients.delete(socket);
  });
});

const timer = setInterval(updateSimulatedValues, opts.intervalMs);

server.listen(opts.port, opts.host, () => {
  console.log(
    `[modbus-sim] Modbus TCP 只读模拟器已启动：${opts.host}:${opts.port}（unitId=${opts.unitId}）`,
  );
  console.log('[modbus-sim] 点位映射：');
  console.log('  - FC03 addr 0 (40001) -> temperature (uint16, scale=0.1, ℃)');
  console.log('  - FC03 addr 1 (40002) -> load        (uint16, scale=0.1, %)');
  console.log('  - FC03 addr 2 (40003) -> power_kw    (float32, scale=1, kW)');
  console.log('  - FC04 addr 0 (30001) -> voltage     (uint16, scale=0.1, V)');
  console.log('  - FC04 addr 1 (30002) -> current     (uint16, scale=0.1, A)');
  console.log('[modbus-sim] 按 Ctrl+C 停止（可用于测试平台断线检测与重启后自动重连）。');
});

function shutdown() {
  clearInterval(timer);
  for (const sock of clients) {
    sock.destroy();
  }
  clients.clear();
  server.close(() => {
    console.log('[modbus-sim] 模拟器已停止');
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
