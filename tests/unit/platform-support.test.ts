import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openPlatformDb } from '../../apps/platform/src/db.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { balanceOf, refundCredits } from '../../apps/router/src/credits.js';
import {
  createInvoice,
  createSupportTicket,
  getSupportTicket,
  listBills,
  listInvoices,
  listRefunds,
  listSupportTickets,
  refundOnTicket,
  transitionSupportTicket
} from '../../apps/platform/src/api/support.js';
import {
  appealRiskEvent,
  activeBlockOf,
  listRiskEvents,
  recordRiskEvent,
  resolveRiskEvent
} from '../../apps/platform/src/api/risk.js';
import {
  judgeBurstRetry,
  judgeRateAbuse,
  judgeUnauthorized,
  suggestTicketCategory,
  validateInvoiceRequest,
  validateRefundAmount
} from '@hermes/platform-core';

/**
 * 客服工单 · 退款 · 发票 · 风控 —— 单元测试。
 *
 * 钉住的是**硬规矩**:
 *   1. 退款真的动账本(credit_ledger 出现 type='refund',额度同步变);
 *   2. 退款幂等(同一个 requestId 不会退两次);
 *   3. 工单状态机按白名单流转,非法流转被拒;
 *   4. 风控命中给出可读原因 + 处置动作 + 申诉路径;
 *   5. 误伤判 dismissed 之后**拦截被解除**(恢复路径真的能用)。
 */
describe('客服工单 · 退款 · 发票 · 风控', () => {
  let dir = '';
  let db: DatabaseSync;
  let accountId = '';

  beforeEach(() => {
    if (dir === '') {
      dir = mkdtempSync(join(tmpdir(), 'hermes-support-'));
    }
    db = openPlatformDb(join(dir, 'support.db'));
    db.exec('DELETE FROM credit_ledger');
    db.exec('DELETE FROM holds');
    db.exec('DELETE FROM accounts');
    db.exec('DELETE FROM support_ticket');
    db.exec('DELETE FROM support_ticket_event');
    db.exec('DELETE FROM support_refund');
    db.exec('DELETE FROM support_risk_event');
    db.exec('DELETE FROM support_invoice');
    db.exec('DELETE FROM payment_orders');
    const created = createAccount(db, { label: 'user', quotaUsd: 100 });
    accountId = created.account.id;
  });

  it('退款:回补真的进账本,余额同步增加', () => {
    const before = balanceOf(db, accountId);
    const r = refundCredits(db, {
      accountId,
      amountUsd: 30,
      direction: 'credit',
      ref: 'tk_test',
      requestId: 'req-1',
      reason: '服务未提供'
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.amountUsd).toBeCloseTo(30, 8);
    expect(r.balanceAfter).toBeCloseTo(before.availableUsd + 30, 8);
    // 账本里必须有一行 refund —— 这是「真退」与「只记状态」的分界线。
    const row = db
      .prepare("SELECT type, amount_usd, balance_after FROM credit_ledger WHERE id = ?")
      .get(r.ledgerId) as Record<string, unknown> | undefined;
    expect(row).toBeTruthy();
    expect(String(row?.['type'])).toBe('refund');
    expect(Number(row?.['amount_usd'])).toBeCloseTo(30, 8);
    expect(Number(row?.['balance_after'])).toBeCloseTo(before.availableUsd + 30, 8);
  });

  it('退款:幂等 —— 同一个 requestId 不会退两次', () => {
    const first = refundCredits(db, {
      accountId,
      amountUsd: 20,
      direction: 'credit',
      requestId: 'req-dup',
      reason: 'x'
    });
    expect(first.ok).toBe(true);
    const second = refundCredits(db, {
      accountId,
      amountUsd: 20,
      direction: 'credit',
      requestId: 'req-dup',
      reason: 'x'
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replayed).toBe(true);
    // 余额只加过一次。
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(120, 8);
  });

  it('退款:扣回(recharge)余额不够时拒绝并说清差多少', () => {
    // 账户可用 100,扣回 150 —— 积分已经被花掉了,不能硬扣成负数。
    const r = refundCredits(db, {
      accountId,
      amountUsd: 150,
      direction: 'debit',
      requestId: 'req-debit',
      reason: '充值退款'
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('insufficient_balance');
    expect(r.error).toContain('可用余额不足');
  });

  it('工单:建单 → 分类 → 处理记录 → 状态流转', () => {
    const created = createSupportTicket(db, {
      accountId,
      uid: 'u1',
      subject: '充值后积分没到账',
      body: '付了 99 元,余额还是 0'
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    // 自动分类建议:内容里提到「积分」「到账」→ 计费与余额。
    expect(created.ticket.category).toBe('billing');
    expect(created.ticket.status).toBe('open');
    expect(created.ticket.events.length).toBe(1);
    expect(created.ticket.events[0]!.kind).toBe('created');

    const moved = transitionSupportTicket(db, {
      id: created.ticket.id,
      toStatus: 'triaged',
      actor: 'support',
      message: '已分类,转计费组'
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.ticket.status).toBe('triaged');
    // 处理记录:建单 + 流转各一行,时间线可追溯。
    expect(moved.ticket.events.length).toBe(2);
    expect(moved.ticket.events[1]!.fromStatus).toBe('open');
    expect(moved.ticket.events[1]!.toStatus).toBe('triaged');
  });

  it('工单:非法状态流转被拒绝并说明原因', () => {
    const created = createSupportTicket(db, {
      accountId,
      uid: 'u1',
      subject: '发票',
      body: '要开发票',
      category: 'invoice'
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    // 先推到终态:已解决 → 关闭。
    const resolved = transitionSupportTicket(db, {
      id: created.ticket.id,
      toStatus: 'resolved',
      actor: 'support',
      message: '已开票'
    });
    expect(resolved.ok).toBe(true);
    // 终态不能被重新打开(要重开工单,不要在旧单上擦改历史)。
    const bad = transitionSupportTicket(db, {
      id: created.ticket.id,
      toStatus: 'open',
      actor: 'support'
    });
    expect(bad.ok).toBe(false);
    expect(bad.ok ? '' : bad.error).toContain('不能从');
  });

  it('工单:别人的单子拿不到(越权保护)', () => {
    const created = createSupportTicket(db, {
      accountId,
      uid: 'u1',
      subject: 'x',
      body: 'y'
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const other = createAccount(db, { label: 'other', quotaUsd: 0 });
    expect(getSupportTicket(db, created.ticket.id, other.account.id)).toBeNull();
    expect(getSupportTicket(db, created.ticket.id, accountId)).not.toBeNull();
  });

  it('退款走工单:账本、额度、票据三者一致', () => {
    const created = createSupportTicket(db, {
      accountId,
      uid: 'u1',
      subject: '服务异常要退积分',
      body: '模型报错没给结果'
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const before = balanceOf(db, accountId).availableUsd;
    const refunded = refundOnTicket(db, {
      ticketId: created.ticket.id,
      accountId,
      kind: 'usage',
      amount: 12.5,
      reason: '服务未提供',
      requestId: 'rf-req-1',
      actor: 'support'
    });
    expect(refunded.ok).toBe(true);
    if (!refunded.ok) return;
    expect(refunded.refund.amount).toBeCloseTo(12.5, 8);
    // 额度真的加了
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(before + 12.5, 8);
    // 账本行号能查到那一行
    const row = db
      .prepare('SELECT type, amount_usd FROM credit_ledger WHERE id = ?')
      .get(refunded.refund.ledgerId) as Record<string, unknown> | undefined;
    expect(String(row?.['type'])).toBe('refund');
    // 退款单列表里也有
    expect(listRefunds(db, { accountId }).length).toBe(1);
    // 工单时间线记了这次退款,带账本行号
    const ticket = getSupportTicket(db, created.ticket.id);
    const refundEvent = ticket?.events.find((e) => e.kind === 'refund');
    expect(refundEvent).toBeTruthy();
    expect(refunded.refund.ledgerId).toBeGreaterThan(0);
  });

  it('退款幂等:同一个 requestId 第二次是重放,余额不再变', () => {
    const created = createSupportTicket(db, {
      accountId,
      uid: 'u1',
      subject: 'x',
      body: 'y'
    });
    if (!created.ok) throw new Error('建单失败');
    const first = refundOnTicket(db, {
      ticketId: created.ticket.id,
      accountId,
      kind: 'usage',
      amount: 5,
      reason: 'r',
      requestId: 'same-req',
      actor: 'support'
    });
    expect(first.ok).toBe(true);
    const after1 = balanceOf(db, accountId).availableUsd;
    const second = refundOnTicket(db, {
      ticketId: created.ticket.id,
      accountId,
      kind: 'usage',
      amount: 5,
      reason: 'r',
      requestId: 'same-req',
      actor: 'support'
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replayed).toBe(true);
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(after1, 8);
  });

  it('风控:命中落表,带可读原因、处置动作与申诉路径', () => {
    const verdict = judgeRateAbuse(
      Array.from({ length: 30 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    expect(verdict.hit).toBe(true);
    const event = recordRiskEvent(db, { accountId, uid: 'u1', verdict });
    expect(event.kind).toBe('rate_abuse');
    expect(event.reason).toContain('超过阈值');
    // 30 次命中:刚过阈值 → 限流(不拦截),不误伤正常用户。
    expect(event.action).toBe('throttle');
    expect(event.appealPath).toContain('申诉');
    expect(event.resolution).toBe('open');
    expect(listRiskEvents(db, { accountId }).length).toBe(1);

    // 命中次数翻倍到 high 阈值 → 升级为拦截并给出恢复路径。
    const heavy = judgeRateAbuse(
      Array.from({ length: 60 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    expect(heavy.action).toBe('block');
    expect(heavy.blockedUntil).toBeGreaterThan(Date.now());
    expect(heavy.appealPath).toContain('申诉');
  });

  it('风控:拦截中会让该账号被挡,判误伤后恢复', () => {
    const verdict = judgeRateAbuse(
      Array.from({ length: 40 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    expect(verdict.blockedUntil).toBeGreaterThan(Date.now());
    const event = recordRiskEvent(db, { accountId, uid: 'u1', verdict });
    // 拦着。
    expect(activeBlockOf(db, accountId, Date.now())).not.toBeNull();
    // 用户申诉 → 状态变成申诉中。
    const appealed = appealRiskEvent(db, { id: event.id, ticketId: 'tk_abc', actor: 'user' });
    expect(appealed.ok).toBe(true);
    if (!appealed.ok) return;
    expect(appealed.event.resolution).toBe('appealing');
    expect(appealed.event.ticketId).toBe('tk_abc');
    // 客服判误伤 → 拦截解除(恢复路径)。
    const dismissed = resolveRiskEvent(db, {
      id: event.id,
      resolution: 'dismissed',
      note: '误伤,正常业务'
    });
    expect(dismissed.ok).toBe(true);
    if (!dismissed.ok) return;
    expect(dismissed.event.resolution).toBe('dismissed');
    expect(activeBlockOf(db, accountId, Date.now())).toBeNull();
  });

  it('风控:误伤记录不删(留档量规则准不准)', () => {
    const verdict = judgeUnauthorized('令牌与 UID 不匹配');
    const event = recordRiskEvent(db, { accountId, uid: 'u2', verdict });
    resolveRiskEvent(db, { id: event.id, resolution: 'dismissed', note: '误伤' });
    const events = listRiskEvents(db, { accountId, resolution: 'dismissed' });
    expect(events.length).toBe(1);
  });

  it('风控判定:未超阈值不命中', () => {
    const verdict = judgeRateAbuse(
      Array.from({ length: 5 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    expect(verdict.hit).toBe(false);
    expect(verdict.action).toBe('log');
  });

  it('风控判定:连续失败重试默认限流而不是拦截(不误伤正常用户)', () => {
    const verdict = judgeBurstRetry(
      Array.from({ length: 30 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxFailures: 10 }
    );
    expect(verdict.hit).toBe(true);
    expect(verdict.action).toBe('throttle');
    expect(verdict.reason).toContain('连续失败');
  });

  it('发票:账单按账期聚合真实支付订单,没支付就不生成', () => {
    expect(listBills(db).length).toBe(0);
    const now = Date.now();
    db.prepare(
      'INSERT INTO payment_orders(id,account_id,uid,plan_id,channel,status,amount_cents,credits,' +
        'currency,channel_trade_no,paid_at,credited,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      'ord-1',
      accountId,
      'u1',
      'plan-100',
      'wechat',
      'paid',
      990,
      100,
      'CNY',
      'wx-1',
      now,
      1,
      now,
      now + 60000
    );
    const bills = listBills(db);
    expect(bills.length).toBe(1);
    expect(bills[0]!.amount).toBe(990);
    expect(bills[0]!.credits).toBeCloseTo(100, 8);
    expect(bills[0]!.status).toBe('settled');
  });

  it('发票:申请开票落 pending,不是 issued(没接税控不能说已开票)', () => {
    const now = Date.now();
    db.prepare(
      'INSERT INTO payment_orders(id,account_id,uid,plan_id,channel,status,amount_cents,credits,' +
        'currency,channel_trade_no,paid_at,credited,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      'ord-2',
      accountId,
      'u1',
      'plan-100',
      'wechat',
      'paid',
      990,
      100,
      'CNY',
      'wx-2',
      now,
      1,
      now,
      now + 60000
    );
    const period = listBills(db)[0]!.period;
    const created = createInvoice(db, {
      accountId,
      uid: 'u1',
      period,
      title: '某某科技有限公司',
      taxNo: '91310000MA1FL0000X',
      email: 'finance@example.com'
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.invoice.status).toBe('pending');
    expect(created.invoice.downloadUrl).toBe('');
    expect(created.invoice.note).toContain('税控');
    expect(listInvoices(db, { accountId }).length).toBe(1);
  });

  it('发票:缺税号或邮箱格式不对一律拒', () => {
    expect(validateInvoiceRequest({ title: 'x', taxNo: '', email: 'a@b.com' }).ok).toBe(false);
    expect(validateInvoiceRequest({ title: 'x', taxNo: 'y', email: 'not-an-email' }).ok).toBe(false);
    expect(validateInvoiceRequest({ title: 'x', taxNo: 'y', email: 'a@b.com' }).ok).toBe(true);
  });

  it('工单分类建议:没把握就归其它,不硬猜', () => {
    expect(suggestTicketCategory('我要退款')).toBe('refund');
    expect(suggestTicketCategory('申请发票,税号是 xxx')).toBe('invoice');
    expect(suggestTicketCategory('你好,想咨询一下合作')).toBe('other');
  });

  it('退款金额校验:不能为 0、不能超过上限', () => {
    expect(validateRefundAmount(0, { max: 10, what: 'x' }).ok).toBe(false);
    expect(validateRefundAmount(-1, { max: 10, what: 'x' }).ok).toBe(false);
    expect(validateRefundAmount(20, { max: 10, what: 'x' }).ok).toBe(false);
    expect(validateRefundAmount(5, { max: 10, what: 'x' }).ok).toBe(true);
  });
});