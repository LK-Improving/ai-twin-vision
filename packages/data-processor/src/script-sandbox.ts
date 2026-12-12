/**
 * 脚本沙箱宿主门面：编辑器与运行时共用的唯一执行入口。
 *
 * 职责：
 * - 提交前静态守卫（guard.ts）→ 拒绝明显的越权脚本；
 * - 数据转换/条件表达式走「共享 Worker」（高频、短任务，复用线程降低开销）；
 * - 事件脚本走「独占 Worker」（低频但内容不可控，跑飞或被超时终止时只伤自己），
 *   避免一个死循环脚本连带中断同期其它脚本；
 * - 路由沙箱回传的 ctx 能力调用，交由白名单分发器执行。
 *
 * fail-closed 原则：环境不支持 Worker 时拒绝执行并报错，绝不静默回退到主线程直跑。
 */
import { formatGuardIssues, scanScript } from './guard';
import { dispatchCapability, jsonSafe, type CapabilityHost } from './capabilities';
import {
  buildSandboxWorkerSource,
  canCreateIsolatedWorker,
  createIsolatedWorker,
} from './isolated-worker';
import {
  SANDBOX_STARTUP_TIMEOUT,
  SANDBOX_TIMEOUT,
  type CapabilityCallRequest,
  type SandboxExecuteResponse,
  type SandboxKind,
} from './protocol';

/** 沙箱执行结果 */
export interface SandboxOutcome<T = unknown> {
  ok: boolean;
  value?: T;
  error?: string;
  /** 脚本内 console / ctx.log 的转发内容 */
  logs: string[];
}

interface RunOptions {
  /** 注入脚本的 data 入参 */
  data?: unknown;
  /** 注入脚本的变量快照（ctx.variables 初值） */
  variables?: Record<string, unknown>;
  signal?: AbortSignal;
  /** 覆盖默认超时（毫秒） */
  timeoutMs?: number;
  /** 能力宿主（仅 script 类型需要） */
  host?: CapabilityHost;
}

interface Pending {
  resolve: (res: SandboxExecuteResponse, reusable?: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  worker: Worker;
  kind: SandboxKind;
  /** 独占线程：不与其它任务并发共享，避免死循环互相牵连 */
  dedicated: boolean;
  /** 本次执行的超时上限，用于可诊断的错误文案 */
  timeoutMs: number;
  /** 是否正处于冷启动等待（尚未收到 Worker ready 握手） */
  starting: boolean;
  /** 冷启动就绪后待派发的执行报文 */
  payload: unknown;
}

interface WorkerMeta {
  ready: boolean;
}

/** 沙箱构造选项 */
export interface SandboxOptions {
  /**
   * Worker 工厂。缺省使用包内 sandbox.worker.ts（由 Vite 的 ?worker 导入打包）；
   * 非 Vite 环境（其他打包器、Node 单测）可注入自有 Worker 构造。
   */
  workerFactory?: () => Worker;
  /**
   * 是否启用 ready 握手以解耦「冷启动等待」与「脚本执行计时」。
   * 默认：内置隔离 Worker 启用（true），外部注入的自定义 workerFactory 关闭（false）以兼容无握手 mock。
   */
  readyHandshake?: boolean;
  /** 冷启动握手超时上限（ms），默认 SANDBOX_STARTUP_TIMEOUT (5000ms) */
  startupTimeoutMs?: number;
  /** 干净独占 Worker 预热待命池（仅存放从未执行过用户代码的全新 Worker，默认容量 2，传 0 禁用） */
  poolSize?: number;
}

export class ScriptSandbox {
  /** Worker 工厂：默认用包内 sandbox.worker.ts（需 Vite 构建），可由注入方覆盖 */
  private readonly workerFactory: () => Worker;
  private readonly useReadyHandshake: boolean;
  private readonly startupTimeoutMs: number;
  private readonly poolSize: number;
  private shared: Worker | null = null;
  /** 纯净预热待命池：仅存放全新未执行过任何用户代码的 Worker；脚本执行完一律 terminate，绝不跨脚本复用 */
  private standbyPool: Worker[] = [];
  private disposed = false;
  private workerMeta = new WeakMap<Worker, WorkerMeta>();
  private seq = 0;
  private pending = new Map<number, Pending>();
  /** execId → 能力宿主：并发脚本各自持有，避免调用串台 */
  private hosts = new Map<number, CapabilityHost>();

  constructor(options: SandboxOptions = {}) {
    this.useReadyHandshake = options.readyHandshake ?? !options.workerFactory;
    this.startupTimeoutMs = options.startupTimeoutMs ?? SANDBOX_STARTUP_TIMEOUT;
    this.poolSize = Math.max(0, options.poolSize ?? 2);
    if (options.workerFactory) {
      this.workerFactory = options.workerFactory;
      return;
    }
    let cachedSource: string | null = null;
    this.workerFactory = () => {
      // 浏览器主路径：sandbox="allow-scripts" iframe + 严格 CSP（connect-src 'none'）+ data: Worker
      if (canCreateIsolatedWorker()) {
        if (!cachedSource) cachedSource = buildSandboxWorkerSource();
        return createIsolatedWorker(cachedSource);
      }
      // 无 DOM 环境回退（如嵌套 Worker）：仍具备静态守卫 + 运行时自剥离 + 严格模式 + 原型冻结
      return new Worker(new URL('./sandbox.worker.ts', import.meta.url), { type: 'module' });
    };
  }

  /**
   * 提前在后台预热干净的独占沙箱 Worker，消除场景首帧（如三维渲染高 CPU 负载下）的冷启动等待。
   * 预热失败时静默忽略，真正执行时再按 fail-closed 报错。
   */
  warmup(count = 1): void {
    if (this.disposed || this.poolSize <= 0 || typeof Worker === 'undefined') return;
    const target = Math.min(this.poolSize, Math.max(0, count));
    while (this.standbyPool.length < target) {
      try {
        this.standbyPool.push(this.createWorker());
      } catch {
        break;
      }
    }
  }

  /** 数据转换脚本：入参 data，返回值即最终数据 */
  runTransform(
    script: string,
    data: unknown,
    timeoutMs = SANDBOX_TIMEOUT.transform,
  ): Promise<SandboxOutcome> {
    return this.run('transform', script, { data, timeoutMs });
  }

  /** 组件数据脚本使用独占线程，不授予任何宿主能力。 */
  async runDataScript(
    code: string,
    previous?: unknown,
    signal?: AbortSignal,
    vars?: Record<string, unknown>,
  ): Promise<SandboxOutcome> {
    if (!code.trim()) return { ok: false, error: '请输入 JS 脚本', logs: [] };
    const result = await this.run('dataScript', code, {
      data: { now: Date.now(), prev: previous, vars: vars ?? {} },
      signal,
      timeoutMs: SANDBOX_TIMEOUT.dataScript,
    });
    if (!result.error?.startsWith('SyntaxError:') || signal?.aborted) return result;

    // Worker 的原生编译错误不一定含源码位置。仅在失败后解析文本，不在宿主执行脚本。
    const parse = await import('acorn').then(
      (module) => module.parse,
      () => undefined,
    );
    if (!parse || signal?.aborted) return result;
    try {
      parse(`"use strict";\n(async function () {\n${code}\n});`, { ecmaVersion: 'latest' });
    } catch (error) {
      if (error instanceof SyntaxError && 'loc' in error) {
        const { line, column } = (error as SyntaxError & { loc: { line: number; column: number } })
          .loc;
        const lines = code.split(/\r\n|[\r\n\u2028\u2029]/);
        const sourceLine = Math.min(Math.max(1, line - 2), lines.length);
        const sourceColumn =
          line - 2 > lines.length ? lines[sourceLine - 1].length + 1 : column + 1;
        return {
          ...result,
          error: `第 ${sourceLine} 行：${result.error}（第 ${sourceColumn} 列）`,
        };
      }
    }
    return result;
  }

  /** 条件表达式求值：以 data / ctx.variables 为可用上下文 */
  evalExpression(
    expression: string,
    data: unknown,
    variables?: Record<string, unknown>,
    timeoutMs = SANDBOX_TIMEOUT.expression,
  ): Promise<SandboxOutcome<unknown>> {
    return this.run('expression', expression, { data, variables, timeoutMs });
  }

  /** 事件脚本（RUN_SCRIPT）：独占线程，通过 host 暴露受限能力 */
  runScript(
    script: string,
    host: CapabilityHost,
    variables?: Record<string, unknown>,
  ): Promise<SandboxOutcome> {
    return this.run('script', script, { variables, host, timeoutMs: SANDBOX_TIMEOUT.script });
  }

  /** 释放全部线程；页面卸载时必须调用，避免沙箱跨场景存活 */
  dispose(): void {
    this.disposed = true;
    this.pending.forEach((p) => {
      clearTimeout(p.timer);
      p.worker.terminate();
      p.resolve({ id: 0, ok: false, error: '沙箱已释放', logs: [] }, false);
    });
    this.pending.clear();
    this.hosts.clear();
    this.standbyPool.forEach((w) => w.terminate());
    this.standbyPool = [];
    this.shared?.terminate();
    this.shared = null;
  }

  private async run(kind: SandboxKind, code: string, opts: RunOptions): Promise<SandboxOutcome> {
    if (!code || !code.trim()) return { ok: true, value: undefined, logs: [] };

    // 第一层：静态守卫
    const issues = scanScript(code);
    if (issues.length > 0) {
      return { ok: false, error: `脚本被安全守卫拒绝：${formatGuardIssues(issues)}`, logs: [] };
    }

    if (kind === 'script' && !opts.host) {
      return { ok: false, error: '事件脚本缺少能力宿主', logs: [] };
    }

    if (opts.signal?.aborted) return { ok: false, error: '脚本执行已取消', logs: [] };
    const dedicated = kind === 'script' || kind === 'dataScript';
    let worker: Worker;
    try {
      worker = dedicated ? this.acquireDedicatedWorker() : this.ensureSharedWorker();
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), logs: [] };
    }

    // 入参先 JSON 化：既切断宿主引用，也避免 postMessage 抛 DataCloneError
    let data: unknown;
    let variables: Record<string, unknown> | undefined;
    try {
      data = jsonSafe(opts.data);
      variables = jsonSafe(opts.variables) as Record<string, unknown> | undefined;
    } catch (err) {
      // 该 Worker 尚未执行任何用户代码，若池未满可原样归还待命池
      if (
        dedicated &&
        this.poolSize > 0 &&
        this.standbyPool.length < this.poolSize &&
        !this.disposed
      ) {
        this.standbyPool.push(worker);
      } else if (dedicated) {
        worker.terminate();
      }
      return {
        ok: false,
        error: `注入数据无法序列化：${err instanceof Error ? err.message : String(err)}`,
        logs: [],
      };
    }

    const id = ++this.seq;
    if (opts.host) this.hosts.set(id, opts.host);
    const payload = { type: 'execute', id, kind, code, data, variables };
    const isReady = this.isWorkerReady(worker);

    return new Promise<SandboxOutcome>((resolve) => {
      const abort = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.resolve({ id, ok: false, error: '脚本执行已取消', logs: [] }, false);
      };
      const timeoutMs = opts.timeoutMs ?? SANDBOX_TIMEOUT.script;
      const timer = isReady
        ? setTimeout(() => this.onTimeout(id), timeoutMs)
        : setTimeout(() => this.onStartupTimeout(id), this.startupTimeoutMs);

      const entry: Pending = {
        worker,
        kind,
        dedicated,
        timeoutMs,
        starting: !isReady,
        payload,
        timer,
        resolve: (res, reusable = false) => {
          clearTimeout(entry.timer);
          opts.signal?.removeEventListener('abort', abort);
          this.reclaim(worker, dedicated, kind, reusable);
          resolve(this.toOutcome(res, id));
        },
      };
      this.pending.set(id, entry);

      opts.signal?.addEventListener('abort', abort, { once: true });
      if (opts.signal?.aborted) {
        abort();
        return;
      }

      if (isReady) {
        this.dispatchExecute(id, entry);
      }
    });
  }

  private dispatchExecute(id: number, entry: Pending): void {
    try {
      entry.worker.postMessage(entry.payload);
    } catch (err) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      pending.resolve(
        {
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          logs: [],
        },
        false,
      );
    }
  }

  /** 冷启动握手超时：说明隔离容器/Worker 未能在上限内就绪 */
  private onStartupTimeout(id: number): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);

    const message = `沙箱初始化超时，沙箱线程已终止（上限 ${this.startupTimeoutMs}ms）`;
    if (entry.dedicated) {
      entry.worker.terminate();
      this.hosts.delete(id);
      entry.resolve({ id, ok: false, error: message, logs: [] }, false);
      return;
    }

    this.shared?.terminate();
    this.shared = null;
    const victims = [...this.pending.entries()].filter(([, p]) => !p.dedicated);
    entry.worker.terminate();
    this.hosts.delete(id);
    entry.resolve({ id, ok: false, error: message, logs: [] }, false);
    victims.forEach(([vid, p]) => {
      if (vid === id) return;
      this.pending.delete(vid);
      this.hosts.delete(vid);
      clearTimeout(p.timer);
      p.resolve({ id: vid, ok: false, error: message, logs: [] }, false);
    });
  }

  /** 超时：死循环只能靠终止线程硬止损 */
  private onTimeout(id: number): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);

    const message = '脚本执行超时，沙箱线程已终止';
    if (entry.dedicated) {
      // 独占线程：只影响这一个脚本，且绝不回池
      entry.worker.terminate();
      this.hosts.delete(id);
      entry.resolve(
        { id, ok: false, error: `${message}（上限 ${entry.timeoutMs}ms）`, logs: [] },
        false,
      );
      return;
    }

    // 共享线程状态已不可信：连同该线程上的其它请求一并中断并重建
    this.shared?.terminate();
    this.shared = null;
    const victims = [...this.pending.entries()].filter(([, p]) => !p.dedicated);
    this.pending.delete(id);
    entry.worker.terminate();
    this.hosts.delete(id);
    entry.resolve({ id, ok: false, error: message, logs: [] }, false);
    victims.forEach(([vid, p]) => {
      if (vid === id) return;
      this.pending.delete(vid);
      this.hosts.delete(vid);
      clearTimeout(p.timer);
      p.resolve(
        {
          id: vid,
          ok: false,
          error: `${message}（上限 ${p.timeoutMs}ms，同期共享线程请求被连带中断）`,
          logs: [],
        },
        false,
      );
    });
  }

  /**
   * 回收线程：
   * - 共享线程保留复用；
   * - 独占线程（dataScript / script）执行完毕一律 terminate 销毁，杜绝跨脚本状态/微任务污染；
   * - dataScript 正常成功（ok === true）时在后台补充 1 个全新的干净待命 Worker，保障下一次零冷启动。
   */
  private reclaim(worker: Worker, dedicated: boolean, kind: SandboxKind, refill: boolean): void {
    if (!dedicated) return;
    worker.terminate();
    if (refill && kind === 'dataScript' && !this.disposed && this.poolSize > 0) {
      this.warmup(1);
    }
  }

  private toOutcome(res: SandboxExecuteResponse, id: number): SandboxOutcome {
    this.hosts.delete(id);
    const outcome: SandboxOutcome = { ok: res.ok, logs: res.logs ?? [] };
    if (res.ok) outcome.value = res.value;
    else outcome.error = res.error ?? '沙箱执行失败';
    return outcome;
  }

  private isWorkerReady(worker: Worker): boolean {
    if (!this.useReadyHandshake) return true;
    return this.workerMeta.get(worker)?.ready === true;
  }

  private acquireDedicatedWorker(): Worker {
    if (this.standbyPool.length > 0) {
      // 优先取已经完成 ready 握手的全新预热 Worker
      const readyIdx = this.standbyPool.findIndex((w) => this.isWorkerReady(w));
      const idx = readyIdx >= 0 ? readyIdx : 0;
      const [worker] = this.standbyPool.splice(idx, 1);
      return worker;
    }
    return this.createWorker();
  }

  private ensureSharedWorker(): Worker {
    if (!this.shared) this.shared = this.createWorker();
    return this.shared;
  }

  private createWorker(): Worker {
    if (typeof Worker === 'undefined') {
      throw new Error('当前环境不支持 Web Worker，脚本沙箱已拒绝执行');
    }
    const worker = this.workerFactory();
    this.workerMeta.set(worker, { ready: !this.useReadyHandshake });
    worker.onmessage = (event: MessageEvent) => void this.onMessage(event, worker);
    worker.onerror = (event: ErrorEvent) => this.onFatal(worker, event.message);
    return worker;
  }

  /** Worker 内未捕获异常或加载失败：该线程状态不可信，中断挂在其上的请求 */
  private onFatal(worker: Worker, message: string): void {
    const isShared = this.shared === worker;
    const poolIdx = this.standbyPool.indexOf(worker);
    if (poolIdx >= 0) this.standbyPool.splice(poolIdx, 1);
    const victims = [...this.pending.entries()].filter(([, p]) => p.worker === worker);
    victims.forEach(([vid, p]) => {
      this.pending.delete(vid);
      this.hosts.delete(vid);
      clearTimeout(p.timer);
      p.resolve({ id: vid, ok: false, error: `沙箱异常终止：${message}`, logs: [] }, false);
    });
    worker.terminate();
    if (isShared) this.shared = null;
  }

  private async onMessage(event: MessageEvent, worker: Worker): Promise<void> {
    const msg = event.data as {
      type?: string;
      req?: CapabilityCallRequest;
      res?: SandboxExecuteResponse;
    };
    if (!msg?.type) return;

    if (msg.type === 'ready') {
      const meta = this.workerMeta.get(worker);
      if (meta) meta.ready = true;
      else this.workerMeta.set(worker, { ready: true });
      // 将等待该 Worker 就绪的挂起任务正式切入「执行超时计时」并派发
      for (const [id, entry] of [...this.pending.entries()]) {
        if (entry.worker !== worker || !entry.starting) continue;
        entry.starting = false;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this.onTimeout(id), entry.timeoutMs);
        this.dispatchExecute(id, entry);
      }
      return;
    }

    if (msg.type === 'result' && msg.res) {
      const waiting = this.pending.get(msg.res.id);
      this.pending.delete(msg.res.id);
      // 仅在执行成功（ok === true）时触发待命池补新，失败/报错不自动补池
      waiting?.resolve(msg.res, msg.res.ok);
      return;
    }

    if (msg.type === 'capability' && msg.req) {
      const req = msg.req;
      const host = this.hosts.get(req.execId);
      const res: { id: number; ok: boolean; value?: unknown; error?: string } = {
        id: req.id,
        ok: false,
        error: '沙箱会话已失效',
      };
      if (host) {
        try {
          res.ok = true;
          res.value = await dispatchCapability(host, req.call, req.args ?? []);
        } catch (err) {
          res.ok = false;
          res.error = err instanceof Error ? err.message : String(err);
        }
      }
      // fire-and-forget 调用（id 为 0）无需回信；且线程可能已在此期间被回收
      if (req.id !== 0 && this.workerAlive(worker)) {
        worker.postMessage({ type: 'capability-result', res });
      }
    }
  }

  /** 已 terminate 的线程再 postMessage 会抛错，这里以是否仍被挂账来判断存活 */
  private workerAlive(worker: Worker): boolean {
    return (
      [...this.pending.values()].some((p) => p.worker === worker) ||
      this.shared === worker ||
      this.standbyPool.includes(worker)
    );
  }
}

let singleton: ScriptSandbox | null = null;

/**
 * 全局沙箱单例：同一页面共享数据线程池，避免多组件各自起线程。
 * 仅首次调用时的 options 生效（后续调用返回同一实例）。
 */
export function getScriptSandbox(options?: SandboxOptions): ScriptSandbox {
  if (!singleton) singleton = new ScriptSandbox(options);
  return singleton;
}

/** 场景切换 / 页面卸载时释放，确保上一场景的脚本不会继续运行 */
export function resetScriptSandbox(): void {
  singleton?.dispose();
  singleton = null;
}
