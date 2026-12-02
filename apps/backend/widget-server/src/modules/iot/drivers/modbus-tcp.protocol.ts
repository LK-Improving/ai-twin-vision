/**
 * Modbus TCP 只读协议编解码与点位映射（阶段五首个切片）。
 *
 * 设计原则：
 * - 零外部原生依赖：基于 Node.js Buffer 实现标准 Modbus TCP MBAP + PDU 编解码；
 * - 严格只读边界：仅允许功能码 FC03（保持寄存器）与 FC04（输入寄存器），拒绝任何写功能码；
 * - 兼容两种地址写法：0-based 协议地址（0..65535）与 Modicon 5 位地址（40001/30001）。
 */

export type ModbusReadFunctionCode = 3 | 4;

export type ModbusDataType = 'uint16' | 'int16' | 'uint32' | 'int32' | 'float32';

/** 单个只读点位映射配置 */
export interface ModbusPointMapping {
  propertyCode: string;
  functionCode: ModbusReadFunctionCode;
  /** 归一化后的 0-based 寄存器地址（0..65535） */
  address: number;
  dataType: ModbusDataType;
  /** 线性缩放系数，默认 1 */
  scale: number;
  /** 线性偏移量，默认 0 */
  offset: number;
}

/** 单台 Modbus TCP 设备的完整轮询配置 */
export interface ModbusDeviceConfig {
  host: string;
  port: number;
  unitId: number;
  pollIntervalMs: number;
  timeoutMs: number;
  points: ModbusPointMapping[];
}

export interface ModbusDefaults {
  defaultHost: string;
  defaultPort: number;
  defaultPollIntervalMs: number;
  defaultTimeoutMs: number;
}

/** 解帧后的 Modbus TCP 响应帧 */
export interface ModbusTcpFrame {
  transactionId: number;
  protocolId: number;
  unitId: number;
  functionCode: number;
  pdu: Buffer;
}

/** 常见 Modbus 异常码说明 */
export const MODBUS_EXCEPTION_MESSAGES: Record<number, string> = {
  0x01: '非法功能码（设备不支持该只读功能）',
  0x02: '非法数据地址（寄存器地址越界）',
  0x03: '非法数据值（寄存器数量无效）',
  0x04: '从站设备故障',
  0x05: '请求已确认正在处理',
  0x06: '从站设备忙',
  0x0a: '网关路径不可用',
  0x0b: '目标从站未响应',
};

const VALID_DATA_TYPES = new Set<ModbusDataType>(['uint16', 'int16', 'uint32', 'int32', 'float32']);

/** 返回指定数据类型占用的 16 位寄存器数量 */
export function registerCountForType(dataType: ModbusDataType): number {
  return dataType === 'uint16' || dataType === 'int16' ? 1 : 2;
}

/**
 * 归一化功能码与寄存器地址。
 * - 严格限制只读功能码（3 或 4），写功能码直接抛错；
 * - 兼容 Modicon 5 位地址：40001..49999 -> FC03 地址 0..9998；30001..39999 -> FC04 地址 0..9998。
 */
export function normalizeModbusAddress(
  rawAddress: unknown,
  rawFunctionCode?: unknown,
): { functionCode: ModbusReadFunctionCode; address: number } {
  const addrNum = toFiniteNumber(rawAddress);
  if (addrNum === null || !Number.isInteger(addrNum) || addrNum < 0) {
    throw new Error(`无效的 Modbus 寄存器地址：${String(rawAddress)}`);
  }

  let fc: number | null = null;
  if (rawFunctionCode !== undefined && rawFunctionCode !== null && rawFunctionCode !== '') {
    fc = toFiniteNumber(rawFunctionCode);
    if (fc === null || !Number.isInteger(fc)) {
      throw new Error(`无效的 Modbus 功能码：${String(rawFunctionCode)}`);
    }
    if (fc !== 3 && fc !== 4) {
      throw new Error(`仅支持只读功能码 FC03/FC04，当前收到：${fc}`);
    }
  }

  // Modicon 5 位地址自动换算为 0-based 协议地址
  if (addrNum >= 40001 && addrNum <= 49999) {
    if (fc !== null && fc !== 3) {
      throw new Error(`寄存器 ${addrNum} 属于保持寄存器（FC03），与功能码 ${fc} 冲突`);
    }
    return { functionCode: 3, address: addrNum - 40001 };
  }
  if (addrNum >= 30001 && addrNum <= 39999) {
    if (fc !== null && fc !== 4) {
      throw new Error(`寄存器 ${addrNum} 属于输入寄存器（FC04），与功能码 ${fc} 冲突`);
    }
    return { functionCode: 4, address: addrNum - 30001 };
  }

  if (addrNum > 65535) {
    throw new Error(`Modbus 寄存器地址超出范围（0..65535）：${addrNum}`);
  }

  return {
    functionCode: (fc ?? 3) as ModbusReadFunctionCode,
    address: addrNum,
  };
}

/** 解析单台设备的 Modbus connectionConfig（同时支持 points[] 多点与单点平铺写法） */
export function parseModbusDeviceConfig(
  rawConfig: Record<string, unknown> | undefined,
  defaults: ModbusDefaults,
): ModbusDeviceConfig {
  const cfg = rawConfig ?? {};

  const host =
    typeof cfg.host === 'string' && cfg.host.trim() ? cfg.host.trim() : defaults.defaultHost;
  const portNum = toFiniteNumber(cfg.port) ?? defaults.defaultPort;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`无效的 Modbus 端口：${String(cfg.port)}`);
  }

  const unitIdNum = toFiniteNumber(cfg.unitId ?? cfg.slaveId) ?? 1;
  if (!Number.isInteger(unitIdNum) || unitIdNum < 0 || unitIdNum > 255) {
    throw new Error(
      `无效的 Modbus 从站 ID（unitId/slaveId）：${String(cfg.unitId ?? cfg.slaveId)}`,
    );
  }

  const pollRaw = toFiniteNumber(cfg.pollIntervalMs) ?? defaults.defaultPollIntervalMs;
  const pollIntervalMs = Math.max(200, Math.round(pollRaw));

  const timeoutRaw = toFiniteNumber(cfg.timeoutMs) ?? defaults.defaultTimeoutMs;
  const timeoutMs = Math.max(300, Math.round(timeoutRaw));

  const points: ModbusPointMapping[] = [];
  if (Array.isArray(cfg.points) && cfg.points.length > 0) {
    for (const item of cfg.points) {
      if (!item || typeof item !== 'object') continue;
      points.push(parseSinglePoint(item as Record<string, unknown>));
    }
  } else if (cfg.register !== undefined || cfg.address !== undefined) {
    points.push(
      parseSinglePoint({
        propertyCode: cfg.propertyCode ?? 'value',
        address: cfg.address ?? cfg.register,
        functionCode: cfg.functionCode,
        dataType: cfg.dataType,
        scale: cfg.scale,
        offset: cfg.offset,
      }),
    );
  }

  if (points.length === 0) {
    throw new Error('Modbus 设备缺少点位映射（需配置 points[] 或 register/address）');
  }

  return {
    host,
    port: portNum,
    unitId: unitIdNum,
    pollIntervalMs,
    timeoutMs,
    points,
  };
}

function parseSinglePoint(raw: Record<string, unknown>): ModbusPointMapping {
  const propertyCode =
    typeof raw.propertyCode === 'string' && raw.propertyCode.trim() ? raw.propertyCode.trim() : '';
  if (!propertyCode) {
    throw new Error('Modbus 点位映射缺少 propertyCode');
  }

  const { functionCode, address } = normalizeModbusAddress(
    raw.address ?? raw.register,
    raw.functionCode,
  );

  const dataTypeRaw =
    typeof raw.dataType === 'string' && raw.dataType.trim()
      ? (raw.dataType.trim().toLowerCase() as ModbusDataType)
      : 'uint16';
  if (!VALID_DATA_TYPES.has(dataTypeRaw)) {
    throw new Error(`不支持的 Modbus 数据类型：${String(raw.dataType)}`);
  }

  const scale = toFiniteNumber(raw.scale) ?? 1;
  const offset = toFiniteNumber(raw.offset) ?? 0;
  const regCount = registerCountForType(dataTypeRaw);
  if (address + regCount > 65536) {
    throw new Error(
      `Modbus 点位 ${propertyCode} 寄存器地址越界（address=${address}, count=${regCount}）`,
    );
  }

  return {
    propertyCode,
    functionCode,
    address,
    dataType: dataTypeRaw,
    scale,
    offset,
  };
}

/** 构建 Modbus TCP 读寄存器请求帧（12 字节：7B MBAP + 5B PDU） */
export function buildReadRegistersRequest(
  transactionId: number,
  unitId: number,
  functionCode: ModbusReadFunctionCode,
  startAddress: number,
  quantity: number,
): Buffer {
  if (functionCode !== 3 && functionCode !== 4) {
    throw new Error(`禁止非只读功能码：${String(functionCode)}`);
  }
  const buf = Buffer.alloc(12);
  buf.writeUInt16BE(transactionId & 0xffff, 0);
  buf.writeUInt16BE(0x0000, 2); // Protocol ID 固定为 0
  buf.writeUInt16BE(6, 4); // Length = UnitID(1) + PDU(5)
  buf.writeUInt8(unitId & 0xff, 6);
  buf.writeUInt8(functionCode, 7);
  buf.writeUInt16BE(startAddress & 0xffff, 8);
  buf.writeUInt16BE(quantity & 0xffff, 10);
  return buf;
}

/**
 * 从 TCP 粘包/拆包缓冲区提取完整 Modbus TCP 帧。
 * 返回本次提取出的完整帧列表与剩余未完整字节。
 */
export function extractModbusTcpFrames(buffer: Buffer): {
  frames: ModbusTcpFrame[];
  remaining: Buffer;
} {
  const frames: ModbusTcpFrame[] = [];
  let offset = 0;

  while (buffer.length - offset >= 7) {
    const transactionId = buffer.readUInt16BE(offset);
    const protocolId = buffer.readUInt16BE(offset + 2);
    const length = buffer.readUInt16BE(offset + 4);

    if (protocolId !== 0 || length < 2 || length > 260) {
      throw new Error(`非法 Modbus TCP MBAP 帧头（protocolId=${protocolId}, length=${length}）`);
    }

    const totalLen = 6 + length;
    if (buffer.length - offset < totalLen) {
      break;
    }

    const unitId = buffer.readUInt8(offset + 6);
    const pdu = Buffer.from(buffer.subarray(offset + 7, offset + totalLen));
    const functionCode = pdu.readUInt8(0);

    frames.push({ transactionId, protocolId, unitId, functionCode, pdu });
    offset += totalLen;
  }

  return {
    frames,
    remaining: offset === 0 ? buffer : Buffer.from(buffer.subarray(offset)),
  };
}

/** 校验并解码读寄存器响应 PDU，输出寄存器原始字节段 */
export function decodeReadRegistersResponse(
  frame: ModbusTcpFrame,
  expectedFunctionCode: ModbusReadFunctionCode,
  expectedQuantity: number,
  expectedUnitId?: number,
): Buffer {
  if (
    expectedUnitId !== undefined &&
    frame.unitId !== expectedUnitId &&
    frame.unitId !== 0 &&
    frame.unitId !== 255
  ) {
    throw new Error(`Modbus 响应从站 ID 不匹配：期望 ${expectedUnitId}，实际 ${frame.unitId}`);
  }

  const fc = frame.functionCode;
  // 异常响应：最高位为 1（如 0x83 / 0x84）
  if ((fc & 0x80) !== 0) {
    const exceptionCode = frame.pdu.length >= 2 ? frame.pdu.readUInt8(1) : 0;
    const reason =
      MODBUS_EXCEPTION_MESSAGES[exceptionCode] ?? `未知异常码 0x${exceptionCode.toString(16)}`;
    throw new Error(
      `Modbus 异常响应（code=0x${exceptionCode.toString(16).padStart(2, '0')}）：${reason}`,
    );
  }

  if (fc !== expectedFunctionCode) {
    throw new Error(`Modbus 响应功能码不匹配：期望 ${expectedFunctionCode}，实际 ${fc}`);
  }

  if (frame.pdu.length < 2) {
    throw new Error('Modbus 响应 PDU 长度不足');
  }

  const byteCount = frame.pdu.readUInt8(1);
  const expectedBytes = expectedQuantity * 2;
  if (byteCount !== expectedBytes || frame.pdu.length < 2 + byteCount) {
    throw new Error(
      `Modbus 响应字节数不匹配：期望 ${expectedBytes}，实际 byteCount=${byteCount}，pduLen=${frame.pdu.length}`,
    );
  }

  return frame.pdu.subarray(2, 2 + byteCount);
}

/** 按点位数据类型与缩放参数将寄存器字节解码为最终数值 */
export function decodeRegisterValue(
  registerBytes: Buffer,
  dataType: ModbusDataType,
  scale = 1,
  offset = 0,
): number {
  let raw: number;
  switch (dataType) {
    case 'uint16':
      raw = registerBytes.readUInt16BE(0);
      break;
    case 'int16':
      raw = registerBytes.readInt16BE(0);
      break;
    case 'uint32':
      raw = registerBytes.readUInt32BE(0);
      break;
    case 'int32':
      raw = registerBytes.readInt32BE(0);
      break;
    case 'float32':
      raw = registerBytes.readFloatBE(0);
      break;
  }

  const scaled = raw * scale + offset;
  if (!Number.isFinite(scaled)) {
    throw new Error(`解码后的寄存器数值无效（raw=${raw}, dataType=${dataType}）`);
  }
  return Number(scaled.toFixed(6));
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
