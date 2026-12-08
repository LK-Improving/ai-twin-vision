import { describe, expect, it, vi } from 'vitest';
import {
  batchLocalToWgs84,
  ecefToWgs84,
  localToWgs84,
  wgs84ToEcef,
  wgs84ToLocal,
  WGS84,
} from '../geo';
import { aggregateTelemetry } from '../telemetry';
import { COMPUTE_CHANNEL, type ComputeRequest, type ComputeResponse } from '../compute-protocol';
import { getComputeClient, resetComputeClient, WorkerComputeClient } from '../compute-client';
import { batchLocalToWgs84 as batchInWorker } from '../geo';
import { aggregateTelemetry as aggregateInWorker } from '../telemetry';

describe('geo 批量坐标', () => {
  const anchor = { longitude: 116.4074, latitude: 39.9042, height: 45 };

  it('赤道与本初子午线交点落在椭球长半轴上', () => {
    const v = wgs84ToEcef({ longitude: 0, latitude: 0, height: 0 });
    expect(v.x).toBeCloseTo(WGS84.a, 3);
    expect(v.y).toBeCloseTo(0, 3);
    expect(v.z).toBeCloseTo(0, 3);
  });

  it('锚点自身映射到局部原点，且局部坐标可往返', () => {
    const origin = wgs84ToLocal(anchor, anchor);
    expect(origin.x).toBeCloseTo(0, 3);
    expect(origin.y).toBeCloseTo(0, 3);
    expect(origin.z).toBeCloseTo(0, 3);

    const back = wgs84ToLocal(localToWgs84({ x: 120, y: -40, z: 8 }, anchor), anchor);
    expect(back.x).toBeCloseTo(120, 3);
    expect(back.y).toBeCloseTo(-40, 3);
    expect(back.z).toBeCloseTo(8, 2);
  });

  it('批量转换与逐点转换一致，且东向为正经度', () => {
    const items = [
      { id: 'east', local: { x: 1000, y: 0, z: 0 } },
      { id: 'north', local: { x: 0, y: 1000, z: 0 } },
    ];
    const batch = batchLocalToWgs84(items, anchor);
    expect(batch.map((item) => item.id)).toEqual(['east', 'north']);
    for (const item of items) {
      const single = localToWgs84(item.local, anchor);
      const found = batch.find((row) => row.id === item.id)!;
      expect(found.cartographic.longitude).toBeCloseTo(single.longitude, 8);
      expect(found.cartographic.latitude).toBeCloseTo(single.latitude, 8);
    }
    expect(batch[0].cartographic.longitude).toBeGreaterThan(anchor.longitude);
    expect(batch[1].cartographic.latitude).toBeGreaterThan(anchor.latitude);
  });

  it('精确与近似极轴的纬度和高度有限，地心给出明确错误', () => {
    for (const sign of [-1, 1]) {
      const z = sign * (WGS84.b + 100);
      expect(ecefToWgs84({ x: 0, y: 0, z })).toEqual({
        longitude: 0,
        latitude: sign * 90,
        height: 100,
      });
      const near = ecefToWgs84({ x: 0.01, y: 0, z });
      expect(near.latitude).toBeCloseTo(sign * 90, 6);
      expect(near.height).toBeCloseTo(100, 6);
    }
    expect(() => ecefToWgs84({ x: 0, y: 0, z: 0 })).toThrow(/地心/);
  });

  it('拒绝非有限坐标，而不是算出 NaN 坐标', () => {
    expect(() => wgs84ToEcef({ longitude: Number.NaN, latitude: 0, height: 0 })).toThrow(
      /longitude/,
    );
  });
});

describe('telemetry 窗口聚合', () => {
  it('同一属性只保留最后值，并给出窗口统计', () => {
    const rows = aggregateTelemetry([
      { deviceId: 'd1', propertyCode: 'temp', value: 10, timestamp: 't1' },
      { deviceId: 'd1', propertyCode: 'temp', value: 30, timestamp: 't2' },
      { deviceId: 'd1', propertyCode: 'hum', value: 40 },
      { deviceId: 'd2', propertyCode: 'temp', value: 1 },
    ]);
    const temp = rows.find((row) => row.deviceId === 'd1' && row.propertyCode === 'temp')!;
    expect(temp).toMatchObject({ count: 2, last: 30, min: 10, max: 30, avg: 20, timestamp: 't2' });
    expect(rows).toHaveLength(3);
  });

  it('非有限值计入条数，但不污染最小最大和平均', () => {
    const [row] = aggregateTelemetry([
      { deviceId: 'd1', propertyCode: 'temp', value: Number.NaN },
      { deviceId: 'd1', propertyCode: 'temp', value: 5 },
    ]);
    expect(row.count).toBe(2);
    expect(row.last).toBe(5);
    expect(row.min).toBe(5);
    expect(row.avg).toBe(5);
  });

  it('缺少设备或属性编码的样本被丢弃', () => {
    expect(aggregateTelemetry([{ deviceId: '', propertyCode: 'temp', value: 1 }])).toEqual([]);
  });
});

describe('WorkerComputeClient', () => {
  it('超时终止线程并清理并发请求，下次获取会重建', async () => {
    vi.useFakeTimers();
    const terminate = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal(
      'Worker',
      class {
        postMessage() {}
        terminate = terminate;
      },
    );
    try {
      const first = getComputeClient();
      const pending = [first.aggregate([]), first.aggregate([])];
      const checks = pending.map((result) => expect(result).rejects.toThrow('批量计算超时'));
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all(checks);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      const next = getComputeClient();
      expect(next).not.toBe(first);
      next.dispose();
      expect(getComputeClient()).not.toBe(next);
    } finally {
      resetComputeClient();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it('把坐标批次发给 Worker，并按请求 id 取回结果', async () => {
    let posted: ComputeRequest | null = null;
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as (() => void) | null,
      postMessage(data: ComputeRequest) {
        posted = data;
        const response: ComputeResponse = {
          channel: COMPUTE_CHANNEL,
          id: data.id,
          ok: true,
          results: batchInWorker(data.items ?? [], data.anchor!),
        };
        this.onmessage?.({ data: response } as MessageEvent);
      },
      terminate() {},
    };
    const client = new WorkerComputeClient(() => worker as unknown as Worker);
    const rows = await client.localToWgs84([{ id: 'a', local: { x: 1, y: 2, z: 3 } }], {
      longitude: 0,
      latitude: 0,
      height: 0,
    });
    expect(posted!.op).toBe('local-to-wgs84');
    expect(rows[0].id).toBe('a');
    expect(rows[0].cartographic.longitude).not.toBe(0);
    client.dispose();
  });

  it('聚合请求走同一条通道', async () => {
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as (() => void) | null,
      postMessage(data: ComputeRequest) {
        const response: ComputeResponse = {
          channel: COMPUTE_CHANNEL,
          id: data.id,
          ok: true,
          aggregates: aggregateInWorker(data.samples ?? []),
        };
        this.onmessage?.({ data: response } as MessageEvent);
      },
      terminate() {},
    };
    const client = new WorkerComputeClient(() => worker as unknown as Worker);
    const rows = await client.aggregate([
      { deviceId: 'd', propertyCode: 'p', value: 2 },
      { deviceId: 'd', propertyCode: 'p', value: 4 },
    ]);
    expect(rows[0]).toMatchObject({ count: 2, last: 4, avg: 3 });
    client.dispose();
  });
});
