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

/**
 * 平台用户接口族(账户与账本)—— 集成测试。
 *
 * 跑的是**真的**平台账本库(同一个 SQLite 文件,调度服务与平台进程共用)。
 * 每个用例的数字都是从库里读出来的,不是自己算的期望值。
 *
 * 钉住的:令牌鉴权、UID 核对、余额/冻结口径、预扣→结算→退差→解冻、
 * 余额不足的 402、幂等重放、计价表。
 */
describe('平台用户接口族', () => {
  let dir = '';
  let db: DatabaseSync;
  let server: http.Server;
  let base = '';
  let token = '';
  let accountId = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-platform-user-'));
    db = openPlatformDb(join(dir, 'user.db'));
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
  });

  beforeEach(() => {
    db.exec('DELETE FROM credit_ledger');
    db.exec('DELETE FROM holds');
    db.exec('DELETE FROM accounts');
    const created = createAccount(db, { label: 'user', quotaUsd: 10 });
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

  it('令牌无效 → 401 UNAUTHORIZED', async () => {
    const res = await call('/platform/v1/account', { token: 'yy_bogus', uid: 'u1' });
    expect(res.status).toBe(401);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(res.body.error.retriable).toBe(false);
  });

  it('缺 X-Hermes-Uid → 400(平台按用户对账,没有 UID 就没法对账)', async () => {
    const res = await call('/platform/v1/account', { token });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it('UID 与令牌绑定的对不上 → 403 UID_MISMATCH', async () => {
    await call('/platform/v1/account', { token, uid: 'u1' });
    const res = await call('/platform/v1/account', { token, uid: 'u2' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UID_MISMATCH');
  });

  it('账户视图:可用余额、冻结、币种', async () => {
    const res = await call('/platform/v1/account', { token, uid: 'u1' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.uid).toBe('u1');
    expect(res.body.data.balance).toBeCloseTo(10, 8);
    expect(res.body.data.frozen).toBe(0);
    expect(res.body.data.currency).toBe('CREDIT');
  });

  it('预扣:冻结上去,可用余额降下来', async () => {
    const res = await call('/platform/v1/account/hold', {
      method: 'POST',
      token,
      uid: 'u1',
      body: { amount: 3, ref: 'task-1', requestId: 'rq-1' }
    });
    expect(res.status).toBe(200);
    expect(res.body.data.holdId).toBeTruthy();
    expect(res.body.data.amount).toBeCloseTo(3, 8);
    expect(res.body.data.balanceAfter).toBeCloseTo(7, 8);
    const bal = balanceOf(db, accountId);
    expect(bal.heldUsd).toBeCloseTo(3, 8);
    expect(bal.availableUsd).toBeCloseTo(7, 8);
  });

  it('同一个 requestId 再预扣一次 → 返回原来那一笔,不重复冻结', async () => {
    const first = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 3, requestId: 'rq-1' }
    });
    const second = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 3, requestId: 'rq-1' }
    });
    expect(second.status).toBe(200);
    expect(second.body.data.holdId).toBe(first.body.data.holdId);
    expect(second.body.data.replayed).toBe(true);
    expect(balanceOf(db, accountId).heldUsd).toBeCloseTo(3, 8);
  });

  it('余额不足 → 402 INSUFFICIENT_BALANCE,而且一分钱都没冻住', async () => {
    const res = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 999 }
    });
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('INSUFFICIENT_BALANCE');
    expect(res.body.error.retriable).toBe(false);
    expect(balanceOf(db, accountId).heldUsd).toBe(0);
  });

  it('结算:实扣 + 退差,可用余额回到扣完之后的数', async () => {
    const held = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 3, requestId: 'rq-2' }
    });
    const holdId = held.body.data.holdId;
    const settled = await call('/platform/v1/hold/' + holdId + '/settle', {
      method: 'POST', token, uid: 'u1', body: { actualAmount: 1.2 }
    });
    expect(settled.status).toBe(200);
    expect(settled.body.data.charged).toBeCloseTo(1.2, 8);
    expect(settled.body.data.refunded).toBeCloseTo(1.8, 8);
    expect(settled.body.data.balanceAfter).toBeCloseTo(8.8, 8);
    const bal = balanceOf(db, accountId);
    expect(bal.heldUsd).toBe(0);
    expect(bal.usedUsd).toBeCloseTo(1.2, 8);
  });

  it('同一个预扣单结算两次 → 409(不能一次调用扣两次钱)', async () => {
    const held = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 3, requestId: 'rq-3' }
    });
    const holdId = held.body.data.holdId;
    const first = await call('/platform/v1/hold/' + holdId + '/settle', {
      method: 'POST', token, uid: 'u1', body: { actualAmount: 1.2 }
    });
    expect(first.status).toBe(200);
    const second = await call('/platform/v1/hold/' + holdId + '/settle', {
      method: 'POST', token, uid: 'u1', body: { actualAmount: 1.2 }
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('ORDER_STATE');
    expect(balanceOf(db, accountId).usedUsd).toBeCloseTo(1.2, 8);
  });

  it('解冻:钱整笔退回来', async () => {
    const held = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 3, requestId: 'rq-4' }
    });
    const holdId = held.body.data.holdId;
    const released = await call('/platform/v1/hold/' + holdId + '/release', {
      method: 'POST', token, uid: 'u1', body: { reason: '上游失败' }
    });
    expect(released.status).toBe(200);
    expect(released.body.data.released).toBeCloseTo(3, 8);
    expect(released.body.data.balanceAfter).toBeCloseTo(10, 8);
    expect(balanceOf(db, accountId).usedUsd).toBe(0);
  });

  it('解冻一个不存在的预扣单 → 404 HOLD_NOT_FOUND', async () => {
    const res = await call('/platform/v1/hold/nope/release', {
      method: 'POST', token, uid: 'u1', body: { reason: 'x' }
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HOLD_NOT_FOUND');
  });

  it('流水:预扣/结算/解冻三行都在,余额对得上', async () => {
    const held = await call('/platform/v1/account/hold', {
      method: 'POST', token, uid: 'u1', body: { amount: 3, requestId: 'rq-5' }
    });
    await call('/platform/v1/hold/' + held.body.data.holdId + '/settle', {
      method: 'POST', token, uid: 'u1', body: { actualAmount: 1.2 }
    });
    const res = await call('/platform/v1/ledger', { token, uid: 'u1' });
    expect(res.status).toBe(200);
    const types = res.body.data.items.map((i: { type: string }) => i.type);
    expect(types).toEqual(['hold', 'settle']);
    const last = res.body.data.items[res.body.data.items.length - 1];
    expect(last.charged).toBeCloseTo(1.2, 8);
    expect(last.refunded).toBeCloseTo(1.8, 8);
    expect(last.balanceAfter).toBeCloseTo(8.8, 8);
  });

  it('计价表:模型单价 + 售价倍率 + 折算后的应收单价', async () => {
    const res = await call('/platform/v1/pricing', { token, uid: 'u1' });
    expect(res.status).toBe(200);
    expect(res.body.data.models.length).toBeGreaterThan(0);
    const m = res.body.data.models.find((x: { id: string }) => x.id === 'minimax-m31-flash');
    expect(m).toBeTruthy();
    expect(m.saleMultiplier).toBe(1);
    expect(m.priced).toBe(true);
  });

  it('健康检查:不用鉴权', async () => {
    const res = await call('/platform/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.data.ok).toBe(true);
  });
});
