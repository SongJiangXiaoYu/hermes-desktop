import { describe, expect, it } from 'vitest';
import { checkQuota, isBillable, parseBillingMode } from '../../apps/router/src/billing.js';
import { LEDGER_KIND_DECISION, LEDGER_KIND_USAGE } from '../../apps/router/src/constants.js';

/**
 * 决策费（路由开销）的计费口径 —— 2026-11-23 拍板。
 *
 * 一句话：**决策开销不向用户单独收费**；
 * 但本地模式（用户自己的 key）下它照实占额度,托管模式由服务方承担。
 */
describe('计费模式', () => {
  it('默认是 local(用户自己的 key)', () => {
    const r = parseBillingMode(undefined);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe('local');
  });

  it('写错的值要报错(默默落到默认值上,可能把该服务方承担的钱算到用户头上)', () => {
    const r = parseBillingMode('hosted-ish');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('billing-mode');
  });

  it('hosted 要写错才算错', () => {
    const r = parseBillingMode('hosted');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe('hosted');
  });
});

describe('哪一跳计入用户的账', () => {
  it('托管模式:决策开销由服务方承担,不进用户的账', () => {
    expect(isBillable(LEDGER_KIND_DECISION, 'hosted')).toBe(false);
    // 执行那一跳照旧是用户的账 —— 那是模型调用的钱。
    expect(isBillable(LEDGER_KIND_USAGE, 'hosted')).toBe(true);
  });

  it('本地模式:决策开销花的是用户自己的 key 的钱,照实占额度', () => {
    // 额度少算它,用户以为没花那么多,其实已经花了 —— 防跑飞就失效了。
    expect(isBillable(LEDGER_KIND_DECISION, 'local')).toBe(true);
    expect(isBillable(LEDGER_KIND_USAGE, 'local')).toBe(true);
  });
});

describe('额度校验', () => {
  it('额度没用完 → 还能花', () => {
    const r = checkQuota({ quota_usd: 5, used_usd: 1.25 });
    expect(r.ok).toBe(true);
    expect(r.remainingUsd).toBeCloseTo(3.75, 10);
    expect(r.reason).toBe('');
  });

  it('额度刚好用完 → 拒', () => {
    const r = checkQuota({ quota_usd: 5, used_usd: 5 });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('额度');
    expect(r.remainingUsd).toBe(0);
  });

  it('超额 → 拒', () => {
    const r = checkQuota({ quota_usd: 5, used_usd: 7 });
    expect(r.ok).toBe(false);
    expect(r.usedUsd).toBe(7);
    expect(r.quotaUsd).toBe(5);
  });

  it('额度为 0 → 拒(连一次都不行)', () => {
    expect(checkQuota({ quota_usd: 0, used_usd: 0 }).ok).toBe(false);
  });

  it('余量比 1e-9 还少 → 当用完了(那点钱连一次调用都不够)', () => {
    const r = checkQuota({ quota_usd: 5, used_usd: 5 - 1e-12 });
    expect(r.ok).toBe(false);
  });
});
