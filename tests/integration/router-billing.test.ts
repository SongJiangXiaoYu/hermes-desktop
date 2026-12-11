import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';

/**
 * 两种计费模式下的账。
 *
 * 拍板(2026-11-23):决策开销不向用户单独收费。
 *  - local(用户自己的 key):它花的是用户的钱 → **照实计入额度**(防跑飞);
 *  - hosted(运营方的 key):是服务方的成本 → **不计入用户的账**,
 *    但明细里照实记真实成本(运营方看得到),不做假账。
 */

interface Started {
  router: RouterServer;
  base: string;
  token: string;
}

describe('决策费的计费口径', () => {
  let dir = '';
  let upstream: http.Server;
  let local: Started;
  let hosted: Started;
  /** 假上游被叫了几次(额度被拒时必须是 0)。 */
  let upstreamHits = 0;
  /** 执行那一跳被叫了几次(决策跳不算 —— 那是另一跳的事)。 */
  let executionHits = 0;

  const start = async (name: string, mode: 'local' | 'hosted'): Promise<Started> => {
    const router = await startRouter({
      dbFile: join(dir, name + '.db'),
      port: 0,
      billingMode: mode
    });
    const base = 'http://127.0.0.1:' + router.port;
    const token = createAccount(router.db, { label: name, quotaUsd: 5 }).token;
    return { router, base, token };
  };

  /** 发一次对话,返回响应(不预设状态)。 */
  const chatRes = async (s: Started, token = s.token): Promise<Response> => {
    // 决策缓存是模块级的:上一个用例判过的结论会把这一次「命中」掉
    // (那一跳压根没发,决策行是 0 成本)—— 每个用例都要真的判一次。
    const { resetDecisionCache } = await import('../../apps/router/src/decision.js');
    resetDecisionCache();
    return fetch(s.base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
  };

  const chat = async (s: Started, token = s.token): Promise<void> => {
    const res = await chatRes(s, token);
    await res.text();
    expect(res.status).toBe(200);
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-billing-'));
    // 假上游:决策那一跳与执行那一跳都回一段像样的东西。
    upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += String(c); });
      req.on('end', () => {
        upstreamHits++;
        let parsed: { stream?: boolean } = {};
        try { parsed = JSON.parse(raw); } catch { /* 当执行跳处理 */ }
        if (parsed.stream === false) {
          // 决策跳(非流式)。
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({
              difficulty: 'easy',
              preferred_model: 'minimax-m31-flash',
              reason: '很简单',
              confidence: 0.9
            }) } }],
            usage: { prompt_tokens: 8, completion_tokens: 4 }
          }));
          return;
        }
        executionHits++;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }]
        }) + '\n\n');
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 7 }
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    process.env.YUEYA_UPSTREAM_BASE_URL =
      'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/v1';
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    local = await start('local', 'local');
    hosted = await start('hosted', 'hosted');
  });

  afterAll(async () => {
    await local?.router.close();
    await hosted?.router.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    delete process.env.YUEYA_UPSTREAM_KEY;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('本地模式:决策开销照实计入余额(它是用户自己 key 的花销)', async () => {
    await chat(local);
    const res = await fetch(local.base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + local.token }
    });
    const body = await res.json() as { data: { used_usd: number; billing_mode: string } };
    expect(body.data.billing_mode).toBe('local');
    // 余额 = 决策那一跳 + 执行那一跳(两行都算)。
    const rows = local.router.db
      .prepare('SELECT cost_usd FROM requests')
      .all() as Array<{ cost_usd: number }>;
    const sum = rows.reduce((s, r) => s + r.cost_usd, 0);
    expect(body.data.used_usd).toBeCloseTo(sum, 10);
    expect(body.data.used_usd).toBeGreaterThan(0);
  });

  it('托管模式:决策开销不计入用户的账,但明细里是真实成本', async () => {
    await chat(hosted);
    const res = await fetch(hosted.base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + hosted.token }
    });
    const body = await res.json() as { data: { used_usd: number; billing_mode: string } };
    expect(body.data.billing_mode).toBe('hosted');
    const rows = hosted.router.db
      .prepare('SELECT kind, cost_usd FROM requests ORDER BY rowid')
      .all() as Array<{ kind: string; cost_usd: number }>;
    const decision = rows.find((r) => r.kind === 'decision');
    const usage = rows.find((r) => r.kind === 'usage');
    expect(decision).toBeTruthy();
    expect(usage).toBeTruthy();
    // 明细里是真实成本(运营方看得到,不做假账)。
    expect(decision!.cost_usd).toBeGreaterThan(0);
    // 余额里只有执行那一跳 —— 路由开销由服务方承担。
    expect(body.data.used_usd).toBeCloseTo(usage!.cost_usd, 10);
    expect(body.data.used_usd).toBeLessThan(decision!.cost_usd + usage!.cost_usd);
  });

  it('余额不够预扣:请求被拒(402),而且执行那一跳一次都不发', async () => {
    // 额度给到几乎为零:预扣(最坏情况的估算)直接被拒。
    //
    // 口径变了(2026-11-25):以前是「先放过去、事后扣」,所以额度不够也能
    // 跑完一次再在下一次拒;现在改成**先预扣再发**,余额不够就直接拒。
    // 这才是「不许超支」的真口径 —— 超支的口子就是事后扣出来的。
    const tiny = createAccount(local.router.db, { label: 'tiny', quotaUsd: 0.0000001 }).token;
    const execBefore = executionHits;
    const rowsBefore = local.router.db
      .prepare('SELECT id FROM requests WHERE account_id = (SELECT id FROM accounts WHERE label = ?) AND kind = ?')
      .all('tiny', 'usage');
    const res = await chatRes(local, tiny);
    const body = await res.json() as {
      ok: boolean;
      error: string;
      available_usd?: number;
      required_usd?: number;
      recharge_hint?: string;
    };
    expect(res.status).toBe(402);
    expect(body.ok).toBe(false);
    expect(body.error).toContain('余额');
    // 402 的正文必须带「下一步」:可用多少、要多少、充值入口 ——
    // 只说一句「余额不足」等于把「现在该干什么」藏起来。
    // 可用余额:决策那一跳(本地模式按实扣)已经把这 0.0000001 额度花掉了大半,
    // 所以到这里可用已经是 0 —— 这正是「余额不足」要说清的事实。
    expect(body.available_usd).toBeLessThanOrEqual(0.0000001);
    expect(body.required_usd).toBeGreaterThan(0);
    expect(body.recharge_hint).toBeTruthy();
    // 执行那一跳一次都不能发(上游压根没跑)。
    expect(executionHits).toBe(execBefore);
    // 账本里也不能多出一行执行明细:没花钱就没有行。
    const rowsAfter = local.router.db
      .prepare('SELECT id FROM requests WHERE account_id = (SELECT id FROM accounts WHERE label = ?) AND kind = ?')
      .all('tiny', 'usage');
    expect(rowsAfter.length).toBe(rowsBefore.length);
  });

  it('额度为 0 的账号:第一次请求就拒', async () => {
    const zero = createAccount(local.router.db, { label: 'zero', quotaUsd: 0 }).token;
    const hitsBefore = upstreamHits;
    const res = await chatRes(local, zero);
    await res.text();
    expect(res.status).toBe(402);
    expect(upstreamHits).toBe(hitsBefore);
  });

  it('被拒之后余额与流水仍然查得到(用户要能看见为什么被拒)', async () => {
    const tiny = createAccount(local.router.db, { label: 'tiny2', quotaUsd: 0.0000001 }).token;
    const first = await chatRes(local, tiny);
    await first.text();
    expect(first.status).toBe(402);

    const res = await fetch(local.base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + tiny }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { used_usd: number; quota_usd: number; held_usd: number; remaining_usd: number } };
    expect(body.data.quota_usd).toBeCloseTo(0.0000001, 10);
    // 冻结必须是 0:预扣没成功,一分钱都没占住。
    expect(body.data.held_usd).toBe(0);
    // 可用余额 = 总额 - 已用 - 冻结:决策那一跳(本地模式实扣)已经把这
    // 点微额额度花超了,所以可用是 0(不是负数 —— 界面不能显示负余额)。
    expect(body.data.remaining_usd).toBe(0);
    // 用户侧流水里也没有「预扣」那一行 —— 没收住钱就没有那一行。
    const creditRows = local.router.db
      .prepare('SELECT type FROM credit_ledger WHERE account_id = (SELECT id FROM accounts WHERE label = ?) AND type = ?')
      .all('tiny2', 'hold');
    expect(creditRows.length).toBe(0);
  });

  it('本地模式:冻结的额度退回来了,扣的只是实际花费(退差)', async () => {
    const token = createAccount(local.router.db, { label: 'quota-local', quotaUsd: 5 }).token;
    await chatRes(local, token).then((r) => r.text());
    const acc = local.router.db
      .prepare('SELECT id FROM accounts WHERE label = ?')
      .get('quota-local') as { id: string };
    const rows = local.router.db
      .prepare('SELECT kind, cost_usd FROM requests WHERE account_id = ? ORDER BY rowid')
      .all(acc.id) as Array<{ kind: string; cost_usd: number }>;
    const actual = rows.reduce((s, r) => s + r.cost_usd, 0);
    // 冻结的必须已经退回来:调用结束了,不该还有钱被占着。
    const held = local.router.db
      .prepare('SELECT held_usd FROM accounts WHERE id = ?')
      .get(acc.id) as { held_usd: number };
    expect(held.held_usd).toBe(0);
    // 扣掉的 = 真实花费(决策那一跳 + 执行那一跳),不是预扣的估算值。
    const used = local.router.db
      .prepare('SELECT used_usd FROM accounts WHERE id = ?')
      .get(acc.id) as { used_usd: number };
    expect(used.used_usd).toBeCloseTo(actual, 10);
    // 预扣的估算值比实际花费大(输出按上限估的)—— 所以退差是真的退了。
    const holds = local.router.db
      .prepare('SELECT amount_usd FROM holds WHERE account_id = ?')
      .all(acc.id) as Array<{ amount_usd: number }>;
    expect(holds.length).toBe(1);
    expect(holds[0]!.amount_usd).toBeGreaterThan(actual);
  });

  it('托管模式:同一个额度下,比本地模式少扣一笔决策开销', async () => {
    const localToken = createAccount(local.router.db, { label: 'cmp-local', quotaUsd: 5 }).token;
    const hostedToken = createAccount(hosted.router.db, { label: 'cmp-hosted', quotaUsd: 5 }).token;
    await chatRes(local, localToken).then((r) => r.text());
    await chatRes(hosted, hostedToken).then((r) => r.text());
    const usedOf = (label: string): number => {
      const row = local.router.db
        .prepare('SELECT used_usd FROM accounts WHERE label = ?')
        .get(label) as { used_usd: number } | undefined;
      return row?.used_usd ?? 0;
    };
    const localUsed = usedOf('cmp-local');
    const hostedUsed = hosted.router.db
      .prepare('SELECT used_usd FROM accounts WHERE label = ?')
      .get('cmp-hosted') as { used_usd: number } | undefined;
    // 托管模式少扣的正好是决策那一跳的钱。
    expect(localUsed).toBeGreaterThan(hostedUsed?.used_usd ?? 0);
  });
});
