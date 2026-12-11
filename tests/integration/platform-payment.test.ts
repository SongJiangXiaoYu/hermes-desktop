import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openPlatformDb } from '../../apps/platform/src/db.js';
import { handleUserApi } from '../../apps/platform/src/api/user-billing.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { balanceOf } from '../../apps/router/src/credits.js';
import { signPaymentPayload } from '@hermes/platform-core';

/**
 * 支付渠道:下单 → 回调验签 → 幂等入账 —— 集成测试。
 *
 * 跑的是**真的**平台账本库与**真的**用户接口族。
 * 每个数字都是从库里读出来的,不是自己算的期望值。
 *
 * 钉住的:
 *   · 验签口径(去掉 signature 后的规范化 JSON → HMAC-SHA256 hex)
 *   · 幂等(同一回调重复到达只入账一次)
 *   · 账实一致(余额·冻结·扣减·解冻·流水五条都能查到且对得上)
 *   · 预扣 → 结算 → 退差的真实数值
 *   · 金额对不上 / 订单不存在 / 密钥没配 —— 一律不入账
 */
const PAY_SECRET = 'test-pay-secret-not-a-real-key';

describe('支付渠道:下单 → 回调验签 → 幂等入账', () => {
  let dir = '';
  let db: DatabaseSync;
  let server: http.Server;
  let base = '';
  let token = '';
  let accountId = '';

  beforeAll(async () => {
    process.env['YUEYA_PAY_SECRET'] = PAY_SECRET;
    dir = mkdtempSync(join(tmpdir(), 'hermes-platform-pay-'));
    db = openPlatformDb(join(dir, 'pay.db'));
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      void handleUserApi(req, res, url, url.pathname, {
        db,
        version: 'test',
        startedAt: Date.now()
      }).then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'x', retriable: false } }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    try { db.close(); } catch { /* 已关 */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    delete process.env['YUEYA_PAY_SECRET'];
  });

  beforeEach(() => {
    db.exec('DELETE FROM credit_ledger');
    db.exec('DELETE FROM holds');
    db.exec('DELETE FROM payment_events');
    db.exec('DELETE FROM payment_orders');
    db.exec('DELETE FROM accounts');
    const created = createAccount(db, { label: 'payer', quotaUsd: 10 });
    token = created.token;
    accountId = created.account.id;
  });

  const call = async (
    path: string,
    opts: { method?: string; body?: unknown; token?: string; uid?: string } = {}
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token !== undefined) headers['authorization'] = 'Bearer ' + opts.token;
    if (opts.uid !== undefined) headers['x-hermes-uid'] = opts.uid;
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

  /** 下单,返回订单。 */
  const createOrder = async (planId = 'plan-100'): Promise<any> => {
    const res = await call('/platform/v1/orders', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { planId, payChannel: 'wechat' }
    });
    expect(res.status).toBe(200);
    return res.body.data;
  };

  /** 渠道发回调(签名按口径算)。 */
  const sendCallback = async (
    order: any,
    patch: Record<string, unknown> = {},
    opts: { secret?: string; sign?: boolean } = {}
  ): Promise<{ status: number; body: any }> => {
    const unsigned: Record<string, unknown> = {
      orderId: order.orderId,
      amount: order.amount,
      channel: 'wechat',
      channelTradeNo: 'wx-' + order.orderId,
      paidAt: Date.now(),
      ...patch
    };
    const body = { ...unsigned };
    if (opts.sign !== false) {
      body['signature'] = signPaymentPayload(unsigned, opts.secret ?? PAY_SECRET);
    }
    return call('/platform/v1/pay/callback', { method: 'POST', body });
  };

  it('套餐表:价格(分)、积分、有效期都在', async () => {
    const res = await call('/platform/v1/plans', { token, uid: 'u-pay' });
    expect(res.status).toBe(200);
    const plans = res.body.data.plans;
    expect(plans.length).toBeGreaterThan(0);
    const p = plans.find((x: any) => x.id === 'plan-100');
    expect(p).toBeTruthy();
    expect(p.price).toBe(990);
    expect(p.credits).toBe(100);
    expect(p.currency).toBe('CNY');
  });

  it('下单:返回 pending 订单 + 收银台地址,金额与积分对得上套餐', async () => {
    const order = await createOrder('plan-500');
    expect(order.status).toBe('pending');
    expect(order.amount).toBe(4900);
    expect(order.credits).toBe(550); // 500 + 50 赠送
    expect(order.expiresAt).toBeGreaterThan(order.createdAt);
    // 真实支付渠道还没接,收银台地址如实为空 —— 不编一个跳过去是 404 的假地址。
    expect(order.payUrl).toBe('');
    expect(order.payUrlReady).toBe(false);
    expect(order.payHint.length).toBeGreaterThan(0);
  });

  it('验签失败 → 400 BAD_SIGNATURE,一分钱不入账', async () => {
    const order = await createOrder();
    const res = await call('/platform/v1/pay/callback', {
      method: 'POST',
      body: {
        orderId: order.orderId,
        amount: order.amount,
        channel: 'wechat',
        channelTradeNo: 'wx-bad',
        paidAt: Date.now(),
        signature: 'deadbeef'
      }
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_SIGNATURE');
    expect(balanceOf(db, accountId).quotaUsd).toBe(10); // 一分没动
  });

  it('缺签名 → 400 BAD_SIGNATURE', async () => {
    const order = await createOrder();
    const res = await sendCallback(order, {}, { sign: false });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_SIGNATURE');
    expect(balanceOf(db, accountId).quotaUsd).toBe(10);
  });

  it('密钥不对 → 400 BAD_SIGNATURE(不是 500,也不是放行)', async () => {
    const order = await createOrder();
    const res = await sendCallback(order, {}, { secret: 'another-secret' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_SIGNATURE');
    expect(balanceOf(db, accountId).quotaUsd).toBe(10);
  });

  it('验签通过 → 订单变 paid,余额加上积分,流水有一行 recharge', async () => {
    const order = await createOrder();
    const res = await sendCallback(order);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.verified).toBe(true);
    expect(res.body.data.credited).toBe(100);
    expect(res.body.data.replayed).toBe(false);

    const bal = balanceOf(db, accountId);
    expect(bal.quotaUsd).toBe(110); // 10 + 100
    expect(bal.availableUsd).toBe(110);

    const detail = await call('/platform/v1/orders/' + order.orderId, { token, uid: 'u-pay' });
    expect(detail.body.data.status).toBe('paid');
    expect(detail.body.data.paidAt).toBeGreaterThan(0);

    const ledger = await call('/platform/v1/ledger', { token, uid: 'u-pay' });
    const recharges = ledger.body.data.items.filter((i: any) => i.type === 'recharge');
    expect(recharges.length).toBe(1);
    expect(recharges[0].amount).toBe(100);
    expect(recharges[0].ref).toBe(order.orderId);
  });

  it('幂等:同一回调连发 3 次 → 只入账一次,余额只加一次', async () => {
    const order = await createOrder();
    const first = await sendCallback(order);
    expect(first.body.data.replayed).toBe(false);
    const second = await sendCallback(order);
    const third = await sendCallback(order);
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    expect(second.body.data.replayed).toBe(true);
    expect(third.body.data.replayed).toBe(true);
    // 三次返回同一个结果
    expect(second.body.data.credited).toBe(first.body.data.credited);
    expect(third.body.data.credited).toBe(first.body.data.credited);
    expect(second.body.data.balanceAfter).toBe(first.body.data.balanceAfter);

    const bal = balanceOf(db, accountId);
    expect(bal.quotaUsd).toBe(110); // 只加了一次
    const ledger = await call('/platform/v1/ledger', { token, uid: 'u-pay' });
    expect(ledger.body.data.items.filter((i: any) => i.type === 'recharge').length).toBe(1);
  });

  it('回调金额与订单金额不一致 → 409,不入账', async () => {
    const order = await createOrder();
    const res = await sendCallback(order, { amount: 999999 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDER_STATE');
    expect(balanceOf(db, accountId).quotaUsd).toBe(10);
  });

  it('订单不存在 → 404 ORDER_NOT_FOUND(签名是对的,只是没这一单)', async () => {
    const unsigned = {
      orderId: 'ord-nope',
      amount: 990,
      channel: 'wechat',
      channelTradeNo: 'wx-nope',
      paidAt: 1764000000000
    };
    const res = await call('/platform/v1/pay/callback', {
      method: 'POST',
      body: { ...unsigned, signature: signPaymentPayload(unsigned, PAY_SECRET) }
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ORDER_NOT_FOUND');
    expect(balanceOf(db, accountId).quotaUsd).toBe(10);
  });

  it('渠道密钥没配 → 503 PAY_NOT_CONFIGURED,不入账(绝不「没密钥就放行」)', async () => {
    const order = await createOrder();
    delete process.env['YUEYA_PAY_SECRET'];
    const res = await sendCallback(order);
    process.env['YUEYA_PAY_SECRET'] = PAY_SECRET;
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PAY_NOT_CONFIGURED');
    expect(balanceOf(db, accountId).quotaUsd).toBe(10);
  });

  it('账实一致:充值后余额·冻结·扣减·解冻·流水五条都能查,数字对得上', async () => {
    const order = await createOrder();
    await sendCallback(order);

    // ① 余额
    const acc = await call('/platform/v1/account', { token, uid: 'u-pay' });
    expect(acc.body.data.balance).toBeCloseTo(110, 8);
    expect(acc.body.data.used).toBeCloseTo(0, 8);
    expect(acc.body.data.frozen).toBeCloseTo(0, 8);

    // ② 冻结:预扣 30 → 冻结 30,可用 80
    const held = await call('/platform/v1/account/hold', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { amount: 30, ref: 'task-1', requestId: 'rq-hold-1' }
    });
    expect(held.status).toBe(200);
    const acc2 = await call('/platform/v1/account', { token, uid: 'u-pay' });
    expect(acc2.body.data.frozen).toBeCloseTo(30, 8);
    expect(acc2.body.data.balance).toBeCloseTo(80, 8);

    // ③ 扣减 + 退差:预扣 30 实扣 12 → 实扣 12、退差 18
    const settled = await call('/platform/v1/hold/' + held.body.data.holdId + '/settle', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { actualAmount: 12 }
    });
    expect(settled.status).toBe(200);
    expect(settled.body.data.charged).toBeCloseTo(12, 8);
    expect(settled.body.data.refunded).toBeCloseTo(18, 8);
    expect(settled.body.data.balanceAfter).toBeCloseTo(98, 8);

    // ④ 解冻:再预扣 20 再整笔解冻 → 钱回到 98
    const held2 = await call('/platform/v1/account/hold', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { amount: 20, ref: 'task-2', requestId: 'rq-hold-2' }
    });
    const released = await call('/platform/v1/hold/' + held2.body.data.holdId + '/release', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { reason: '上游失败' }
    });
    expect(released.status).toBe(200);
    expect(released.body.data.released).toBeCloseTo(20, 8);
    expect(released.body.data.balanceAfter).toBeCloseTo(98, 8);

    // ⑤ 流水:recharge / hold / settle / release 四类都在,最后一行的余额 = 账户余额
    const ledger = await call('/platform/v1/ledger', { token, uid: 'u-pay' });
    const types = ledger.body.data.items.map((i: any) => i.type);
    expect(types).toContain('recharge');
    expect(types).toContain('hold');
    expect(types).toContain('settle');
    expect(types).toContain('release');
    const last = ledger.body.data.items[ledger.body.data.items.length - 1];
    expect(last.balanceAfter).toBeCloseTo(98, 8);

    // 账本四件套与流水最后一行必须一致(账实一致)
    const bal = balanceOf(db, accountId);
    expect(bal.quotaUsd).toBeCloseTo(110, 8);
    expect(bal.usedUsd).toBeCloseTo(12, 8);
    expect(bal.heldUsd).toBeCloseTo(0, 8);
    expect(bal.availableUsd).toBeCloseTo(98, 8);
    expect(last.balanceAfter).toBeCloseTo(bal.availableUsd, 8);
  });

  it('预扣 → 结算 → 退差:扣掉的钱是实扣,退差真的回到可用余额', async () => {
    const order = await createOrder();
    await sendCallback(order);
    const held = await call('/platform/v1/account/hold', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { amount: 50, ref: 'task-billing', requestId: 'rq-billing' }
    });
    expect(held.body.data.amount).toBeCloseTo(50, 8);
    expect(held.body.data.balanceAfter).toBeCloseTo(60, 8); // 110 - 50
    const settled = await call('/platform/v1/hold/' + held.body.data.holdId + '/settle', {
      method: 'POST',
      token,
      uid: 'u-pay',
      body: { actualAmount: 17.25 }
    });
    expect(settled.body.data.charged).toBeCloseTo(17.25, 8);
    expect(settled.body.data.refunded).toBeCloseTo(32.75, 8); // 50 - 17.25
    expect(settled.body.data.balanceAfter).toBeCloseTo(92.75, 8); // 110 - 17.25
    const bal = balanceOf(db, accountId);
    expect(bal.usedUsd).toBeCloseTo(17.25, 8);
    expect(bal.heldUsd).toBeCloseTo(0, 8);
    expect(bal.availableUsd).toBeCloseTo(92.75, 8);
  });

  it('回调事件有记录:验签结果、处理结果都留痕(对账要靠它)', async () => {
    const order = await createOrder();
    await sendCallback(order);
    await sendCallback(order); // 重放一次
    const rows = db
      .prepare('SELECT order_id, signature_ok, result FROM payment_events ORDER BY id')
      .all() as Array<{ order_id: string; signature_ok: number; result: string }>;
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.signature_ok === 1)).toBe(true);
    expect(rows[0]?.result).toBe('credited');
    expect(rows[1]?.result).toBe('replayed');
  });
});
