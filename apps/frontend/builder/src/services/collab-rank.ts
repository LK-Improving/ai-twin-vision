/**
 * 基于 Base62 词法序的轻量 Fractional Indexing（LexoRank）与 LIS 最小移动集算法。
 *
 * 设计目标：
 * - 用于 Yjs 多人协同下的 2D/3D 图层节点顺序、事件绑定与动作顺序、全局变量展示顺序。
 * - 使用 ASCII 严格递增的 Base62 字符集（`0-9A-Za-z`），支持任意深度的无限中点切分，
 *   无浮点精度耗尽问题。
 * - 所有 rank 遵循「不以 `'0'` 结尾」不变式，确保对任意 `a < b` 都能无条件构造 `a < mid < b`。
 * - 结合最长递增子序列（LIS），单次拖拽排序仅需更新被移动节点的 rank，实现并发拖拽无损合并
 *   与精准本地撤销。
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length; // 62
const MID_CHAR = DIGITS[Math.floor(BASE / 2)]; // 'V'
const MIN_CHAR = DIGITS[0]; // '0'

const CHAR_TO_VAL = new Map<string, number>();
for (let i = 0; i < BASE; i += 1) {
  CHAR_TO_VAL.set(DIGITS[i], i);
}

function charVal(ch: string | undefined): number {
  if (!ch) return 0;
  return CHAR_TO_VAL.get(ch) ?? 0;
}

/** 严格按 UTF-16 code unit（与 Base62 顺序一致）比较两个 rank */
export function compareRank(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 为基线数组下标（0, 1, 2, ...）生成确定性且严格递增的初始 rank。
 * - 固定前缀 `'M'` 两侧留有 `'0'..'L'`（前插）与 `'N'..'z'`（后插）充裕空间；
 * - 5 位 Base62 支持超过 9.16 亿个基线项；
 * - 末尾附加 `'V'` 保证满足「不以 `'0'` 结尾」不变式，且相邻两项之间可直接中点切分。
 */
export function rankFromIndex(index: number): string {
  const safe = Math.max(0, Math.floor(index)) + 1;
  let n = safe;
  let encoded = '';
  for (let i = 0; i < 5; i += 1) {
    encoded = DIGITS[n % BASE] + encoded;
    n = Math.floor(n / BASE);
  }
  return `M${encoded}${MID_CHAR}`;
}

/**
 * 在 `(prev, next)` 开区间内生成一个满足 `prev < mid < next` 的 rank。
 * - `prev === null` 表示无下界（前插到最前）；
 * - `next === null` 表示无上界（后插到最后）；
 * - 若调用方传入非法逆序或相等边界（并发碰撞），自动退化到 `prev + MID_CHAR` 保证不抛异常。
 */
export function rankBetween(prev: string | null, next: string | null): string {
  const safePrev = prev !== null && isValidRank(prev) ? prev : null;
  const safeNext = next !== null && isValidRank(next) ? next : null;

  if (safePrev === null && safeNext === null) return MID_CHAR;

  if (safePrev === null) {
    // 在 safeNext 之前插入：等价于 midpoint('', safeNext)
    return midpoint('', safeNext!);
  }

  if (safeNext === null) {
    // 在 safePrev 之后插入：尝试直接递增首个非最大字符，否则追加中点字符
    const lastCharVal = charVal(safePrev[0]);
    if (lastCharVal < BASE - 1) {
      const nextFirst = Math.ceil((lastCharVal + BASE - 1) / 2);
      if (nextFirst > lastCharVal) {
        return DIGITS[nextFirst];
      }
    }
    return midpoint(safePrev, null);
  }

  if (compareRank(safePrev, safeNext) >= 0) {
    return `${safePrev}${MID_CHAR}`;
  }

  return midpoint(safePrev, safeNext);
}

/**
 * 在开区间 `(a, b)` 内批量生成 `count` 个严格递增的 rank（采用平衡二分递归，防止单侧链式拉长）。
 */
export function generateRanksBetween(
  prev: string | null,
  next: string | null,
  count: number,
): string[] {
  if (count <= 0) return [];
  if (count === 1) return [rankBetween(prev, next)];
  const midIdx = Math.floor(count / 2);
  const midRank = rankBetween(prev, next);
  const left = generateRanksBetween(prev, midRank, midIdx);
  const right = generateRanksBetween(midRank, next, count - midIdx - 1);
  return [...left, midRank, ...right];
}

function midpoint(a: string, b: string | null): string {
  let prefix = '';
  let i = 0;

  for (;;) {
    const digA = i < a.length ? charVal(a[i]) : 0;
    const digB = b !== null ? (i < b.length ? charVal(b[i]) : 0) : BASE;

    if (digA === digB) {
      prefix += DIGITS[digA];
      i += 1;
      continue;
    }

    if (digB - digA > 1) {
      const mid = Math.floor((digA + digB) / 2);
      // 保证不会产生以 '0' 结尾的串（因为 digA >= 0 且 digB - digA > 1 ⇒ mid >= 1）
      return prefix + DIGITS[mid];
    }

    // 相邻字符（digB === digA + 1）：保留 digA，之后任意延长串都严格小于 b（b 后续有效上界变为 BASE）
    prefix += DIGITS[digA];
    i += 1;
    for (;;) {
      const tailA = i < a.length ? charVal(a[i]) : 0;
      if (BASE - tailA > 1) {
        const mid = Math.floor((tailA + BASE) / 2);
        return prefix + DIGITS[mid];
      }
      // tailA === BASE - 1 ('z')，只能继续保留并向下一位扩展
      prefix += DIGITS[tailA];
      i += 1;
    }
  }
}

/** 校验是否为合法的非空、不以 `'0'` 结尾的 Base62 rank 字符串 */
export function isValidRank(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value[value.length - 1] === MIN_CHAR) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!CHAR_TO_VAL.has(value[i])) return false;
  }
  return true;
}

/**
 * 计算将当前有序列表重排为 `targetIds` 所需的最小 rank 更新集合。
 *
 * 算法：
 * 1. 取每个节点当前的 rank（缺失则用基线顺序兜底）；
 * 2. 在 `targetIds` 上求「rank 严格递增」的最长递增子序列（LIS）作为不动锚点；
 * 3. 仅对非锚点节点，依据左右相邻锚点的 rank 批量生成严格递增的新 rank。
 *
 * 特性：
 * - 单次拖动 1 个节点到任意位置，仅返回该 1 个节点的 rank 更新；
 * - 若因离线并发出现相同 rank 碰撞，严格递增 LIS 会自动把碰撞项纳入重排并消除碰撞。
 */
export function computeMinimalRankUpdates(
  targetIds: string[],
  currentRanks: Map<string, string>,
): Map<string, string> {
  const n = targetIds.length;
  const updates = new Map<string, string>();
  if (n === 0) return updates;

  // 收集具有合法 rank 的项，按 targetIds 顺序构造 LIS（要求 rank 严格递增）
  const ranks: Array<string | null> = targetIds.map((id) => {
    const r = currentRanks.get(id);
    return isValidRank(r) ? r : null;
  });

  // 标准 O(n log n) 严格递增 LIS（记录在 targetIds 中的下标）
  const tailIndices: number[] = [];
  const prevIndex = new Int32Array(n).fill(-1);

  for (let i = 0; i < n; i += 1) {
    const r = ranks[i];
    if (r === null) continue;
    let lo = 0;
    let hi = tailIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const midRank = ranks[tailIndices[mid]]!;
      if (compareRank(midRank, r) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) {
      prevIndex[i] = tailIndices[lo - 1];
    }
    if (lo === tailIndices.length) {
      tailIndices.push(i);
    } else {
      tailIndices[lo] = i;
    }
  }

  const anchorIndices = new Set<number>();
  if (tailIndices.length > 0) {
    let cur = tailIndices[tailIndices.length - 1];
    while (cur !== -1) {
      anchorIndices.add(cur);
      cur = prevIndex[cur];
    }
  }

  // 遍历被锚点分割出的连续非锚点段，批量分配严格位于左右锚点之间的 rank
  let i = 0;
  while (i < n) {
    if (anchorIndices.has(i)) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < n && !anchorIndices.has(i)) {
      i += 1;
    }
    const end = i; // [start, end) 为非锚点段
    const leftRank = start > 0 ? (updates.get(targetIds[start - 1]) ?? ranks[start - 1]) : null;
    const rightRank = end < n ? ranks[end] : null;
    const generated = generateRanksBetween(leftRank, rightRank, end - start);
    for (let k = 0; k < generated.length; k += 1) {
      updates.set(targetIds[start + k], generated[k]);
    }
  }

  return updates;
}
