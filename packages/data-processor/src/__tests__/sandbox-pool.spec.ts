import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScriptSandbox } from '../script-sandbox';
import type { CapabilityHost } from '../capabilities';

/** 可控虚拟 Worker：模拟冷启动握手（ready）、脚本响应/报错、死循环挂起与 terminate 计数 */
class FakeWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  terminated = false;
  posted: unknown[] = [];

  constructor(
    private readonly onPost?: (msg: Record<string, unknown>, worker: FakeWorker) => void,
  ) {}

  emitReady(): void {
    if (this.terminated) return;
    this.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
  }

  emitResult(id: number, value: unknown): void {
    if (this.terminated) return;
    this.onmessage?.({
      data: { type: 'result', res: { id, ok: true, value, logs: [] } },
    } as MessageEvent);
  }

  emitErrorResult(id: number, error: string): void {
    if (this.terminated) return;
    this.onmessage?.({
      data: { type: 'result', res: { id, ok: false, error, logs: [] } },
    } as MessageEvent);
  }

  postMessage(data: unknown): void {
    if (this.terminated) throw new Error('worker already terminated');
    this.posted.push(data);
    this.onPost?.(data as Record<string, unknown>, this);
  }

  terminate(): void {
    this.terminated = true;
  }
}

const originalWorker = globalThis.Worker;

beforeEach(() => {
  vi.useFakeTimers();
  // Node 环境下保证 typeof Worker !== 'undefined'
  (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
});

afterEach(() => {
  vi.useRealTimers();
  (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
});

describe('ScriptSandbox 冷启动解耦与纯净预热待命池', () => {
  it('冷启动耗时超过 1000ms 时不误判 dataScript 超时，ready 后立即派发并在完成后销毁补新', async () => {
    const created: FakeWorker[] = [];
    const sandbox = new ScriptSandbox({
      readyHandshake: true,
      startupTimeoutMs: 5000,
      workerFactory: () => {
        const w = new FakeWorker((msg, self) => {
          if (msg.type === 'execute') {
            setTimeout(() => self.emitResult(msg.id as number, { text: 'ok' }), 50);
          }
        });
        created.push(w);
        return w as unknown as Worker;
      },
    });

    const promise = sandbox.runDataScript('return { text: "ok" };');
    expect(created).toHaveLength(1);
    // 尚未 ready，不能提前 postMessage
    expect(created[0].posted).toHaveLength(0);

    // 模拟 SwiftShader 满载下冷启动耗时 1800ms（大于 dataScript 1000ms 执行上限）
    await vi.advanceTimersByTimeAsync(1800);
    expect(created[0].terminated).toBe(false);

    // 发出 ready 后再派发 execute，50ms 后返回
    created[0].emitReady();
    expect(created[0].posted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);

    const res = await promise;
    expect(res).toEqual({ ok: true, value: { text: 'ok' }, logs: [] });
    // 用过的 Worker 立即销毁杜绝跨脚本状态污染，并后台补入 1 个全新干净待命 Worker
    expect(created[0].terminated).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[1].terminated).toBe(false);
    sandbox.dispose();
    expect(created[1].terminated).toBe(true);
  });

  it('ready 之后脚本死循环在 1000ms 精确中断并销毁 Worker，不自动补池', async () => {
    const created: FakeWorker[] = [];
    const sandbox = new ScriptSandbox({
      readyHandshake: true,
      startupTimeoutMs: 5000,
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        return w as unknown as Worker;
      },
    });

    const promise = sandbox.runDataScript('return 1;');
    await vi.advanceTimersByTimeAsync(600);
    created[0].emitReady();
    // ready 后重新按 1000ms 计时，999ms 时不应超时
    await vi.advanceTimersByTimeAsync(999);
    expect(created[0].terminated).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const res = await promise;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('脚本执行超时');
    expect(res.error).toContain('1000ms');
    expect(created[0].terminated).toBe(true);
    expect(created).toHaveLength(1);

    // 下一次调用新建干净 Worker
    const next = sandbox.runDataScript('return 2;');
    expect(created).toHaveLength(2);
    created[1].emitReady();
    created[1].emitResult(2, 2);
    expect(await next).toEqual({ ok: true, value: 2, logs: [] });
    sandbox.dispose();
  });

  it('脚本执行报错（ok === false）时立即销毁 Worker 且不回池不补池', async () => {
    const created: FakeWorker[] = [];
    const sandbox = new ScriptSandbox({
      readyHandshake: true,
      poolSize: 2,
      workerFactory: () => {
        const w = new FakeWorker((msg, self) => {
          if (msg.type === 'execute') {
            self.emitErrorResult(msg.id as number, 'ReferenceError: x is not defined');
          }
        });
        created.push(w);
        return w as unknown as Worker;
      },
    });

    sandbox.warmup(1);
    created[0].emitReady();
    const res = await sandbox.runDataScript('return x;');
    expect(res.ok).toBe(false);
    expect(created[0].terminated).toBe(true);
    expect(created).toHaveLength(1);
    sandbox.dispose();
  });

  it('冷启动一直无 ready 响应时在 startupTimeoutMs 超时并给出初始化超时错误', async () => {
    const created: FakeWorker[] = [];
    const sandbox = new ScriptSandbox({
      readyHandshake: true,
      startupTimeoutMs: 2500,
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        return w as unknown as Worker;
      },
    });

    const promise = sandbox.runDataScript('return 1;');
    await vi.advanceTimersByTimeAsync(2500);
    const res = await promise;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('沙箱初始化超时');
    expect(created[0].terminated).toBe(true);
    sandbox.dispose();
  });

  it('warmup 预热后每次执行使用独立全新 Worker 且用完即弃；runScript 取用预热后销毁不补池', async () => {
    const created: FakeWorker[] = [];
    const sandbox = new ScriptSandbox({
      readyHandshake: true,
      poolSize: 2,
      workerFactory: () => {
        const w = new FakeWorker((msg, self) => {
          if (msg.type === 'execute') {
            self.emitResult(msg.id as number, { seq: msg.id });
          }
        });
        created.push(w);
        return w as unknown as Worker;
      },
    });

    sandbox.warmup(1);
    expect(created).toHaveLength(1);
    created[0].emitReady();

    // 第 1 次直接命中已 ready 的 Worker #0，完成后销毁 #0 并后台补出全新 #1
    const r1 = await sandbox.runDataScript('return 1;');
    expect(r1.ok).toBe(true);
    expect(created[0].terminated).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[1].terminated).toBe(false);

    // #1 收到 ready 后，第 2 次直接命中 #1，完成后销毁 #1 并后台补出全新 #2
    created[1].emitReady();
    const r2 = await sandbox.runDataScript('return 2;');
    expect(r2.ok).toBe(true);
    expect(created[1].terminated).toBe(true);
    expect(created).toHaveLength(3);

    // 事件脚本 runScript 取用待命池中全新 #2，执行完毕立即销毁且不自动补池
    created[2].emitReady();
    const dummyHost: CapabilityHost = {
      viewer: null,
      getVar: () => undefined,
      setVar: () => {},
      nodes: new Map(),
      container: null,
      request: async () => ({}),
    };
    const r3 = await sandbox.runScript('ctx.log("hi");', dummyHost);
    expect(r3.ok).toBe(true);
    expect(created[2].terminated).toBe(true);
    expect(created).toHaveLength(3);

    sandbox.dispose();
  });
});
