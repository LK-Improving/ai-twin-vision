/**
 * OPC-UA 协议配置解析与校验（阶段 6.3）。
 *
 * 兼容两种设备 connectionConfig 写法：
 * 1. 多点位模式：{ endpointUrl, samplingIntervalMs, timeoutMs, points: [{ propertyCode, nodeId, dataType, writable, min, max }] }
 * 2. 单点平铺模式：{ endpointUrl, nodeId, propertyCode, dataType, writable, min, max, samplingInterval }
 *
 * 安全默认：点位 writable 默认 false（只读）；必须显式声明 writable: true 才允许受控写指令下发。
 */

export type OpcUaDataTypeName =
  'Double' | 'Float' | 'Int32' | 'UInt32' | 'Int16' | 'UInt16' | 'Boolean';

export interface OpcUaPointMapping {
  propertyCode: string;
  nodeId: string;
  dataType: OpcUaDataTypeName;
  /** 是否开放写控制，默认 false（只读） */
  writable: boolean;
  min?: number;
  max?: number;
}

export interface OpcUaDeviceConfig {
  endpointUrl: string;
  samplingIntervalMs: number;
  timeoutMs: number;
  points: OpcUaPointMapping[];
}

export interface OpcUaDefaults {
  defaultEndpointUrl: string;
  defaultSamplingIntervalMs: number;
  defaultTimeoutMs: number;
}

const DATA_TYPE_ALIASES: Record<string, OpcUaDataTypeName> = {
  double: 'Double',
  float: 'Float',
  float32: 'Float',
  float64: 'Double',
  number: 'Double',
  int32: 'Int32',
  int: 'Int32',
  integer: 'Int32',
  uint32: 'UInt32',
  int16: 'Int16',
  uint16: 'UInt16',
  boolean: 'Boolean',
  bool: 'Boolean',
};

const INTEGER_BOUNDS: Record<'Int16' | 'UInt16' | 'Int32' | 'UInt32', [number, number]> = {
  Int16: [-32768, 32767],
  UInt16: [0, 65535],
  Int32: [-2147483648, 2147483647],
  UInt32: [0, 4294967295],
};

/** 校验并归一化 OPC-UA 端点地址 */
export function normalizeOpcUaEndpointUrl(raw: unknown, fallback: string): string {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback.trim();
  if (!/^opc\.tcp:\/\/[^\s]+$/i.test(value)) {
    throw new Error(`无效的 OPC-UA 端点地址（须以 opc.tcp:// 开头）：${String(raw ?? value)}`);
  }
  return value;
}

/** 校验 OPC-UA NodeId 字符串格式（如 ns=1;s=Device1.Temperature / i=2258） */
export function normalizeOpcUaNodeId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    throw new Error('OPC-UA 点位缺少 nodeId');
  }
  if (!/^(ns=\d+;)?(i=\d+|s=.+|g=[0-9a-fA-F-]+|b=.+)$/.test(value)) {
    throw new Error(`无效的 OPC-UA NodeId 格式：${value}`);
  }
  return value;
}

/** 归一化 OPC-UA 数据类型 */
export function normalizeOpcUaDataType(raw: unknown): OpcUaDataTypeName {
  if (raw === undefined || raw === null || raw === '') return 'Double';
  const key = String(raw).trim().toLowerCase();
  const resolved = DATA_TYPE_ALIASES[key];
  if (!resolved) {
    throw new Error(
      `不支持的 OPC-UA 数据类型：${String(raw)}（支持 Double/Float/Int32/UInt32/Int16/UInt16/Boolean）`,
    );
  }
  return resolved;
}

/** 解析单台 OPC-UA 设备的完整配置 */
export function parseOpcUaDeviceConfig(
  rawConfig: Record<string, unknown> | undefined,
  defaults: OpcUaDefaults,
): OpcUaDeviceConfig {
  const cfg = rawConfig ?? {};
  const endpointUrl = normalizeOpcUaEndpointUrl(
    cfg.endpointUrl ?? cfg.endpoint ?? cfg.url,
    defaults.defaultEndpointUrl,
  );

  const samplingRaw =
    toFiniteNumber(cfg.samplingIntervalMs ?? cfg.samplingInterval) ??
    defaults.defaultSamplingIntervalMs;
  const samplingIntervalMs = Math.max(200, Math.round(samplingRaw));

  const timeoutRaw = toFiniteNumber(cfg.timeoutMs) ?? defaults.defaultTimeoutMs;
  const timeoutMs = Math.max(500, Math.round(timeoutRaw));

  const points: OpcUaPointMapping[] = [];
  if (Array.isArray(cfg.points) && cfg.points.length > 0) {
    for (const item of cfg.points) {
      if (!item || typeof item !== 'object') continue;
      points.push(parseSingleOpcUaPoint(item as Record<string, unknown>));
    }
  } else if (cfg.nodeId !== undefined) {
    points.push(
      parseSingleOpcUaPoint({
        propertyCode: cfg.propertyCode ?? 'value',
        nodeId: cfg.nodeId,
        dataType: cfg.dataType,
        writable: cfg.writable,
        min: cfg.min,
        max: cfg.max,
      }),
    );
  }

  if (points.length === 0) {
    throw new Error('OPC-UA 设备缺少点位映射（需配置 points[] 或 nodeId）');
  }

  const seenCodes = new Set<string>();
  for (const pt of points) {
    if (seenCodes.has(pt.propertyCode)) {
      throw new Error(`OPC-UA 设备点位 propertyCode 重复：${pt.propertyCode}`);
    }
    seenCodes.add(pt.propertyCode);
  }

  return {
    endpointUrl,
    samplingIntervalMs,
    timeoutMs,
    points,
  };
}

function parseSingleOpcUaPoint(raw: Record<string, unknown>): OpcUaPointMapping {
  const propertyCode =
    typeof raw.propertyCode === 'string' && raw.propertyCode.trim() ? raw.propertyCode.trim() : '';
  if (!propertyCode) {
    throw new Error('OPC-UA 点位映射缺少 propertyCode');
  }

  const nodeId = normalizeOpcUaNodeId(raw.nodeId);
  const dataType = normalizeOpcUaDataType(raw.dataType);
  const writable = raw.writable === true || raw.writable === 'true' || raw.writable === 1;
  const min = toFiniteNumber(raw.min) ?? undefined;
  const max = toFiniteNumber(raw.max) ?? undefined;
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error(`OPC-UA 点位 ${propertyCode} 上下限无效（min=${min} > max=${max}）`);
  }

  return {
    propertyCode,
    nodeId,
    dataType,
    writable,
    min,
    max,
  };
}

/** 校验并归一化写入值（满足点位数据类型与 min/max 约束） */
export function coerceOpcUaWriteValue(
  point: OpcUaPointMapping,
  value: number | boolean,
): number | boolean {
  if (point.dataType === 'Boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 0 || value === 1) return value === 1;
    throw new Error(`点位 ${point.propertyCode} 为 Boolean 类型，仅允许 true/false 或 0/1`);
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`点位 ${point.propertyCode} 需要有限数值，收到：${String(value)}`);
  }

  if (point.dataType === 'Float' && !Number.isFinite(Math.fround(value))) {
    throw new Error(`点位 ${point.propertyCode} 超出 Float32 表示范围：${value}`);
  }

  if (
    point.dataType === 'Int16' ||
    point.dataType === 'UInt16' ||
    point.dataType === 'Int32' ||
    point.dataType === 'UInt32'
  ) {
    if (!Number.isInteger(value)) {
      throw new Error(`点位 ${point.propertyCode} 为整数类型 ${point.dataType}，收到小数 ${value}`);
    }
    const [lo, hi] = INTEGER_BOUNDS[point.dataType];
    if (value < lo || value > hi) {
      throw new Error(
        `点位 ${point.propertyCode} 超出 ${point.dataType} 范围（${lo}..${hi}）：${value}`,
      );
    }
  }

  if (point.min !== undefined && value < point.min) {
    throw new Error(`点位 ${point.propertyCode} 写入值 ${value} 低于安全下限 ${point.min}`);
  }
  if (point.max !== undefined && value > point.max) {
    throw new Error(`点位 ${point.propertyCode} 写入值 ${value} 超过安全上限 ${point.max}`);
  }

  return value;
}

/** 将 OPC-UA 原始读取值转为可入库遥测数值（Boolean 映射为 1/0；不可数值化返回 null） */
export function opcUaRawToTelemetryNumber(raw: unknown): number | null {
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Number(raw.toFixed(6));
  if (typeof raw === 'bigint') {
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
