/**
 * 浏览器内核级隔离 Worker 宿主：
 * 通过不可见 `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`，处于 `null` 不透明源）
 * + 严格 CSP（`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data:; connect-src 'none'; worker-src data:`）
 * + `data:` URL Worker 运行自包含沙箱内核，并用独立 `MessageChannel` 与宿主通信。
 *
 * 为什么需要这一层：
 * - 即使攻击者通过未知手段绕过静态守卫与 JS 运行时自剥离（例如语言级动态 `import("http://...")`），
 *   浏览器内核仍会在网络层硬阻断 `fetch`、`XHR`、`WebSocket`、`EventSource`、`importScripts` 与 `import()`；
 * - 不透明源 (`null`) 保证脚本天生拿不到宿主 Cookie / localStorage / IndexedDB，也无法携带同源凭据；
 * - 对调用方暴露标准 `Worker` 最小子集接口（`postMessage` / `terminate` / `onmessage` / `onerror`），
 *   可直接作为 `ScriptSandbox` 的默认 Worker 工厂。
 */
import { CAPABILITY_ALLOWLIST } from './protocol';
import { sandboxWorkerMain } from './worker-runtime';

/** 沙箱 iframe 严格 CSP：阻断一切网络连接与外链脚本加载，仅允许 data: Worker 与严格模式脚本编译 */
const SANDBOX_IFRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data:; connect-src 'none'; worker-src data:;";

/** 生成自包含的经典脚本 Worker 源码 */
export function buildSandboxWorkerSource(): string {
  return `(${sandboxWorkerMain.toString()})(${JSON.stringify(CAPABILITY_ALLOWLIST)});`;
}

/** 构造 iframe srcdoc：收到宿主的 MessagePort 与 workerCode 后启动 data: Worker 并透传消息 */
function buildIframeSrcdoc(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_IFRAME_CSP}"></head><body><script>
(function () {
  var port = null;
  var worker = null;
  function cleanup() {
    if (worker) {
      try { worker.terminate(); } catch (e) {}
      worker = null;
    }
    if (port) {
      try { port.close(); } catch (e) {}
      port = null;
    }
  }
  window.addEventListener('message', function onInit(ev) {
    if (!ev.data || ev.data.__dtSandboxInit !== true || !ev.ports || !ev.ports[0]) return;
    window.removeEventListener('message', onInit);
    port = ev.ports[0];
    try {
      var url = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(ev.data.workerSource);
      worker = new Worker(url);
      worker.onmessage = function (wev) {
        if (port) port.postMessage({ __kind: 'msg', data: wev.data });
      };
      worker.onerror = function (wev) {
        if (port) {
          port.postMessage({
            __kind: 'err',
            message: (wev && wev.message) ? String(wev.message) : '沙箱 Worker 执行异常',
          });
        }
      };
      port.onmessage = function (pev) {
        var payload = pev.data;
        if (!payload) return;
        if (payload.__ctl === 'terminate') {
          cleanup();
          return;
        }
        if (payload.__ctl === 'post' && worker) {
          worker.postMessage(payload.data);
        }
      };
      port.postMessage({ __kind: 'iframe-ready' });
    } catch (err) {
      if (port) {
        port.postMessage({
          __kind: 'err',
          message: err && err.message ? String(err.message) : String(err),
        });
      }
      cleanup();
    }
  });
})();
</script></body></html>`;
}

/** 判断当前运行环境是否具备创建隔离 iframe + Worker 的能力 */
export function canCreateIsolatedWorker(): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof MessageChannel !== 'undefined' &&
    Boolean(document.body || document.documentElement)
  );
}

/**
 * 创建一个受 `sandbox="allow-scripts"` + CSP 保护的隔离 Worker 代理。
 * 实现 `Worker` 最小兼容接口，供 `ScriptSandbox` 无缝接入。
 */
export function createIsolatedWorker(workerSource = buildSandboxWorkerSource()): Worker {
  const hostContainer = document.body ?? document.documentElement;
  if (!hostContainer) {
    throw new Error('当前文档未就绪，无法创建隔离沙箱容器');
  }

  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.display = 'none';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';

  const channel = new MessageChannel();
  const port = channel.port1;
  const queuedMessages: unknown[] = [];
  let ready = false;
  let terminated = false;

  const proxy = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    postMessage(data: unknown): void {
      if (terminated) return;
      if (!ready) {
        queuedMessages.push(data);
        return;
      }
      port.postMessage({ __ctl: 'post', data });
    },
    terminate(): void {
      if (terminated) return;
      terminated = true;
      queuedMessages.length = 0;
      try {
        port.postMessage({ __ctl: 'terminate' });
      } catch {
        // 端口可能已关闭
      }
      try {
        port.close();
      } catch {
        // ignore
      }
      iframe.onload = null;
      iframe.remove();
    },
  };

  port.onmessage = (event: MessageEvent) => {
    if (terminated) return;
    const payload = event.data as { __kind?: string; data?: unknown; message?: string } | undefined;
    if (!payload) return;

    if (payload.__kind === 'iframe-ready') {
      ready = true;
      while (queuedMessages.length > 0 && !terminated) {
        const next = queuedMessages.shift();
        port.postMessage({ __ctl: 'post', data: next });
      }
      return;
    }

    if (payload.__kind === 'msg') {
      proxy.onmessage?.({ data: payload.data } as MessageEvent);
      return;
    }

    if (payload.__kind === 'err') {
      proxy.onerror?.({ message: payload.message ?? '沙箱异常' } as ErrorEvent);
    }
  };

  iframe.onload = () => {
    if (terminated) return;
    const win = iframe.contentWindow;
    if (!win) {
      proxy.onerror?.({ message: '无法访问隔离沙箱窗口' } as ErrorEvent);
      return;
    }
    win.postMessage({ __dtSandboxInit: true, workerSource }, '*', [channel.port2]);
  };

  iframe.srcdoc = buildIframeSrcdoc();
  hostContainer.appendChild(iframe);

  return proxy as unknown as Worker;
}
