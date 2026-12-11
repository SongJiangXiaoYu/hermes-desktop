/**
 * 积分账本核心(预扣 → 结算 → 退差 → 解冻)—— 单测。
 *
 * 这一层钉住的是「钱会不会算错」:
 *   - 预扣:可用余额立刻减少,冻结中的钱还在用户名下;
 *   - 结算:实扣按应收算,多占的退回来(退差);
 *   - 失败:全额解冻,一分钱不少;
 *   - 余额不足:拒绝预扣,不留半截账;
 *   - 重复结算:第二次必须被拒(否则一次调用能扣两次钱)。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { openRouterDb } from '../../apps/router/src/db.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import {
  applyHold,
  applyRelease,
  applySettle,
  balanceOf,
  creditKindLabel,
  expireStaleHolds,
  holdCredits,
  listCreditLedger,
  rechargeCredits,
  releaseHold,
  settleHold
} from '../../apps/router/src/credits.js';
import type { DatabaseSync } from 'node:sqlite';

describe('积分账本', () => {
  let db: DatabaseSync;
  let accountId = '';

  beforeEach(() => {
    db = openRouterDb(':memory:');
    const created = createAccount(db, { label: 't', quotaUsd: 10 });
    accountId = created.account.id;
  });

  it('预扣:可用余额立刻减少,冻结中的钱还在用户名下', () => {
    const r = holdCredits(db, { accountId, amountUsd: 1, ref: 'r1', requestId: 'q1' });
    expect(r.ok).toBe(true);
    const bal = balanceOf(db, accountId);
    expect(bal.heldUsd).toBeCloseTo(1, 10);
    expect(bal.usedUsd).toBeCloseTo(0, 10);
    expect(bal.availableUsd).toBeCloseTo(9, 10);
    const rows = listCreditLedger(db, { accountId });
    expect(rows.length).toBe(1);
    expect(rows[0]!.type).toBe('hold');
    // 预扣是「占住」:钱包变化是负的。
    expect(rows[0]!.amountUsd).toBeCloseTo(-1, 10);
    expect(rows[0]!.balanceAfter).toBeCloseTo(9, 10);
  });

  it('余额不足:拒绝预扣,一笔账都不留', () => {
    const r = holdCredits(db, { accountId, amountUsd: 100, ref: 'r', requestId: 'q' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('insufficient_balance');
      expect(r.availableUsd).toBeCloseTo(10, 10);
      expect(r.requiredUsd).toBeCloseTo(100, 10);
    }
    expect(balanceOf(db, accountId).heldUsd).toBe(0);
    expect(listCreditLedger(db, { accountId }).length).toBe(0);
  });

  it('结算:实扣按应收算,多占的退回来(退差)', () => {
    holdCredits(db, { accountId, amountUsd: 1, ref: 'r', requestId: 'q' });
    const r = settleHold(db, { holdId: holdIdOf(db, accountId), actualUsd: 0.4 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.chargedUsd).toBeCloseTo(0.4, 10);
      expect(r.refundedUsd).toBeCloseTo(0.6, 10);
      expect(r.balanceAfter).toBeCloseTo(9.6, 10);
    }
    const bal = balanceOf(db, accountId);
    expect(bal.heldUsd).toBeCloseTo(0, 10);
    expect(bal.usedUsd).toBeCloseTo(0.4, 10);
    expect(bal.availableUsd).toBeCloseTo(9.6, 10);
    const rows = listCreditLedger(db, { accountId });
    expect(rows.length).toBe(2);
    expect(rows[1]!.type).toBe('settle');
    expect(rows[1]!.chargedUsd).toBeCloseTo(0.4, 10);
  });

  it('结算超过预扣:按实际扣,退差为 0,超支如实记', () => {
    holdCredits(db, { accountId, amountUsd: 1, ref: 'r', requestId: 'q' });
    const r = settleHold(db, { holdId: holdIdOf(db, accountId), actualUsd: 1.5 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.chargedUsd).toBeCloseTo(1.5, 10);
      expect(r.refundedUsd).toBe(0);
    }
    expect(balanceOf(db, accountId).usedUsd).toBeCloseTo(1.5, 10);
  });

  it('同一个预扣单不能结算两次(否则一次调用扣两次钱)', () => {
    holdCredits(db, { accountId, amountUsd: 1, ref: 'r', requestId: 'q' });
    const id = holdIdOf(db, accountId);
    expect(settleHold(db, { holdId: id, actualUsd: 0.4 }).ok).toBe(true);
    const again = settleHold(db, { holdId: id, actualUsd: 0.4 });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('hold_state');
    expect(balanceOf(db, accountId).usedUsd).toBeCloseTo(0.4, 10);
  });

  it('失败兜底:全额解冻,一分钱不少,已用不变', () => {
    holdCredits(db, { accountId, amountUsd: 1, ref: 'r', requestId: 'q' });
    const r = releaseHold(db, { holdId: holdIdOf(db, accountId), reason: '上游失败' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.releasedUsd).toBeCloseTo(1, 10);
      expect(r.balanceAfter).toBeCloseTo(10, 10);
    }
    const bal = balanceOf(db, accountId);
    expect(bal.heldUsd).toBe(0);
    expect(bal.usedUsd).toBe(0);
    expect(bal.availableUsd).toBeCloseTo(10, 10);
    const rows = listCreditLedger(db, { accountId });
    expect(rows[1]!.type).toBe('release');
    expect(rows[1]!.amountUsd).toBeCloseTo(1, 10);
  });

  it('解冻一个不存在的预扣单 → 报找不到,不改账', () => {
    const r = releaseHold(db, { holdId: 'nope', reason: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('hold_not_found');
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(10, 10);
  });

  it('充值:总额度增加,流水是入账', () => {
    const r = rechargeCredits(db, { accountId, amountUsd: 5, ref: 'order-1', requestId: 'p1' });
    expect(r.ok).toBe(true);
    expect(balanceOf(db, accountId).quotaUsd).toBeCloseTo(15, 10);
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(15, 10);
    const rows = listCreditLedger(db, { accountId });
    expect(rows[0]!.type).toBe('recharge');
    expect(rows[0]!.amountUsd).toBeCloseTo(5, 10);
  });

  it('过期没结算的预扣会被自动解冻(不能把用户的钱永久锁住)', () => {
    const r = holdCredits(db, { accountId, amountUsd: 1, ref: 'r', requestId: 'q', ttlMs: -1 });
    expect(r.ok).toBe(true);
    expect(balanceOf(db, accountId).heldUsd).toBeCloseTo(1, 10);
    const released = expireStaleHolds(db);
    expect(released).toBe(1);
    expect(balanceOf(db, accountId).heldUsd).toBe(0);
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(10, 10);
  });

  it('低层接口可以放进调用方自己的事务里(结算与请求明细同一个事务)', () => {
    db.exec('BEGIN');
    applyHold(db, { accountId, amountUsd: 2, ref: 'r', requestId: 'q', ttlMs: 60000, now: Date.now() });
    const id = holdIdOf(db, accountId);
    applySettle(db, { holdId: id, chargedUsd: 1.25, now: Date.now() });
    db.exec('COMMIT');
    const bal = balanceOf(db, accountId);
    expect(bal.heldUsd).toBe(0);
    // 结算把冻结的那一笔转成「已用」—— 可用余额因此真的少了 1.25。
    expect(bal.usedUsd).toBeCloseTo(1.25, 10);
    expect(bal.availableUsd).toBeCloseTo(8.75, 10);
    const rows = listCreditLedger(db, { accountId });
    expect(rows[1]!.chargedUsd).toBeCloseTo(1.25, 10);
  });

  it('流水的展示名每个类型都有', () => {
    expect(creditKindLabel('hold')).toBe('预扣');
    expect(creditKindLabel('settle')).toBe('结算');
    expect(creditKindLabel('release')).toBe('解冻');
    expect(creditKindLabel('recharge')).toBe('充值');
    expect(creditKindLabel('refund')).toBe('退款');
  });
});

/** 取这个账号最新一笔还没结算的预扣单 id。 */
function holdIdOf(db: DatabaseSync, accountId: string): string {
  const row = db
    .prepare('SELECT id FROM holds WHERE account_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(accountId) as { id: string } | undefined;
  return row?.id ?? '';
}
