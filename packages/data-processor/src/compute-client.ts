/**
 * 批量计算宿主。浏览器里走独立 Worker；Node 单测或无 Worker 环境直接跑同一套纯函数，
 * 结果与 Worker 内一致。脚本沙箱的 fail-closed 不适用于这里：坐标与聚合没有用户脚本。
 */
import { batchLocalToWgs84, type GeoBatchItem, type GeoBatchResult, type GeoPoint } from './geo';
import { aggregateTelemetry, type TelemetryAggregate, type TelemetrySample } from './telemetry';
import { COMPUTE_CHANNEL, isComputeResponse, type ComputeRequest } from './compute-protocol';

const TIMEOUT_MS = 5_000;

export interface ComputeClient {
  localToWgs84(items: readonly GeoBatchItem[], anchor: GeoPoint): Promise<GeoBatchResult[]>;
  aggregate(samples: readonly TelemetrySample[]): Promise<TelemetryAggregate[]>;
  dispose(): void;
}

class InlineComputeClient implements ComputeClient {
  async localToWgs84(items: readonly GeoBatchItem[], anchor: GeoPoint): Promise<GeoBatchResult[]> {
    return batchLocalToWgs84(items, anchor);
  }

  async aggregate(samples: readonly TelemetrySample[]): Promise<TelemetryAggregate[]> {
    return aggregateTelemetry(samples);
  }

  dispose(): void {
    /* 无线程可释放 */
  }
}

class WorkerComputeClient implements ComputeClient {
  private readonly worker: Worker;
  private closed = false;
  private nextId = 1;

  get disposed(): boolean {
    return this.closed;
  }
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(factory: () => Worker) {
    this.worker = factory();
    this.worker.onmessage = (event: MessageEvent) => {
      if (!isComputeResponse(event.data)) return;
      const job = this.pending.get(event.data.id);
      if (!job) return;
      clearTimeout(job.timer);
      this.pending.delete(event.data.id);
      if (!event.data.ok) {
        job.reject(new Error(event.data.error ?? '批量计算失败'));
        return;
      }
      job.resolve(event.data.results ?? event.data.aggregates ?? []);
    };
    this.worker.onerror = () => this.close(new Error('批量计算 Worker 异常'));
    this.worker.onmessageerror = () => this.close(new Error('批量计算响应无法读取'));
  }

  localToWgs84(items: readonly GeoBatchItem[], anchor: GeoPoint): Promise<GeoBatchResult[]> {
    return this.request({ op: 'local-to-wgs84', anchor, items: [...items] });
  }

  aggregate(samples: readonly TelemetrySample[]): Promise<TelemetryAggregate[]> {
    return this.request({ op: 'aggregate-telemetry', samples: [...samples] });
  }

  dispose(): void {
    this.close(new Error('批量计算已释放'));
  }

  private request<T>(body: Omit<ComputeRequest, 'channel' | 'id'>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('批量计算已释放'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('批量计算超时')), TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.worker.postMessage({ channel: COMPUTE_CHANNEL, id, ...body } satisfies ComputeRequest);
      } catch (error) {
        this.close(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private close(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.onmessageerror = null;
    this.worker.terminate();
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    this.pending.clear();
  }
}

let shared: WorkerComputeClient | null = null;
const inline = new InlineComputeClient();

function canUseWorker(): boolean {
  return typeof Worker !== 'undefined' && typeof window !== 'undefined';
}

/** 进程内单例。浏览器用 Worker，其余环境用同算法的内联实现。 */
export function getComputeClient(): ComputeClient {
  if (!canUseWorker()) return inline;
  if (!shared || shared.disposed) {
    try {
      shared = new WorkerComputeClient(
        () => new Worker(new URL('./compute.worker.ts', import.meta.url), { type: 'module' }),
      );
    } catch {
      // 例如平台限制 Worker 构造。下次请求仍可重新尝试建立线程。
      return inline;
    }
  }
  return shared;
}

/** 测试与场景卸载时释放。下次取值会按当前环境重建。 */
export function resetComputeClient(): void {
  shared?.dispose();
  shared = null;
}

export { InlineComputeClient, WorkerComputeClient };
