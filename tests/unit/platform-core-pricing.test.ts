/**
 * 平台契约包的纯函数单测。
 *
 * 这一层是「成本 → 应收 → 毛利」的唯一换算点,也是灰度分桶的唯一判定点。
 * 它一旦算错,平台上的每一个数字都是错的 —— 所以单独钉住。
 *
 * 钉住的行为:
 *   - 倍率 1 时应收 ≡ 成本(平台上线前后的行为一致)
 *   - 成本永不被倍率改写(成本是事实)
 *   - 毛利可以���负(亏了就是亏了)
 *   - 灰度分桶是稳定的、且账号之间分布均匀
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SALE_MULTIPLIER,
  accountBucket,
  grayAllows,
  marginOf,
  marginRateOf,
  roundUsd,
  saleAmountOf,
  salePriceOf
} from '../../packages/platform-core/src/pricing.js';

describe('应收换算', () => {
  it('倍率 1 时应收等于成本 —— 与平台上线前行为一致', () => {
    expect(saleAmountOf(0.5, 1)).toBe(0.5);
    expect(saleAmountOf(0.0000033, 1)).toBe(0.0000033);
  });

  it('默认倍率是 1', () => {
    expect(DEFAULT_SALE_MULTIPLIER).toBe(1);
  });

  it('倍率真的乘进应收里', () => {
    expect(saleAmountOf(1, 1.6)).toBe(1.6);
    expect(saleAmountOf(0.25, 2)).toBe(0.5);
  });

  it('极小金额不被四舍五入吃掉 —— 一次决策才 $0.0000033', () => {
    // 6 位小数会差 9%,所以要保留 10 位。
    expect(saleAmountOf(0.0000033, 1)).toBe(0.0000033);
    expect(saleAmountOf(0.00000333, 1.5)).toBe(0.000004995);
  });

  it('成本为 0 时应收是 0 —— 不是 NaN', () => {
    expect(saleAmountOf(0, 1.6)).toBe(0);
    expect(saleAmountOf(0, 1.6)).not.toBeNaN();
  });

  it('非法倍率不当成 1 —— 宁可算成 0 也不乱算', () => {
    expect(saleAmountOf(10, Number.NaN)).toBe(0);
    expect(saleAmountOf(10, -1)).toBe(0);
  });

  it('非法成本不当成 0 之外的任何数', () => {
    expect(saleAmountOf(Number.NaN, 1.6)).toBe(0);
    expect(saleAmountOf(-5, 1.6)).toBe(0);
  });
});

describe('毛利', () => {
  it('毛利 = 应收 − 成本', () => {
    expect(marginOf(1.6, 1)).toBe(0.6);
    expect(marginOf(1, 1)).toBe(0);
  });

  it('亏了就是负的 —— 不夹成 0', () => {
    expect(marginOf(0.8, 1)).toBe(-0.2);
  });

  it('毛利率 = 毛利 / 应收', () => {
    expect(marginRateOf(1.6, 1)).toBe(0.375);
  });

  it('应收为 0 时毛利率是 0,不是 NaN 也不是 100%', () => {
    expect(marginRateOf(0, 0)).toBe(0);
    expect(marginRateOf(0, 1)).toBe(0);
    expect(Number.isNaN(marginRateOf(0, 1))).toBe(false);
  });
});

describe('灰度分桶', () => {
  it('同一个账号永远落在同一个桶里 —— 今天命中明天也命中', () => {
    const id = 'acc-12345678';
    const first = accountBucket(id);
    for (let i = 0; i < 50; i++) {
      expect(accountBucket(id)).toBe(first);
    }
  });

  it('桶值在 0~99 之间', () => {
    for (let i = 0; i < 200; i++) {
      const b = accountBucket('acc-' + i);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(100);
      expect(Number.isInteger(b)).toBe(true);
    }
  });

  it('不同账号落在不同桶里(不全是同一个)', () => {
    const buckets = new Set<number>();
    for (let i = 0; i < 200; i++) buckets.add(accountBucket('acc-' + i));
    expect(buckets.size).toBeGreaterThan(50);
  });

  it('全量(100)时谁都命中', () => {
    for (let i = 0; i < 50; i++) {
      expect(grayAllows(100, 'acc-' + i)).toBe(true);
    }
  });

  it('零放量时谁都不命中', () => {
    for (let i = 0; i < 50; i++) {
      expect(grayAllows(0, 'acc-' + i)).toBe(false);
    }
  });

  it('半量(50)时命中约一半', () => {
    let hit = 0;
    const n = 400;
    for (let i = 0; i < n; i++) {
      if (grayAllows(50, 'acc-' + i)) hit++;
    }
    // 允许偏差:哈希分桶不是完美均匀,但不能差太远。
    expect(hit).toBeGreaterThan(n * 0.35);
    expect(hit).toBeLessThan(n * 0.65);
  });

  it('读不到账号时按不命中处理 —— 宁可少放不可乱放', () => {
    expect(grayAllows(50, '')).toBe(false);
    expect(grayAllows(50, undefined as unknown as string)).toBe(false);
  });
});

describe('应收单价折算', () => {
  it('人民币价先折美元再乘倍率 —— 跨币种才比得对', () => {
    // 成本 ¥2.10 / ¥8.40,倍率 1.6,汇率 7.2
    const r = salePriceOf(2.1, 8.4, 1.6, 7.2);
    expect(r.costIn).toBe(roundUsd((2.1 / 7.2) * 1.6));
    expect(r.costOut).toBe(roundUsd((8.4 / 7.2) * 1.6));
  });

  it('倍率 1 时应收单价 = 折算后的成本单价', () => {
    const r = salePriceOf(7.2, 14.4, 1, 7.2);
    expect(r.costIn).toBe(1);
    expect(r.costOut).toBe(2);
  });
});
