/**
 * 沙箱脚本静态守卫：提交执行前的第一道纵深防御。
 *
 * 定位说明（务必如实理解，不要当成完备边界）：
 * - 运行期隔离由「iframe sandbox + CSP（connect-src 'none'）+ data: Worker +
 *   严格模式 + 运行时全局自剥离 + 内建原型冻结」多层纵深防御共同保证；
 * - 本守卫的作用是「提前拦住绝大多数误用与越权尝试」并给出可读的编辑器提示；
 * - 任何单层都不被假设为充分。
 */

/** 需要拦截的标识符 / 模式及其理由 */
const FORBIDDEN_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(?:window|document|globalThis|self|top|parent|frames|navigator|location)\b/,
    reason: '沙箱内不存在宿主 DOM/环境对象',
  },
  {
    pattern: /\b(?:localStorage|sessionStorage|indexedDB|caches|cookie)\b/,
    reason: '禁止访问本地存储与 Cookie',
  },
  {
    pattern:
      /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|WebTransport|importScripts|sendBeacon|RTCPeerConnection)\b/,
    reason: '沙箱内禁止直连网络，请改用 ctx.request',
  },
  {
    pattern: /\b(?:eval|Function|constructor|__proto__|prototype|new\s+Function)\b/,
    reason: '禁止动态代码构造与原型链访问（沙箱逃逸路径）',
  },
  {
    pattern: /\b(?:require|module\.exports|process)\b|\bimport\s*\(/,
    reason: '沙箱内无模块系统与进程对象',
  },
  {
    pattern:
      /\b(?:Worker|SharedWorker|ServiceWorker|Atomics|SharedArrayBuffer|WebAssembly|MessageChannel|BroadcastChannel|FileReaderSync)\b/,
    reason: '禁止创建次级执行上下文',
  },
  { pattern: /\b(?:postMessage|onmessage)\b/, reason: '禁止直接与宿主通道通信' },
];

/**
 * 还原标识符中的 Unicode 转义（\uXXXX / \u{XXXXX}），防止通过 `fe\u0074ch` 绕过正则扫描。
 * 仅在 stripLiterals 剥离字面量后调用，不误伤普通字符串内容。
 */
function decodeUnicodeEscapes(code: string): string {
  return code
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * 剥离注释与字符串字面量，避免把示例文本、日志文案里的 `window` 误判为越权。
 *
 * 关键修复（阶段 1）：
 * - 对模板字符串 `` `...${expr}...` `` 只剥离纯文本片段，**完整保留 `${...}` 内的可执行表达式**，
 *   防止攻击者把 `fetch(...)` / `constructor` 藏在模板插值中绕过静态守卫。
 * - 支持 `${...}` 内嵌套对象字面量、嵌套字符串与嵌套模板串。
 */
export function stripLiterals(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  // 记录嵌套模板插值栈：每层保存当前 `${ ... }` 内尚未闭合的 `{` 计数
  const templateBraceStack: number[] = [];

  const scanTemplateChunk = (): void => {
    out += '""';
    while (i < n) {
      if (code[i] === '\\') {
        i += 2;
        continue;
      }
      if (code[i] === '$' && code[i + 1] === '{') {
        i += 2;
        templateBraceStack.push(0);
        out += ' ';
        return;
      }
      if (code[i] === '`') {
        i++;
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // 行注释
    if (ch === '/' && next === '/') {
      while (i < n && code[i] !== '\n') i++;
      out += ' ';
      continue;
    }

    // 块注释
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }

    // 单/双引号字符串（含转义）
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      out += '""';
      continue;
    }

    // 模板字符串起始
    if (ch === '`') {
      i++;
      scanTemplateChunk();
      continue;
    }

    // 若当前位于模板插值 `${...}` 内，跟踪 `{` / `}` 嵌套深度
    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1] += 1;
        out += ch;
        i++;
        continue;
      }
      if (ch === '}') {
        const depth = templateBraceStack[templateBraceStack.length - 1];
        if (depth === 0) {
          templateBraceStack.pop();
          out += ' ';
          i++;
          // 回到外层模板文本继续扫描，直到下一个 `${` 或闭合 `` ` ``
          scanTemplateChunk();
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
        out += ch;
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/** 扫描结果：命中的违规原因（去重后） */
export interface GuardIssue {
  reason: string;
}

/**
 * 静态扫描脚本，返回违规项。空数组代表通过。
 * 说明：条件表达式与转换脚本、事件脚本使用同一套规则，避免编辑器与运行时双标。
 */
export function scanScript(code: string): GuardIssue[] {
  if (!code || !code.trim()) return [];
  const normalized = decodeUnicodeEscapes(stripLiterals(code));
  const reasons = new Set<string>();
  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    if (pattern.test(normalized)) reasons.add(reason);
  }
  return [...reasons].map((reason) => ({ reason }));
}

/** 供编辑器直接展示的文案（一行一条） */
export function formatGuardIssues(issues: GuardIssue[]): string {
  return issues.map((i) => i.reason).join('；');
}
