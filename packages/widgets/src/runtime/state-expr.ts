/**
 * 安全属性表达式求值器（零 eval / new Function）。
 * 支持模板插值 `{{ expr }}`：
 * - 单一表达式如 `"{{ count * 2 }}"` 返回原生求值结果（number / boolean / string 等）；
 * - 混合文本如 `"当前区域：{{ activeZone }} ({{ count }})"` 返回插值后的字符串；
 * - 支持标识符/属性路径（`activeZone`、`vars.zone`、`items[0].name`）、
 *   字面量、加减乘除取模、比较运算、逻辑运算与三元运算符；
 * - 拒绝访问 `__proto__` / `prototype` / `constructor`，求值异常时回退原文本。
 */

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MUSTACHE_RE = /\{\{([\s\S]*?)\}\}/g;
const SINGLE_MUSTACHE_RE = /^\s*\{\{([\s\S]*?)\}\}\s*$/;

type TokenType = 'num' | 'str' | 'id' | 'op' | 'punct' | 'eof';

interface Token {
  type: TokenType;
  value: string;
}

const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '&&', '||']);
const THREE_CHAR_OPS = new Set(['===', '!==']);
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '%', '!', '<', '>', '?', ':']);
const PUNCT = new Set(['(', ')', '[', ']', '.']);

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = expr.length;
  while (i < len) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let str = '';
      i++;
      while (i < len && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < len) {
          i++;
          const esc = expr[i];
          str += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
        } else {
          str += expr[i];
        }
        i++;
      }
      if (expr[i] !== quote) throw new Error('unterminated string');
      i++;
      tokens.push({ type: 'str', value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(expr[i + 1]))) {
      let num = '';
      while (i < len && /[0-9.]/.test(expr[i])) {
        num += expr[i++];
      }
      if (!Number.isFinite(Number(num))) throw new Error('invalid number');
      tokens.push({ type: 'num', value: num });
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let id = '';
      while (i < len && /[a-zA-Z0-9_$]/.test(expr[i])) {
        id += expr[i++];
      }
      tokens.push({ type: 'id', value: id });
      continue;
    }
    const tri = expr.slice(i, i + 3);
    if (THREE_CHAR_OPS.has(tri)) {
      tokens.push({ type: 'op', value: tri });
      i += 3;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (PUNCT.has(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }
    throw new Error(`unexpected char: ${ch}`);
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly vars: Record<string, unknown>,
  ) {}

  private peek(): Token {
    return this.tokens[this.pos] ?? { type: 'eof', value: '' };
  }

  private next(): Token {
    return this.tokens[this.pos++] ?? { type: 'eof', value: '' };
  }

  private match(type: TokenType, value?: string): boolean {
    const t = this.peek();
    if (t.type !== type) return false;
    if (value !== undefined && t.value !== value) return false;
    this.pos++;
    return true;
  }

  parse(): unknown {
    const value = this.parseTernary();
    if (this.peek().type !== 'eof') throw new Error('unexpected trailing token');
    return value;
  }

  private parseTernary(): unknown {
    const cond = this.parseOr();
    if (this.match('op', '?')) {
      const whenTrue = this.parseTernary();
      if (!this.match('op', ':')) throw new Error('expected :');
      const whenFalse = this.parseTernary();
      return cond ? whenTrue : whenFalse;
    }
    return cond;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    while (this.match('op', '||')) {
      const right = this.parseAnd();
      left = left || right;
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseEquality();
    while (this.match('op', '&&')) {
      const right = this.parseEquality();
      left = left && right;
    }
    return left;
  }

  private parseEquality(): unknown {
    let left = this.parseComparison();
    while (
      this.peek().type === 'op' &&
      (this.peek().value === '===' ||
        this.peek().value === '!==' ||
        this.peek().value === '==' ||
        this.peek().value === '!=')
    ) {
      const op = this.next().value;
      const right = this.parseComparison();
      if (op === '===') left = left === right;
      else if (op === '!==') left = left !== right;
      else if (op === '==') left = left == right;
      else left = left != right;
    }
    return left;
  }

  private parseComparison(): unknown {
    let left = this.parseAdditive();
    while (
      this.peek().type === 'op' &&
      (this.peek().value === '<' ||
        this.peek().value === '<=' ||
        this.peek().value === '>' ||
        this.peek().value === '>=')
    ) {
      const op = this.next().value;
      const right = this.parseAdditive();
      const l = left as number | string;
      const r = right as number | string;
      if (op === '<') left = l < r;
      else if (op === '<=') left = l <= r;
      else if (op === '>') left = l > r;
      else left = l >= r;
    }
    return left;
  }

  private parseAdditive(): unknown {
    let left = this.parseMultiplicative();
    while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value;
      const right = this.parseMultiplicative();
      if (op === '+') {
        left =
          typeof left === 'string' || typeof right === 'string'
            ? `${left ?? ''}${right ?? ''}`
            : Number(left) + Number(right);
      } else {
        left = Number(left) - Number(right);
      }
    }
    return left;
  }

  private parseMultiplicative(): unknown {
    let left = this.parseUnary();
    while (
      this.peek().type === 'op' &&
      (this.peek().value === '*' || this.peek().value === '/' || this.peek().value === '%')
    ) {
      const op = this.next().value;
      const right = this.parseUnary();
      if (op === '*') left = Number(left) * Number(right);
      else if (op === '/') left = Number(right) === 0 ? 0 : Number(left) / Number(right);
      else left = Number(right) === 0 ? 0 : Number(left) % Number(right);
    }
    return left;
  }

  private parseUnary(): unknown {
    if (this.match('op', '!')) return !this.parseUnary();
    if (this.match('op', '-')) return -Number(this.parseUnary());
    if (this.match('op', '+')) return +Number(this.parseUnary());
    return this.parseMember();
  }

  private parseMember(): unknown {
    let value = this.parsePrimary();
    while (
      this.peek().type === 'punct' &&
      (this.peek().value === '.' || this.peek().value === '[')
    ) {
      if (this.match('punct', '.')) {
        const prop = this.next();
        if (prop.type !== 'id') throw new Error('expected property name');
        value = readSafeProp(value, prop.value);
      } else if (this.match('punct', '[')) {
        const index = this.parseTernary();
        if (!this.match('punct', ']')) throw new Error('expected ]');
        value = readSafeProp(value, String(index));
      }
    }
    return value;
  }

  private parsePrimary(): unknown {
    const t = this.peek();
    if (t.type === 'num') {
      this.next();
      return Number(t.value);
    }
    if (t.type === 'str') {
      this.next();
      return t.value;
    }
    if (t.type === 'id') {
      this.next();
      if (t.value === 'true') return true;
      if (t.value === 'false') return false;
      if (t.value === 'null') return null;
      if (t.value === 'undefined') return undefined;
      if (t.value === 'vars') return this.vars;
      if (FORBIDDEN_KEYS.has(t.value)) return undefined;
      return Object.prototype.hasOwnProperty.call(this.vars, t.value)
        ? this.vars[t.value]
        : undefined;
    }
    if (this.match('punct', '(')) {
      const inner = this.parseTernary();
      if (!this.match('punct', ')')) throw new Error('expected )');
      return inner;
    }
    throw new Error(`unexpected token: ${t.value || t.type}`);
  }
}

function readSafeProp(target: unknown, key: string): unknown {
  if (target == null || FORBIDDEN_KEYS.has(key)) return undefined;
  if (typeof target !== 'object') return undefined;
  if (Array.isArray(target)) {
    const idx = Number(key);
    return Number.isInteger(idx) ? target[idx] : key === 'length' ? target.length : undefined;
  }
  return Object.prototype.hasOwnProperty.call(target, key)
    ? (target as Record<string, unknown>)[key]
    : undefined;
}

/** 对单个纯表达式求值（不含 `{{ }}`），异常时返回 `{ ok: false }` */
export function evaluateStateExpr(
  expr: string,
  vars: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false } {
  const trimmed = expr.trim();
  if (!trimmed) return { ok: true, value: '' };
  try {
    const tokens = tokenize(trimmed);
    const value = new ExprParser(tokens, vars).parse();
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

/** 解析单个字符串或嵌套值中的 `{{ expr }}` 模板 */
export function resolveTemplateValue(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return value;
    const single = SINGLE_MUSTACHE_RE.exec(value);
    if (single) {
      const res = evaluateStateExpr(single[1], vars);
      return res.ok ? res.value : value;
    }
    return value.replace(MUSTACHE_RE, (raw, expr: string) => {
      const res = evaluateStateExpr(expr, vars);
      if (!res.ok) return raw;
      return res.value == null ? '' : String(res.value);
    });
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const resolved = resolveTemplateValue(item, vars);
      if (resolved !== item) changed = true;
      return resolved;
    });
    return changed ? next : value;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === '__data') {
        out[k] = v;
        continue;
      }
      const resolved = resolveTemplateValue(v, vars);
      if (resolved !== v) changed = true;
      out[k] = resolved;
    }
    return changed ? out : value;
  }
  return value;
}

/** 批量解析组件 props 中的 `{{ expr }}` 表达式 */
export function resolveTemplateProps(
  props: Record<string, unknown>,
  vars?: Record<string, unknown>,
): Record<string, unknown> {
  if (!vars) return props;
  return resolveTemplateValue(props, vars) as Record<string, unknown>;
}

/**
 * 评估节点条件显隐表达式（visibleExpr）。
 * - 空表达式默认可见（true）；
 * - 支持纯表达式（如 `activePage === '环保监管'`）与带 `{{ }}` 的写法；
 * - 表达式语法不完整或求值失败时回退为 true，避免编辑途中组件意外消失。
 */
export function evaluateVisibleExpr(
  expr: string | undefined,
  vars?: Record<string, unknown>,
): boolean {
  const raw = expr?.trim();
  if (!raw || !vars) return true;
  const unwrapped = SINGLE_MUSTACHE_RE.exec(raw);
  const target = unwrapped ? unwrapped[1].trim() : raw;
  if (!target) return true;
  const res = evaluateStateExpr(target, vars);
  if (!res.ok) return true;
  return Boolean(res.value);
}
