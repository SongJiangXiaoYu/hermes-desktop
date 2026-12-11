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
import { judgeRateAbuse } from '@hermes/platform-core';
import { recordRiskEvent } from '../../apps/platform/src/api/risk.js';

/**
 * 客服工单 · 退款 · 发票 · 风控 —— **HTTP 集成**测试。
 *
 * 跑的是**真的**平台用户接口(真 HTTP、真鉴权、真账本库)。
 * 数字从库里读出来,不是自己算的期望值。
 *
 * 钉住的:
 *   · 用户侧工单/退款/发票/风控四个端点真能调通;
 *   · 越权(令牌↔UID 对不上)被拒**并且落一条风控事件**(有证据);
 *   · 命中拦截后,被拦的账号拿到的是「因为什么 + 怎么申诉」;
 *   · 退款端点真把积分退到账本(余额与流水都对得上)。
 */
describe('客服接口族(HTTP 集成)', () => {
  let dir = '';
  let db: DatabaseSync;
  let server: http.Server;
  let base = '';
  let token = '';
  let accountId = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-support-http-'));
    db = openPlatformDb(join(dir, 'support-http.db'));
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      void handleUserApi(req, res, url, url.pathname, {
        db,
        version: 'test',
        startedAt: Date.now()
      }).then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'x', retriable: false } })
          );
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
  });

  beforeEach(() => {
    db.exec('DELETE FROM credit_ledger');
    db.exec('DELETE FROM holds');
    db.exec('DELETE FROM accounts');
    db.exec('DELETE FROM support_ticket');
    db.exec('DELETE FROM support_ticket_event');
    db.exec('DELETE FROM support_refund');
    db.exec('DELETE FROM support_risk_event');
    db.exec('DELETE FROM support_invoice');
    const created = createAccount(db, { label: 'user', quotaUsd: 100 });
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

  it('建工单 → 查工单 → 申请退款:积分真的回到账本', async () => {
    const created = await call('/platform/v1/tickets', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { subject: '模型报错没给结果', body: '扣了积分但没拿到答案,要求退积分' }
    });
    expect(created.status).toBe(200);
    const ticketId = created.body.data.ticket.id as string;
    expect(ticketId).toBeTruthy();

    const before = balanceOf(db, accountId).availableUsd;
    const refunded = await call('/platform/v1/tickets/' + ticketId + '/refund', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { amount: 8, reason: '服务未提供', kind: 'usage', requestId: 'http-req-1' }
    });
    expect(refunded.status).toBe(200);
    expect(refunded.body.data.refund.amount).toBeCloseTo(8, 8);
    // 账本余额真的多了 8。
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(before + 8, 8);
    // 账本里有一行 refund。
    const rows = db
      .prepare("SELECT type, amount_usd FROM credit_ledger WHERE account_id = ? AND type = 'refund'")
      .all(accountId) as Array<Record<string, unknown>>;
    expect(rows.length).toBe(1);
    expect(Number(rows[0]!['amount_usd'])).toBeCloseTo(8, 8);

    // 退款单列表能查到,带账本行号。
    const list = await call('/platform/v1/refunds', { token, uid: 'u1' });
    expect(list.body.data.refunds.length).toBe(1);
    expect(Number(list.body.data.refunds[0].ledgerId)).toBeGreaterThan(0);

    // 工单时间线里有这次退款。
    const got = await call('/platform/v1/tickets/' + ticketId, { token, uid: 'u1' });
    expect(got.body.data.ticket.events.some((e: any) => e.kind === 'refund')).toBe(true);
  });

  it('退款幂等:同一个 requestId 调两次只退一次', async () => {
    const created = await call('/platform/v1/tickets', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { subject: '重复退款测试', body: 'x' }
    });
    const ticketId = created.body.data.ticket.id as string;
    const first = await call('/platform/v1/tickets/' + ticketId + '/refund', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { amount: 10, reason: 'r', requestId: 'dup-http' }
    });
    expect(first.status).toBe(200);
    const after1 = balanceOf(db, accountId).availableUsd;
    const second = await call('/platform/v1/tickets/' + ticketId + '/refund', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { amount: 10, reason: 'r', requestId: 'dup-http' }
    });
    expect(second.status).toBe(200);
    expect(second.body.data.replayed).toBe(true);
    expect(balanceOf(db, accountId).availableUsd).toBeCloseTo(after1, 8);
  });

  it('越权:令牌与 UID 对不上 → 403,并且落一条风控事件(有证据)', async () => {
    await call('/platform/v1/account', { token, uid: 'u1' });
    const res = await call('/platform/v1/account', { token, uid: 'u2' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UID_MISMATCH');
    // 证据:风控表里有这次越权。
    const events = db
      .prepare('SELECT kind, reason, appeal_path FROM support_risk_event')
      .all() as Array<Record<string, unknown>>;
    expect(events.length).toBe(1);
    expect(String(events[0]!['kind'])).toBe('unauthorized');
    expect(String(events[0]!['reason'])).toContain('越权');
    // 恢复路径也留着了。
    expect(String(events[0]!['appeal_path'])).toContain('申诉');
  });

  it('拦截中的账号:拿到的是「因为什么 + 怎么申诉」,不是干巴巴的失败', async () => {
    const verdict = judgeRateAbuse(
      Array.from({ length: 60 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    recordRiskEvent(db, { accountId, uid: 'u1', verdict });
    const res = await call('/platform/v1/account', { token, uid: 'u1' });
    expect(res.status).toBe(403);
    const message = String(res.body.error.message);
    expect(message).toContain('超过阈值');
    expect(message).toContain('申诉');
    // 错误体带 retriable:客户端知道这事儿能不能重试。
    expect(typeof res.body.error.retriable).toBe('boolean');
  });

  it('风控自助查询:用户能看到自己被命中了什么', async () => {
    const verdict = judgeRateAbuse(
      Array.from({ length: 30 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    recordRiskEvent(db, { accountId, uid: 'u1', verdict });
    const res = await call('/platform/v1/risk', { token, uid: 'u1' });
    expect(res.status).toBe(200);
    expect(res.body.data.events.length).toBe(1);
    expect(res.body.data.events[0].reason).toContain('超过阈值');
    expect(res.body.data.events[0].appealPath).toContain('申诉');
    // 限流(非拦截)时 blocked 为 null。
    expect(res.body.data.blocked).toBeNull();
  });

  it('风控申诉:建工单 + 事件转申诉中,用户拿到工单号', async () => {
    const verdict = judgeRateAbuse(
      Array.from({ length: 30 }, () => ({ at: Date.now() })),
      Date.now(),
      { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
    );
    const event = recordRiskEvent(db, { accountId, uid: 'u1', verdict });
    const res = await call('/platform/v1/risk/' + event.id + '/appeal', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { subject: '风控申诉', body: '这是正常业务流量' }
    });
    expect(res.status).toBe(200);
    expect(res.body.data.ticket.id).toBeTruthy();
    expect(res.body.data.event.resolution).toBe('appealing');
    expect(res.body.data.event.ticketId).toBe(res.body.data.ticket.id);
  });

  it('发票:没接税控时只受理申请(pending),不假装已开票', async () => {
    const now = Date.now();
    db.prepare(
      'INSERT INTO payment_orders(id,account_id,uid,plan_id,channel,status,amount_cents,credits,' +
        'currency,channel_trade_no,paid_at,credited,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      'ord-http',
      accountId,
      'u1',
      'plan-100',
      'wechat',
      'paid',
      990,
      100,
      'CNY',
      'wx-http',
      now,
      1,
      now,
      now + 60000
    );
    const bills = await call('/platform/v1/bills', { token, uid: 'u1' });
    expect(bills.status).toBe(200);
    expect(bills.body.data.bills.length).toBe(1);
    const period = bills.body.data.bills[0].period as string;

    const inv = await call('/platform/v1/invoices', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { period, title: '某某公司', taxNo: '91310000MA1FL0000X', email: 'a@b.com' }
    });
    expect(inv.status).toBe(200);
    expect(inv.body.data.invoice.status).toBe('pending');
    expect(inv.body.data.invoice.downloadUrl).toBe('');
  });

  it('工单:没带令牌 → 401(不泄露任何信息)', async () => {
    const res = await call('/platform/v1/tickets', { uid: 'u1' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('工单:别人的单子查不到(403 而不是泄露内容)', async () => {
    const created = await call('/platform/v1/tickets', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { subject: '私密内容', body: 'x' }
    });
    const ticketId = created.body.data.ticket.id as string;
    // 换 UID(令牌已绑 u1)→ 403。
    const res = await call('/platform/v1/tickets/' + ticketId, { token, uid: 'u2' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UID_MISMATCH');
  });
});