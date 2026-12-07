import { describe, expect, it } from 'vitest';
import {
  compareRank,
  computeMinimalRankUpdates,
  generateRanksBetween,
  isValidRank,
  rankBetween,
  rankFromIndex,
} from '@/services/collab-rank';

describe('collab-rank（Base62 Fractional Indexing 与 LIS 最小移动集）', () => {
  it('rankFromIndex 严格递增且所有结果均合法', () => {
    let prev = rankFromIndex(0);
    expect(isValidRank(prev)).toBe(true);
    for (let i = 1; i <= 500; i += 1) {
      const curr = rankFromIndex(i);
      expect(isValidRank(curr)).toBe(true);
      expect(compareRank(prev, curr)).toBeLessThan(0);
      prev = curr;
    }
  });

  it('rankBetween 支持连续 500 次前插、后插与反复中点切分，永不碰撞且不以 0 结尾', () => {
    // 1. 连续前插 500 次
    let head = rankFromIndex(0);
    for (let i = 0; i < 500; i += 1) {
      const nextHead = rankBetween(null, head);
      expect(isValidRank(nextHead)).toBe(true);
      expect(compareRank(nextHead, head)).toBeLessThan(0);
      head = nextHead;
    }

    // 2. 连续后插 500 次
    let tail = rankFromIndex(10);
    for (let i = 0; i < 500; i += 1) {
      const nextTail = rankBetween(tail, null);
      expect(isValidRank(nextTail)).toBe(true);
      expect(compareRank(tail, nextTail)).toBeLessThan(0);
      tail = nextTail;
    }

    // 3. 同一对相邻基线 rank 之间连续反复二分切分 500 次
    let left = rankFromIndex(0);
    const right = rankFromIndex(1);
    for (let i = 0; i < 500; i += 1) {
      const mid = rankBetween(left, right);
      expect(isValidRank(mid)).toBe(true);
      expect(compareRank(left, mid)).toBeLessThan(0);
      expect(compareRank(mid, right)).toBeLessThan(0);
      left = mid;
    }
  });

  it('generateRanksBetween 批量生成严格递增 rank 且处理边界字符', () => {
    const batch = generateRanksBetween('01', '02', 15);
    expect(batch).toHaveLength(15);
    let prev = '01';
    for (const r of batch) {
      expect(isValidRank(r)).toBe(true);
      expect(compareRank(prev, r)).toBeLessThan(0);
      expect(compareRank(r, '02')).toBeLessThan(0);
      prev = r;
    }

    // 极端后界 'z' 后插
    const afterZ = rankBetween('z', null);
    expect(isValidRank(afterZ)).toBe(true);
    expect(compareRank('z', afterZ)).toBeLessThan(0);

    // CR #10：非法空串 / 全 '0' 边界安全兜底，不死循环且返回合法 rank
    expect(isValidRank(rankBetween(null, ''))).toBe(true);
    expect(isValidRank(rankBetween(null, '0'))).toBe(true);
    expect(isValidRank(rankBetween(null, '000'))).toBe(true);
    expect(isValidRank(rankBetween('0', '0'))).toBe(true);
  });

  it('computeMinimalRankUpdates 单次拖拽仅修改 1 个节点，且支持并发排序无损合并与碰撞解开', () => {
    const baseRanks = new Map<string, string>([
      ['A', rankFromIndex(0)],
      ['B', rankFromIndex(1)],
      ['C', rankFromIndex(2)],
      ['D', rankFromIndex(3)],
    ]);

    // 用户 1：把 D 拖到 A 和 B 之间 → [A, D, B, C]
    const updatesUser1 = computeMinimalRankUpdates(['A', 'D', 'B', 'C'], baseRanks);
    expect([...updatesUser1.keys()]).toEqual(['D']);

    // 用户 2（并发，基于同一基线）：把 C 拖到最前 → [C, A, B, D]
    const updatesUser2 = computeMinimalRankUpdates(['C', 'A', 'B', 'D'], baseRanks);
    expect([...updatesUser2.keys()]).toEqual(['C']);

    // 合并两者更新后，顺序无损融合为 [C, A, D, B]
    const merged = new Map<string, string>([...baseRanks, ...updatesUser1, ...updatesUser2]);
    const sortedIds = [...merged.entries()]
      .sort((a, b) => compareRank(a[1], b[1]) || a[0].localeCompare(b[0]))
      .map(([id]) => id);
    expect(sortedIds).toEqual(['C', 'A', 'D', 'B']);

    // 碰撞场景：两个节点拥有相同 rank，重排自动将其解开为严格递增
    const collided = new Map<string, string>([
      ['X', 'V'],
      ['Y', 'V'],
      ['Z', 'a'],
    ]);
    const fix = computeMinimalRankUpdates(['Y', 'X', 'Z'], collided);
    expect(fix.size).toBeGreaterThan(0);
    const resolved = new Map<string, string>([...collided, ...fix]);
    expect(compareRank(resolved.get('Y')!, resolved.get('X')!)).toBeLessThan(0);
    expect(compareRank(resolved.get('X')!, resolved.get('Z')!)).toBeLessThan(0);
  });
});
