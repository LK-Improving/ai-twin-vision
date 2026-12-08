/**
 * 批量计算 Worker 的报文协议。与脚本沙箱协议分开，避免两种 Worker 互相误收消息。
 */
import type { GeoBatchItem, GeoBatchResult, GeoPoint } from './geo';
import type { TelemetryAggregate, TelemetrySample } from './telemetry';

export const COMPUTE_CHANNEL = 'dt-compute' as const;

export interface ComputeRequest {
  channel: typeof COMPUTE_CHANNEL;
  id: number;
  op: 'local-to-wgs84' | 'aggregate-telemetry';
  anchor?: GeoPoint;
  items?: GeoBatchItem[];
  samples?: TelemetrySample[];
}

export interface ComputeResponse {
  channel: typeof COMPUTE_CHANNEL;
  id: number;
  ok: boolean;
  results?: GeoBatchResult[];
  aggregates?: TelemetryAggregate[];
  error?: string;
}

export function isComputeResponse(value: unknown): value is ComputeResponse {
  if (!value || typeof value !== 'object') return false;
  const msg = value as Partial<ComputeResponse>;
  return (
    msg.channel === COMPUTE_CHANNEL && typeof msg.id === 'number' && typeof msg.ok === 'boolean'
  );
}
