/**
 * 批量计算 Worker：坐标转换与遥测聚合都在这里跑，主线程只收结果。
 * 不引用 Cesium / Three / DOM。
 */
import { batchLocalToWgs84 } from './geo';
import { aggregateTelemetry } from './telemetry';
import { COMPUTE_CHANNEL, type ComputeRequest, type ComputeResponse } from './compute-protocol';

function handle(request: ComputeRequest): ComputeResponse {
  if (request.op === 'local-to-wgs84') {
    if (!request.anchor || !request.items) {
      return { channel: COMPUTE_CHANNEL, id: request.id, ok: false, error: '缺少锚点或坐标批次' };
    }
    return {
      channel: COMPUTE_CHANNEL,
      id: request.id,
      ok: true,
      results: batchLocalToWgs84(request.items, request.anchor),
    };
  }
  return {
    channel: COMPUTE_CHANNEL,
    id: request.id,
    ok: true,
    aggregates: aggregateTelemetry(request.samples ?? []),
  };
}

self.onmessage = (event: MessageEvent<ComputeRequest>) => {
  const request = event.data;
  if (!request || request.channel !== COMPUTE_CHANNEL) return;
  let response: ComputeResponse;
  try {
    response = handle(request);
  } catch (error) {
    response = {
      channel: COMPUTE_CHANNEL,
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  self.postMessage(response);
};
