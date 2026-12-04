import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import { setupRequestAdapter } from './services/request';
import './styles/index.css';

const app = createApp(App);

app.use(createPinia());
app.use(router);

// 启用本地 Mock 适配器（VITE_USE_MOCK=true）
setupRequestAdapter();

/** 只忽略浏览器这两条无害噪声，其余文案即使提到 ResizeObserver 也要进诊断。 */
const BENIGN_RESIZE_OBSERVER = new Set([
  'ResizeObserver loop completed with undelivered notifications.',
  'ResizeObserver loop limit exceeded',
]);

function isBenignResizeObserver(value: unknown): boolean {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  return BENIGN_RESIZE_OBSERVER.has(text.trim());
}

interface DiagnosticEntry {
  info: string;
  text: string;
}

/**
 * 右下角诊断：可折叠、关闭、复制、清空。
 * 不铺满底部，避免挡住状态栏和画布。
 */
function createDiagnostics() {
  const entries: DiagnosticEntry[] = [];
  let collapsed = false;
  let dismissed = false;
  let box: HTMLElement | null = null;

  function format(err: unknown): string {
    return err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  }

  function render(): void {
    if (typeof document === 'undefined') return;
    if (dismissed || entries.length === 0) {
      box?.remove();
      box = null;
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.id = '__app_error_overlay__';
      box.setAttribute('role', 'region');
      box.setAttribute('aria-label', '运行时诊断');
      box.setAttribute(
        'style',
        [
          'position:fixed',
          'right:16px',
          'bottom:48px',
          'z-index:99999',
          'width:min(380px,calc(100vw - 32px))',
          'max-height:40vh',
          'display:flex',
          'flex-direction:column',
          'background:#3f1515',
          'color:#fff',
          'border:1px solid rgba(255,255,255,0.16)',
          'border-radius:10px',
          'box-shadow:0 8px 24px rgba(0,0,0,0.28)',
          'font:12px/1.5 ui-monospace,monospace',
          'overflow:hidden',
        ].join(';'),
      );
      document.body.appendChild(box);
    }
    box.replaceChildren();

    const bar = document.createElement('div');
    bar.setAttribute(
      'style',
      'display:flex;align-items:center;gap:6px;padding:6px 8px;background:#5c1a1a',
    );
    const title = document.createElement('span');
    title.textContent = `诊断 ${entries.length}`;
    title.setAttribute('style', 'flex:1;font-weight:600');
    bar.append(
      title,
      action('折叠', toggleCollapse, collapsed ? '展开' : '折叠'),
      action('复制', copyAll, '复制错误'),
      action('清空', clearAll, '清空'),
      action('关闭', dismiss, '关闭'),
    );
    box.append(bar);

    if (!collapsed) {
      const body = document.createElement('div');
      body.setAttribute('style', 'overflow:auto;padding:8px 10px;white-space:pre-wrap');
      for (const entry of entries) {
        const item = document.createElement('div');
        item.setAttribute('style', 'padding:6px 0;border-top:1px solid rgba(255,255,255,0.12)');
        item.textContent = `${entry.info}\n${entry.text}`;
        body.append(item);
      }
      box.append(body);
    }
  }

  function action(name: string, onClick: () => void, label: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-label', label);
    button.dataset.action = name;
    button.setAttribute(
      'style',
      'border:0;border-radius:6px;background:rgba(255,255,255,0.12);color:#fff;padding:2px 8px;cursor:pointer',
    );
    button.addEventListener('click', onClick);
    return button;
  }

  function toggleCollapse(): void {
    collapsed = !collapsed;
    render();
  }

  function clearAll(): void {
    entries.length = 0;
    dismissed = false;
    render();
  }

  function dismiss(): void {
    dismissed = true;
    render();
  }

  async function copyAll(): Promise<void> {
    const text = entries.map((entry) => `${entry.info}\n${entry.text}`).join('\n\n');
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
  }

  return {
    push(err: unknown, info: string): void {
      if (isBenignResizeObserver(err)) return;
      dismissed = false;
      entries.push({ info, text: format(err) });
      if (entries.length > 20) entries.shift();
      render();
    },
  };
}

const diagnostics = createDiagnostics();

app.config.errorHandler = (err, _instance, info) => {
  if (isBenignResizeObserver(err)) return;
  // eslint-disable-next-line no-console
  console.error('[global error]', err, info);
  diagnostics.push(err, info);
};

window.addEventListener('unhandledrejection', (event) => {
  if (isBenignResizeObserver(event.reason)) return;
  // eslint-disable-next-line no-console
  console.error('[unhandledrejection]', event.reason);
  diagnostics.push(event.reason, 'unhandledrejection');
});
window.addEventListener('error', (event) => {
  if (isBenignResizeObserver(event.message) || isBenignResizeObserver(event.error)) return;
  if (!event.message && !event.error) return;
  // eslint-disable-next-line no-console
  console.error('[window error]', event.message || event.error);
  diagnostics.push(event.error ?? event.message, 'window.error');
});

app.mount('#app');
