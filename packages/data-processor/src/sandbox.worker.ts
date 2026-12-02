/**
 * 脚本沙箱 Worker 入口：直接委托给自包含执行内核 `sandboxWorkerMain`。
 *
 * 说明：
 * - 浏览器主路径默认通过 `isolated-worker.ts` 在 `iframe[sandbox="allow-scripts"]` +
 *   严格 CSP（`connect-src 'none'`）+ `data:` Worker 中运行同一份 `sandboxWorkerMain`；
 * - 保留本文件以兼容无 DOM 环境回退及外部显式 `?worker` 消费方。
 */
import { CAPABILITY_ALLOWLIST } from './protocol';
import { sandboxWorkerMain } from './worker-runtime';

sandboxWorkerMain(CAPABILITY_ALLOWLIST);
