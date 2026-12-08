/**
 * 沙箱 Worker 自包含执行内核（零外部模块引用）。
 *
 * 设计约束：
 * - `sandboxWorkerMain` 必须保持 100% 自包含（函数体内不得引用任何模块级变量、import 或外部辅助函数），
 *   使其既可直接被 `sandbox.worker.ts` 调用，也可通过 `Function.prototype.toString()` 序列化为
 *   经典脚本源码，注入到 `iframe[sandbox="allow-scripts"]` + CSP + `data:` Worker 中运行。
 *
 * 纵深防御（不依赖单一层）：
 * 1. 启动前闭包保留沙箱基础设施必需引用（postMessage / setTimeout / JSON / Function）；
 * 2. 锁死 Function / AsyncFunction / GeneratorFunction / AsyncGeneratorFunction 的 constructor，
 *    cspell:disable-next-line
 *    切断 `(() => {})['con'+'structor']` 等原型链逃逸；
 * 3. 冻结内建对象与原型（Object.prototype / Array.prototype 等），杜绝共享 Worker 跨脚本污染；
 * 4. 沿 `self` 及其原型链硬删除/锁死所有网络、存储、次级上下文与通道 API；
 * 5. 用户脚本在 `"use strict"` 下执行，嵌套普通函数 `this === undefined`，并以形参显式遮蔽全局名。
 */

export function sandboxWorkerMain(allowlistItems: readonly string[]): void {
  const _self = self as unknown as Record<string, unknown> & {
    postMessage(message: unknown): void;
    addEventListener(type: string, listener: (event: MessageEvent) => void): void;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };

  // 1. 闭包私有保存沙箱基础设施引用（在 lockdown 之前）
  const _postMessage = _self.postMessage.bind(_self);
  const _addEventListener = _self.addEventListener.bind(_self);
  const _setTimeout = _self.setTimeout.bind(_self);
  const _clearTimeout = _self.clearTimeout.bind(_self);
  const _JSONStringify = JSON.stringify;
  const _JSONParse = JSON.parse;
  const _ObjectDefineProperty = Object.defineProperty;
  const _ObjectFreeze = Object.freeze;
  const _ObjectGetPrototypeOf = Object.getPrototypeOf;
  const _ObjectKeys = Object.keys;
  const _Function = Function;
  const _Promise = Promise;
  const _Error = Error;
  const _TypeError = TypeError;
  const _Map = Map;
  const _Set = Set;
  const _Proxy = Proxy;

  const allowlist = new _Set<string>(allowlistItems);
  const CALL_TIMEOUT_MS = 5000;

  // 2. 需要从 Worker 全局对象及原型链上剥离、并在编译形参中遮蔽的危险全局名
  const SHADOWED_GLOBALS: readonly string[] = [
    'globalThis',
    'self',
    'window',
    'document',
    'top',
    'parent',
    'frames',
    'fetch',
    'Request',
    'Response',
    'Headers',
    'XMLHttpRequest',
    'XMLHttpRequestEventTarget',
    'XMLHttpRequestUpload',
    'WebSocket',
    'EventSource',
    'WebTransport',
    'importScripts',
    'navigator',
    'location',
    'indexedDB',
    'caches',
    'Cache',
    'CacheStorage',
    'BroadcastChannel',
    'MessageChannel',
    'MessagePort',
    'Worker',
    'SharedWorker',
    'ServiceWorker',
    'WebAssembly',
    'Atomics',
    'SharedArrayBuffer',
    'FileReaderSync',
    'postMessage',
    'onmessage',
    'onmessageerror',
    'addEventListener',
    'removeEventListener',
    'dispatchEvent',
    'close',
    'eval',
    'Function',
    'setTimeout',
    'setInterval',
    'clearTimeout',
    'clearInterval',
    'queueMicrotask',
  ];

  // 3. 安全锁死辅助函数
  function lockProperty(target: object, prop: string): void {
    try {
      _ObjectDefineProperty(target, prop, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      try {
        delete (target as Record<string, unknown>)[prop];
      } catch {
        // 不可配置且不可删除的宿主属性（如 self / location），由形参遮蔽与外层 CSP 兜底
      }
    }
  }

  function safeFreeze(target: unknown): void {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
    try {
      _ObjectFreeze(target);
    } catch {
      // 某些宿主对象不允许冻结，忽略即可
    }
  }

  // 4. 在注册任何用户执行前先挂好消息监听
  const pendingCalls = new _Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let callSeq = 0;

  function toSafeJson(value: unknown): unknown {
    if (value === undefined) return undefined;
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw new _TypeError('沙箱只允许传递纯数据（不支持函数与 symbol）');
    }
    const serialized = _JSONStringify(value);
    return serialized === undefined ? undefined : _JSONParse(serialized);
  }

  function callCapability(execId: number, call: string, args: unknown[]): Promise<unknown> {
    return new _Promise((resolve, reject) => {
      let payload: unknown[];
      try {
        payload = toSafeJson(args) as unknown[];
      } catch (err) {
        reject(err instanceof _Error ? err : new _Error(String(err)));
        return;
      }
      const id = ++callSeq;
      const timer = _setTimeout(() => {
        pendingCalls.delete(id);
        reject(new _Error(`能力调用超时：${call}`));
      }, CALL_TIMEOUT_MS);
      pendingCalls.set(id, { resolve, reject, timer });
      _postMessage({ type: 'capability', req: { id, execId, call, args: payload } });
    });
  }

  function fireAndForget(execId: number, call: string, args: unknown[]): void {
    try {
      const payload = toSafeJson(args) as unknown[];
      _postMessage({ type: 'capability', req: { id: 0, execId, call, args: payload } });
    } catch {
      // 日志/变量写回序列化失败不影响主流程
    }
  }

  function buildCtx(execId: number, variables: Record<string, unknown>): unknown {
    const variablesView = new _Proxy(variables, {
      set(target, key, value) {
        target[key as string] = value;
        fireAndForget(execId, 'setVar', [key, value]);
        return true;
      },
    });

    const namespace = (head: string) =>
      new _Proxy(
        {},
        {
          get:
            (_t, method) =>
            (...args: unknown[]) =>
              callCapability(execId, `${head}.${String(method)}`, args),
        },
      );

    return new _Proxy(
      {},
      {
        get: (_t, prop) => {
          const name = String(prop);
          if (name === 'variables') return variablesView;
          if (name === 'then') return undefined;
          if (allowlist.has(name))
            return (...args: unknown[]) => callCapability(execId, name, args);
          return namespace(name);
        },
      },
    );
  }

  function safeStringify(value: unknown): string {
    try {
      return _JSONStringify(value) ?? String(value);
    } catch {
      return '[unserializable]';
    }
  }

  function describeError(err: unknown): string {
    if (err instanceof _Error) return `${err.name}: ${err.message}`;
    return String(err);
  }

  // 5. 严格模式编译：消灭 with(__scope) 与非严格嵌套 this 泄漏
  // 注：严格模式下形参名不可为 `eval`，`eval` 由下方全局锁死与静态守卫共同阻断
  const paramShadowNames = SHADOWED_GLOBALS.filter((name) => name !== 'eval');
  const argNames = ['data', 'ctx', 'console', 'sleep', ...paramShadowNames];

  function formatDate(ts: number, format = 'YYYY-MM-DD HH:mm:ss'): string {
    const date = new Date(ts);
    if (!Number.isFinite(date.getTime())) throw new _TypeError('时间戳无效');
    const fields: Record<string, string> = {
      YYYY: String(date.getFullYear()).padStart(4, '0'),
      MM: String(date.getMonth() + 1).padStart(2, '0'),
      DD: String(date.getDate()).padStart(2, '0'),
      HH: String(date.getHours()).padStart(2, '0'),
      mm: String(date.getMinutes()).padStart(2, '0'),
      ss: String(date.getSeconds()).padStart(2, '0'),
    };
    return format.replace(/YYYY|MM|DD|HH|mm|ss/g, (token) => fields[token]);
  }
  const shadowedArgs = paramShadowNames.map(() => undefined);

  function compileAndRun(
    kind: 'transform' | 'dataScript' | 'expression' | 'script',
    code: string,
    data: unknown,
    ctx: unknown,
    consoleObj: unknown,
    sleepFn: (ms: number) => Promise<void>,
  ): Promise<unknown> {
    const statement = kind === 'expression' ? `return (${code});` : code;
    const body = `"use strict"; return (async function () {\n${statement}\n}).call(undefined);`;
    try {
      if (kind === 'dataScript') {
        const snapshot = data as { now: number; prev?: unknown; vars?: Record<string, unknown> };
        const frozenVars = _ObjectFreeze(
          snapshot.vars && typeof snapshot.vars === 'object' ? { ...snapshot.vars } : {},
        );
        const context = _ObjectFreeze({
          now: snapshot.now,
          prev: snapshot.prev,
          vars: frozenVars,
          formatDate,
        });
        const factory = new _Function(
          'ctx',
          'formatDate',
          'console',
          ...paramShadowNames,
          body,
        ) as (...args: unknown[]) => Promise<unknown>;
        return factory(context, formatDate, consoleObj, ...shadowedArgs).catch((err: unknown) => {
          const line = err instanceof _Error ? /<anonymous>:(\d+):\d+/.exec(err.stack ?? '') : null;
          throw line && Number(line[1]) > 3
            ? new _Error(`第 ${Number(line[1]) - 3} 行：${describeError(err)}`)
            : err;
        });
      }
      const factory = new _Function(...argNames, body) as (...args: unknown[]) => Promise<unknown>;
      return factory(data, ctx, consoleObj, sleepFn, ...shadowedArgs);
    } catch (err) {
      return _Promise.reject(err);
    }
  }

  async function execute(req: {
    id: number;
    kind: 'transform' | 'dataScript' | 'expression' | 'script';
    code: string;
    data?: unknown;
    variables?: Record<string, unknown>;
  }): Promise<{
    id: number;
    ok: boolean;
    value?: unknown;
    error?: string;
    logs: string[];
    variablesPatch?: Record<string, unknown>;
  }> {
    const logs: string[] = [];
    const variables = { ...(req.variables ?? {}) };
    const consoleForward = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'object' ? safeStringify(a) : String(a))).join(' '));
    };
    const consoleObj = _ObjectFreeze({
      log: consoleForward,
      info: consoleForward,
      warn: consoleForward,
      error: consoleForward,
    });
    const sleepFn = (ms: number) =>
      new _Promise<void>((r) => {
        _setTimeout(r, Math.min(Math.max(Number(ms) || 0, 0), 1000));
      });

    try {
      const value = await compileAndRun(
        req.kind,
        req.code,
        req.data,
        req.kind === 'dataScript' ? undefined : buildCtx(req.id, variables),
        consoleObj,
        sleepFn,
      );
      let safeValue: unknown;
      try {
        safeValue = toSafeJson(value);
      } catch (err) {
        return {
          id: req.id,
          ok: false,
          error: err instanceof _Error ? err.message : String(err),
          logs,
        };
      }
      const variablesPatch =
        _ObjectKeys(variables).length > 0
          ? (toSafeJson(variables) as Record<string, unknown>)
          : undefined;
      return {
        id: req.id,
        ok: true,
        value: safeValue,
        logs,
        variablesPatch,
      };
    } catch (err) {
      return { id: req.id, ok: false, error: describeError(err), logs };
    }
  }

  _addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as { type?: string } & Record<string, unknown>;
    if (!msg) return;

    if (msg.type === 'execute') {
      const req = msg as unknown as {
        id: number;
        kind: 'transform' | 'dataScript' | 'expression' | 'script';
        code: string;
        data?: unknown;
        variables?: Record<string, unknown>;
      };
      void execute(req).then((res) => _postMessage({ type: 'result', res }));
      return;
    }

    if (msg.type === 'capability-result') {
      const res = msg.res as { id: number; ok: boolean; value?: unknown; error?: string };
      const waiting = pendingCalls.get(res.id);
      if (!waiting) return;
      pendingCalls.delete(res.id);
      _clearTimeout(waiting.timer);
      if (res.ok) waiting.resolve(res.value);
      else waiting.reject(new _Error(res.error ?? `能力调用失败：#${res.id}`));
      return;
    }
  });

  // 6. Lockdown：锁死构造器逃逸 + 冻结内建原型 + 剥离 Worker 全局宿主能力
  const asyncFnProto = _ObjectGetPrototypeOf(async function () {});
  const genFnProto = _ObjectGetPrototypeOf(function* () {});
  const asyncGenFnProto = _ObjectGetPrototypeOf(async function* () {});

  for (const fnProto of [Function.prototype, asyncFnProto, genFnProto, asyncGenFnProto]) {
    if (fnProto) {
      lockProperty(fnProto, 'constructor');
      safeFreeze(fnProto);
    }
  }

  // 冻结内建对象与原型，彻底防止共享 Worker 原型污染
  const intrinsicsToFreeze: unknown[] = [
    Object.prototype,
    Array.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    RegExp.prototype,
    Date.prototype,
    Map.prototype,
    Set.prototype,
    WeakMap.prototype,
    WeakSet.prototype,
    Promise.prototype,
    Error.prototype,
    TypeError.prototype,
    RangeError.prototype,
    SyntaxError.prototype,
    ReferenceError.prototype,
    Symbol.prototype,
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Date,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Error,
    TypeError,
    RangeError,
    Symbol,
    Reflect,
    typeof Intl !== 'undefined' ? Intl : undefined,
    typeof URL !== 'undefined' ? URL : undefined,
    typeof URL !== 'undefined' ? URL.prototype : undefined,
    typeof ArrayBuffer !== 'undefined' ? ArrayBuffer : undefined,
    typeof ArrayBuffer !== 'undefined' ? ArrayBuffer.prototype : undefined,
    typeof Uint8Array !== 'undefined' ? Uint8Array : undefined,
    typeof Uint8Array !== 'undefined' ? Uint8Array.prototype : undefined,
    typeof performance !== 'undefined' ? performance : undefined,
  ];
  for (const item of intrinsicsToFreeze) {
    safeFreeze(item);
  }

  // 沿 self 原型链剥离所有危险全局属性
  let cur: object | null = _self;
  while (cur && cur !== Object.prototype) {
    for (const prop of SHADOWED_GLOBALS) {
      if (prop in cur) {
        lockProperty(cur, prop);
      }
    }
    cur = _ObjectGetPrototypeOf(cur);
  }

  _postMessage({ type: 'ready' });
}
