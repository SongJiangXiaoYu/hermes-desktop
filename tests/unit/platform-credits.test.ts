/**
 * 平台积分口径与用户侧错误码 —— 单测。
 *
 * 这一层钉住三件事:
 *   1. 售价倍率的**合法范围**(0.01~100):越界的值必须被拒,不能写进策略表;
 *   2. 灰度比例的合法范围(0~100);
 *   3. 余额口径:可用 = 总额 − 已用 − 冻结(冻结的那部分还在用户名下,只是不能花);
 *   4. 用户侧错误码:每个码都有状态码、可重试标记与中文说法(缺一个就编译期红)。
 */
import { describe, expect, it } from 'vitest';
import {
  CREDIT_KIND_HOLD,
  CREDIT_KIND_RECHARGE,
  CREDIT_KIND_RELEASE,
  CREDIT_KIND_REFUND,
  CREDIT_KIND_SETTLE,
  MAX_SALE_MULTIPLIER,
  MIN_SALE_MULTIPLIER,
  PLATFORM_CREDIT_USD,
  USER_ERROR_CODES,
  availableUsdOf,
  creditsOf,
  usdOfCredits,
  userErrorRetriable,
  userErrorStatus,
  userErrorText,
  validateGrayPercent,
  validateSaleMultiplier
} from '../../packages/platform-core/src/credits.js';

describe('售价倍率的合法范围', () => {
  it('下限与上限本身是合法的', () => {
    expect(validateSaleMultiplier(MIN_SALE_MULTIPLIER).ok).toBe(true);
    expect(validateSaleMultiplier(MAX_SALE_MULTIPLIER).ok).toBe(true);
    expect(MIN_SALE_MULTIPLIER).toBe(0.01);
    expect(MAX_SALE_MULTIPLIER).toBe(100);
  });

  it('1 是合法的(默认行为,倍率 1 时应收 ≡ 成本)', () => {
    const r = validateSaleMultiplier(1);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe(1);
  });

  it('比下限还小 → 拒,并说清为什么', () => {
    const r = validateSaleMultiplier(0.009);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('0.01');
      expect(r.error).toContain('100');
    }
  });

  it('0 / 负数 → 拒(0 = 白送,负数 = 倒贴,都是漏钱口子)', () => {
    expect(validateSaleMultiplier(0).ok).toBe(false);
    expect(validateSaleMultiplier(-1).ok).toBe(false);
  });

  it('比上限还大 → 拒(999 倍 = 手滑)', () => {
    const r = validateSaleMultiplier(100.01);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('100');
  });

  it('不是数字 → 拒(NaN / 字符串 / null 都不放行)', () => {
    expect(validateSaleMultiplier(NaN).ok).toBe(false);
    expect(validateSaleMultiplier('1.5').ok).toBe(false);
    expect(validateSaleMultiplier(null).ok).toBe(false);
    expect(validateSaleMultiplier(undefined).ok).toBe(false);
    expect(validateSaleMultiplier(Infinity).ok).toBe(false);
  });
});

describe('灰度比例的合法范围', () => {
  it('0~100 都合法', () => {
    expect(validateGrayPercent(0).ok).toBe(true);
    expect(validateGrayPercent(50).ok).toBe(true);
    expect(validateGrayPercent(100).ok).toBe(true);
  });

  it('越界 → 拒,并说清范围', () => {
    const low = validateGrayPercent(-1);
    expect(low.ok).toBe(false);
    if (!low.ok) expect(low.error).toContain('0');
    const high = validateGrayPercent(101);
    expect(high.ok).toBe(false);
    if (!high.ok) expect(high.error).toContain('100');
  });

  it('不是数字 → 拒', () => {
    expect(validateGrayPercent(NaN).ok).toBe(false);
    expect(validateGrayPercent('50').ok).toBe(false);
  });
});

describe('余额口径', () => {
  it('可用 = 总额 − 已用 − 冻结', () => {
    expect(availableUsdOf({ quotaUsd: 10, usedUsd: 2, heldUsd: 1 })).toBeCloseTo(7, 10);
  });

  it('冻结的钱不算可用,但也没消失(不能算成负数)', () => {
    expect(availableUsdOf({ quotaUsd: 10, usedUsd: 2, heldUsd: 20 })).toBe(0);
  });

  it('积分与美元的换算只有一个口径', () => {
    expect(PLATFORM_CREDIT_USD).toBe(1);
    expect(creditsOf(1.25)).toBeCloseTo(1.25, 10);
    expect(usdOfCredits(1.25)).toBeCloseTo(1.25, 10);
  });
});

describe('积分流水类型', () => {
  it('五种类型齐了(充值/预扣/结算/解冻/退款)', () => {
    expect([
      CREDIT_KIND_RECHARGE,
      CREDIT_KIND_HOLD,
      CREDIT_KIND_SETTLE,
      CREDIT_KIND_RELEASE,
      CREDIT_KIND_REFUND
    ]).toEqual(['recharge', 'hold', 'settle', 'release', 'refund']);
  });
});

describe('用户侧错误码', () => {
  it('每个码都有状态码、可重试标记与中文说法', () => {
    for (const code of USER_ERROR_CODES) {
      expect(typeof userErrorStatus(code)).toBe('number');
      expect(typeof userErrorRetriable(code)).toBe('boolean');
      expect(userErrorText(code).length).toBeGreaterThan(0);
    }
  });

  it('余额不足是 402 且不可重试(重试还是不够)', () => {
    expect(userErrorStatus('INSUFFICIENT_BALANCE')).toBe(402);
    expect(userErrorRetriable('INSUFFICIENT_BALANCE')).toBe(false);
  });

  it('限流是 429 且可重试', () => {
    expect(userErrorStatus('RATE_LIMITED')).toBe(429);
    expect(userErrorRetriable('RATE_LIMITED')).toBe(true);
  });

  it('上游报错是 502 且可重试', () => {
    expect(userErrorStatus('UPSTREAM_ERROR')).toBe(502);
    expect(userErrorRetriable('UPSTREAM_ERROR')).toBe(true);
  });

  it('令牌无效是 401;UID 对不上是 403', () => {
    expect(userErrorStatus('UNAUTHORIZED')).toBe(401);
    expect(userErrorStatus('UID_MISMATCH')).toBe(403);
    expect(userErrorStatus('BAD_SIGNATURE')).toBe(400);
  });
});
