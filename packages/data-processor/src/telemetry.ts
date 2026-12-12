/**
 * 遥测窗口聚合。纯函数，供 Worker 与单测共用。
 *
 * 同一设备、同一属性在一个合批窗口内只保留最后一条原始值，同时给出条数、最小、最大、平均。
 * 非有限数字不进入数值统计，但仍计为最后一条，避免把坏点伪装成 0。
 */

export interface TelemetrySample {
  deviceId: string;
  propertyCode: string;
  value: number;
  timestamp?: string;
}

export interface TelemetryAggregate {
  deviceId: string;
  propertyCode: string;
  count: number;
  /** 窗口内最后一条有限数值；全是非有限值时为 null */
  last: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  /** 窗口内最后一条样本的时间戳（有则保留，不参与计算） */
  timestamp?: string;
}

function keyOf(sample: Pick<TelemetrySample, 'deviceId' | 'propertyCode'>): string {
  return `${sample.deviceId}\u0000${sample.propertyCode}`;
}

export function aggregateTelemetry(samples: readonly TelemetrySample[]): TelemetryAggregate[] {
  const groups = new Map<
    string,
    {
      deviceId: string;
      propertyCode: string;
      count: number;
      numericCount: number;
      sum: number;
      min: number;
      max: number;
      last: number | null;
      timestamp?: string;
    }
  >();

  for (const sample of samples) {
    if (!sample.deviceId || !sample.propertyCode) continue;
    const key = keyOf(sample);
    let group = groups.get(key);
    if (!group) {
      group = {
        deviceId: sample.deviceId,
        propertyCode: sample.propertyCode,
        count: 0,
        numericCount: 0,
        sum: 0,
        min: Infinity,
        max: -Infinity,
        last: null,
      };
      groups.set(key, group);
    }
    group.count += 1;
    if (sample.timestamp) group.timestamp = sample.timestamp;
    if (!Number.isFinite(sample.value)) continue;
    group.numericCount += 1;
    group.sum += sample.value;
    group.last = sample.value;
    if (sample.value < group.min) group.min = sample.value;
    if (sample.value > group.max) group.max = sample.value;
  }

  return [...groups.values()].map((group) => ({
    deviceId: group.deviceId,
    propertyCode: group.propertyCode,
    count: group.count,
    last: group.last,
    min: group.numericCount > 0 ? group.min : null,
    max: group.numericCount > 0 ? group.max : null,
    avg: group.numericCount > 0 ? group.sum / group.numericCount : null,
    timestamp: group.timestamp,
  }));
}
