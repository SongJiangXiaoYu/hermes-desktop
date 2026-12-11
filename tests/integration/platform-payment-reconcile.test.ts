import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openPlatformDb } from '../../apps/platform/src/db.js';
import { startPlatform } from '../../apps/platform/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { balanceOf } from '../../apps/router/src/credits.js';
import { signPaymentPayload } from '@hermes/platform-core';

/**
 * 支付对账与清算 —— 集成测试(跑的是**真的**平台进程 + **真的**账本)。
 *
 * 钉住的:
 *   · 账实一致时对账是平的;
 *   · 对不上时**如实报出来**(不抹平、不悄悄改);
 *   · 两种差异都能被补回来:「收了钱没入账」与「入了账没改单状态」;
 *   · 清算汇总的数字:收款、手续费、净额;
 *   · 费率没配就如实标注「未配置」,不假装手续费是 0。
 */
const PAY_SECRET = 'test-pay-secret-not-a-real-key';
const PLATFORM_TOKEN = 'yy_test_platform_token';

describe('支付对账与清算', () => {
  let dir = '';
  let db: DatabaseSync;
  let server: Awaited<ReturnType<typeof startPlatform>>;
  let base = '';
  let token = '';
  let accountId = '';

  beforeAll(async () => {
    process.env['YUEYA_PAY_SECRET'] = PAY_SECRET;
    process.env['YUEYA_PLATFORM_TOKEN'] = PLATFORM_TOKEN;
    dir = mkdtempSync(join(tmpdir(), 'hermes-pay-reconcile-'));
    server = await startPlatform({ dbFile: join(dir, 'reconcile.db'), port: 0 });
    base = 'http://127.0.0.1:' + server.port;
    db = server.db;
  });

  afterAll(async () => {
    await server.close();
    delete process.env['YUEYA_PAY_SECRET'];
    delete process.env['YUEYA_PLATFORM_TOKEN'];
    delete process.env['YUEYA_PAY_FEE_BPS'];
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  beforeEach(() => {
    db.exec('DELETE FROM credit_ledger');
    db.exec('DELETE FROM holds');
    db.exec('DELETE FROM payment_events');
    db.exec('DELETE FROM payment_orders');
    db.exec('DELETE FROM accounts');
    const created = createAccount(db, { label: 'ops', quotaUsd: 0 });
    token = created.token;
    accountId = created.account.id;
  });

  const userCall = async (
    path: string,
    opts: { method?: string; body?: unknown } = {}
  ): Promise<{ status: number; body: any }> => {
    const res = await fetch(base + path, {
      method: opts.method ?? 'GET',
      headers: {
        authorization: 'Bearer ' + token,
        'x-hermes-uid': 'u-ops',
        'content-type': 'application/json'
      },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) })
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  };

  const adminCall = async (
    path: string,
    opts: { method?: string; body?: unknown; token?: string } = {}
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const t = opts.token ?? PLATFORM_TOKEN;
    if (t !== '') headers['authorization'] = 'Bearer ' + t;
    const res = await fetch(base + path, {
      method: opts.method ?? 'GET',
      headers,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) })
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  };

  /** 下单 + 渠道签名回调。 */
  const pay = async (planId: string): Promise<any> => {
    const orderRes = await userCall('/platform/v1/orders', {
      method: 'POST',
      body: { planId, payChannel: 'wechat' }
    });
    expect(orderRes.status).toBe(200);
    const order = orderRes.body.data;
    const unsigned = {
      orderId: order.orderId,
      amount: order.amount,
      channel: 'wechat',
      channelTradeNo: 'wx-' + order.orderId,
      paidAt: Date.now()
    };
    const cb = await userCall('/platform/v1/pay/callback', {
      method: 'POST',
      body: { ...unsigned, signature: signPaymentPayload(unsigned, PAY_SECRET) }
    });
    expect(cb.status).toBe(200);
    return order;
  };

  it('管理端没有平台令牌 → 401(对账不是用户能看的东西)', async () => {
    const res = await adminCall('/api/v1/pay/reconcile', { token: '' });
    expect(res.status).toBe(401);
  });

  it('一切都对得上 → 对账是平的,差异全空', async () => {
    await pay('plan-100');
    await pay('plan-500');
    const res = await adminCall('/api/v1/pay/reconcile');
    expect(res.status).toBe(200);
    expect(res.body.data.balanced).toBe(true);
    expect(res.body.data.diff.paidNotCredited).toEqual([]);
    expect(res.body.data.diff.creditedNotPaid).toEqual([]);
    expect(res.body.data.diff.amountMismatch).toEqual([]);
    expect(res.body.data.diff.duplicateCredit).toEqual([]);
    expect(res.body.data.orders.total).toBe(2);
    expect(res.body.data.orders.paid).toBe(2);
    expect(res.body.data.orders.amountCents).toBe(990 + 4900);
    expect(res.body.data.ledger.rechargeCount).toBe(2);
  });

  it('收了钱没入账 → 如实报出来(不抹平),补入账后能对上', async () => {
    // 模拟「订单被标成已支付,但账本里没有入账」(人工改单 / 导入对账单后标记)
    const orderRes = await userCall('/platform/v1/orders', {
      method: 'POST',
      body: { planId: 'plan-100', payChannel: 'wechat' }
    });
    const orderId = orderRes.body.data.orderId;
    db.prepare("UPDATE payment_orders SET status = 'paid', paid_at = ? WHERE id = ?").run(
      Date.now(),
      orderId
    );

    const before = await adminCall('/api/v1/pay/reconcile');
    expect(before.body.data.balanced).toBe(false);
    expect(before.body.data.diff.paidNotCredited.length).toBe(1);
    expect(before.body.data.diff.paidNotCredited[0].orderId).toBe(orderId);

    const repair = await adminCall('/api/v1/pay/reconcile/repair', { method: 'POST' });
    expect(repair.status).toBe(200);
    expect(repair.body.data.repaired.length).toBe(1);
    expect(repair.body.data.repaired[0].credits).toBe(100);
    // 补完账本里真有这笔,余额也对上了
    expect(balanceOf(db, accountId).quotaUsd).toBe(100);
    const after = await adminCall('/api/v1/pay/reconcile');
    expect(after.body.data.balanced).toBe(true);
    expect(after.body.data.diff.paidNotCredited).toEqual([]);
  });

  it('入了账但订单状态没改(进程崩在中间)→ 报出来,补状态后对上', async () => {
    const orderRes = await userCall('/platform/v1/orders', {
      method: 'POST',
      body: { planId: 'plan-100', payChannel: 'wechat' }
    });
    const orderId = orderRes.body.data.orderId;
    // 模拟:账本已入账(入账先提交),订单状态还没改就崩了
    // 入账是「账户额度 + 流水」一起写的,这里照着写两步。
    db.prepare('UPDATE accounts SET quota_usd = quota_usd + 100, updated_at = ? WHERE id = ?').run(
      Date.now(),
      accountId
    );
    db.prepare(
      'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
        'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    ).run(accountId, 'recharge', 100, 0, 0, 100, orderId, '', 'wx-crash', '', Date.now());

    const before = await adminCall('/api/v1/pay/reconcile');
    expect(before.body.data.balanced).toBe(false);
    expect(before.body.data.diff.creditedNotPaid.length).toBe(1);
    expect(before.body.data.diff.creditedNotPaid[0].orderId).toBe(orderId);

    const repair = await adminCall('/api/v1/pay/reconcile/repair', { method: 'POST' });
    expect(repair.status).toBe(200);
    expect(repair.body.data.synced.length).toBe(1);
    expect(repair.body.data.synced[0].orderId).toBe(orderId);
    // 状态补齐了,账本里还是那一笔(没重复入账)
    expect(balanceOf(db, accountId).quotaUsd).toBe(100);
    const after = await adminCall('/api/v1/pay/reconcile');
    expect(after.body.data.balanced).toBe(true);
  });

  it('清算汇总:每个渠道的收款、手续费、净额都算出来', async () => {
    process.env['YUEYA_PAY_FEE_BPS'] = '600';
    await pay('plan-100'); // 990 分
    await pay('plan-500'); // 4900 分
    const res = await adminCall('/api/v1/pay/settlement');
    expect(res.status).toBe(200);
    expect(res.body.data.feeConfigured).toBe(true);
    expect(res.body.data.feeBps).toBe(600);
    const wx = res.body.data.channels.find((c: any) => c.channel === 'wechat');
    expect(wx).toBeTruthy();
    expect(wx.orderCount).toBe(2);
    expect(wx.grossCents).toBe(990 + 4900);
    expect(wx.feeCents).toBe(Math.round(((990 + 4900) * 600) / 10000));
    expect(wx.netCents).toBe(wx.grossCents - wx.feeCents);
    expect(res.body.data.totals.netCents).toBe(wx.netCents);
    delete process.env['YUEYA_PAY_FEE_BPS'];
  });

  it('费率没配 → 明确写「未配置」,不假装手续费是 0', async () => {
    delete process.env['YUEYA_PAY_FEE_BPS'];
    await pay('plan-100');
    const res = await adminCall('/api/v1/pay/settlement');
    expect(res.body.data.feeConfigured).toBe(false);
    expect(res.body.data.feeNote).toContain('没有配置');
    expect(res.body.data.totals.grossCents).toBe(990);
  });
});
