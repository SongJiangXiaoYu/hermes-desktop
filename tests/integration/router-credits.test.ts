import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { refreshPolicies } from '../../apps/router/src/policy.js';
import { listCreditLedger, balanceOf } from '../../apps/router/src/credits.js';
import { activeProviderSlots } from '../../apps/router/src/limiter.js';

/**
 * 计费引擎的端到端证据:预扣 → 结算 → 退差 → 失败兜底。
 *
 * 这一组用例跑的是**真的**调度服务 + **真的**上游(本机假上游):
 * 账上的每一个数都是从数据库里读出来的,不是断言一个自己算的期望值。
 *
 * 钉住的四件事:
 *  1. 一次成功的调用:先冻结、后结算,冻结的额度退回来了,扣的只是实际花费;
 *  2. 平台改售价倍率之后:成本那一列**一个字节都不变**,应收 = 成本 × 倍率;
 *  3. 上游挂了:冻结的额度整笔退回,用户一分钱不少;
 *  4. 余额不够:402,而且执行那一跳一次都不发。
 */

describe('计费引擎:预扣 → 结算 → 退差 → 失败兜底', () => {
  let dir = '';
  let upstream: http.Server;
  let router: RouterServer;
  let base = '';
  let token = '';
  let accountId = '';
  /** 假上游的形态:ok 正常,fail 执行跳返 500,slow 等测试放行。 */
  let upstreamMode: 'ok' | 'fail' | 'slow' = 'ok';
  /** slow 模式下,放行那个等待着的上游响应(测试调用)。 */
  let releaseSlow: (() => void) | null = null;
  /** 执行那一跳被叫了几次。 */
  let executionHits = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-credits-'));
    /** 执行那一跳的正常响应。 */
    const writeExecution = (res: http.ServerResponse): void => {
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
    };
    upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += String(c); });
      req.on('end', () => {
        let parsed: { stream?: boolean } = {};
        try { parsed = JSON.parse(raw); } catch { /* 当执行跳处理 */ }
        if (parsed.stream === false) {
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
        if (upstreamMode === 'fail') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'boom' } }));
          return;
        }
        if (upstreamMode === 'slow') {
          // 等测试放行:靠 sleep 猜时间就是 flaky 的来源(并行跑时窗口会错过)。
          setTimeout(() => {
            releaseSlow = () => writeExecution(res);
          }, 0);
          return;
        }
        writeExecution(res);

      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    process.env.YUEYA_UPSTREAM_BASE_URL =
      'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/v1';
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'credits.db'), port: 0, billingMode: 'local' });
    base = 'http://127.0.0.1:' + router.port;
    const created = createAccount(router.db, { label: 'credits', quotaUsd: 5 });
    token = created.token;
    accountId = created.account.id;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    delete process.env.YUEYA_UPSTREAM_KEY;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  beforeEach(() => {
    upstreamMode = 'ok';
    router.db.prepare('DELETE FROM credit_ledger').run();
    router.db.prepare('DELETE FROM holds').run();
    router.db.prepare('DELETE FROM ledger').run();
    router.db.prepare('DELETE FROM requests').run();
    router.db.prepare('UPDATE accounts SET used_usd = 0, held_usd = 0 WHERE id = ?').run(accountId);
    router.db.prepare('DELETE FROM platform_policy').run();
    router.db.prepare('DELETE FROM platform_provider').run();
    refreshPolicies(router.db);
  });

  const chat = async (): Promise<Response> => {
    const { resetDecisionCache } = await import('../../apps/router/src/decision.js');
    resetDecisionCache();
    return fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
  };

  it('一次成功调用:先冻结、后结算,冻结的退回来了,扣的只是实际花费', async () => {
    const res = await chat();
    await res.text();
    expect(res.status).toBe(200);

    const bal = balanceOf(router.db, accountId);
    // 调用结束:不该还有钱被占着。
    expect(bal.heldUsd).toBe(0);
    // 已用 = 真实花费(决策那一跳 + 执行那一跳),不是预扣的估算值。
    const reqRows = router.db
      .prepare('SELECT kind, cost_usd FROM requests')
      .all() as Array<{ kind: string; cost_usd: number }>;
    // 决策那一跳也必须落账 —— 少了它就是「记账失败被静默吞掉」,
    // 那一类 bug 只能靠这条断言钉住。
    expect(reqRows.filter((r) => r.kind === 'decision').length).toBe(1);
    expect(reqRows.filter((r) => r.kind === 'usage').length).toBe(1);
    const actual = reqRows.reduce((s, r) => s + r.cost_usd, 0);
    const decisionCost = reqRows
      .filter((r) => r.kind === 'decision')
      .reduce((s, r) => s + r.cost_usd, 0);
    const execCost = reqRows
      .filter((r) => r.kind === 'usage')
      .reduce((s, r) => s + r.cost_usd, 0);
    expect(actual).toBeGreaterThan(0);
    expect(bal.usedUsd).toBeCloseTo(actual, 10);

    const rows = listCreditLedger(router.db, { accountId });
    // 三行:决策那一跳的直接扣款 + 执行那一跳的预扣 + 结算。
    expect(rows.map((r) => r.type)).toEqual(['settle', 'hold', 'settle']);
    // 决策那一跳没法预扣(选型之前还不知道用哪个模型)—— 直接扣,
    // 但用户侧流水里也得有这一行,否则流水解释不了余额。
    expect(rows[0]!.amountUsd).toBeLessThan(0);
    expect(rows[0]!.chargedUsd).toBeCloseTo(decisionCost, 10);
    // 预扣是「占住」:钱包变化是负的。
    const holdRow = rows[1]!;
    expect(holdRow.amountUsd).toBeLessThan(0);
    // 冻结的额度比实际花费大(输出按上限估的)—— 所以退差是真的退了。
    expect(-holdRow.amountUsd).toBeGreaterThan(execCost);
    // 结算:实扣 + 退差。
    const settleRow = rows[2]!;
    expect(settleRow.chargedUsd).toBeCloseTo(execCost, 10);
    expect(settleRow.refundedUsd).toBeCloseTo(-holdRow.amountUsd - execCost, 10);
    expect(settleRow.refundedUsd).toBeGreaterThan(0);
    // 预扣单的最终状态与实扣对得上。
    const hold = router.db
      .prepare('SELECT status, amount_usd, actual_usd FROM holds')
      .get() as { status: string; amount_usd: number; actual_usd: number };
    expect(hold.status).toBe('settled');
    // 实扣 = 执行那一跳的花费(决策那一跳是另一跳,不走这个预扣)。
    expect(hold.actual_usd).toBeCloseTo(execCost, 10);
    expect(hold.amount_usd).toBeGreaterThan(execCost);
  });

  it('平台改售价倍率之后:成本那一列不变,应收 = 成本 × 倍率', async () => {
    // 先按倍率 1 跑一次,记下成本列。
    const first = await chat();
    await first.text();
    expect(first.status).toBe(200);
    const costBefore = (router.db
      .prepare('SELECT cost_usd FROM requests ORDER BY rowid')
      .all() as Array<{ cost_usd: number }>).map((r) => r.cost_usd);

    // 平台下发倍率 2(灰度 100)。调度侧有 2 秒 TTL 缓存,这里强制重读。
    router.db
      .prepare(
        'INSERT INTO platform_policy(model_id,listed,sale_multiplier,gray_percent,note,updated_at)' +
          " VALUES(?,1,?,100,'',?)"
      )
      .run('minimax-m31-flash', 2, Date.now());
    refreshPolicies(router.db);

    router.db.prepare('DELETE FROM credit_ledger').run();
    router.db.prepare('DELETE FROM holds').run();
    router.db.prepare('DELETE FROM ledger').run();
    router.db.prepare('DELETE FROM requests').run();
    const second = await chat();
    await second.text();
    expect(second.status).toBe(200);

    const costAfter = (router.db
      .prepare('SELECT cost_usd FROM requests ORDER BY rowid')
      .all() as Array<{ cost_usd: number }>).map((r) => r.cost_usd);
    // 成本列一个字节都不变 —— 成本是上游实收的事实,倍率只改「收用户多少」。
    expect(costAfter.length).toBe(costBefore.length);
    costAfter.forEach((v, i) => expect(v).toBeCloseTo(costBefore[i]!, 12));

    // 应收 = 成本 × 倍率。
    const ledgerRows = router.db
      .prepare('SELECT amount_usd, request_id FROM ledger ORDER BY id')
      .all() as Array<{ amount_usd: number; request_id: string }>;
    const reqRows = router.db
      .prepare('SELECT id, cost_usd FROM requests')
      .all() as Array<{ id: string; cost_usd: number }>;
    expect(ledgerRows.length).toBe(reqRows.length);
    for (const row of ledgerRows) {
      const req = reqRows.find((r) => r.id === row.request_id)!;
      expect(row.amount_usd).toBeCloseTo(req.cost_usd * 2, 10);
    }

    // 用户侧流水:实扣也按应收口径(成本 × 倍率)。
    const credit = listCreditLedger(router.db, { accountId });
    const charged = credit.filter((r) => r.type === 'settle').reduce((s, r) => s + r.chargedUsd, 0);
    const costTotal = reqRows.reduce((s, r) => s + r.cost_usd, 0);
    expect(charged).toBeCloseTo(costTotal * 2, 10);
  });

  it('上游挂了:冻结的额度整笔退回,用户的钱一分不少', async () => {
    upstreamMode = 'fail';
    const before = balanceOf(router.db, accountId);
    const execBefore = executionHits;
    const res = await chat();
    await res.text();
    expect(res.status).toBe(502);
    expect(executionHits).toBe(execBefore + 1);

    const after = balanceOf(router.db, accountId);
    // 冻结的额度整笔退回来了。
    expect(after.heldUsd).toBe(0);
    // 执行那一跳没花钱 → 已用只多了**决策那一跳**的钱(本地模式实扣,那是另一跳)。
    const decisionCost = (router.db
      .prepare("SELECT cost_usd FROM requests WHERE kind = 'decision'")
      .all() as Array<{ cost_usd: number }>).reduce((s, r) => s + r.cost_usd, 0);
    expect(after.usedUsd).toBeCloseTo(before.usedUsd + decisionCost, 10);

    const rows = listCreditLedger(router.db, { accountId });
    const release = rows.find((r) => r.type === 'release');
    expect(release).toBeTruthy();
    expect(release!.amountUsd).toBeGreaterThan(0);
  });

  it('并发超过平台下发的上限:429 + Retry-After,冻结的额度退回来', async () => {
    // 平台下发:minimax 的并发上限 1。
    router.db
      .prepare(
        'INSERT INTO platform_provider(provider, max_concurrency, updated_at) VALUES(?,?,?)' +
          ' ON CONFLICT(provider) DO UPDATE SET max_concurrency = excluded.max_concurrency'
      )
      .run('minimax', 1, Date.now());
    refreshPolicies(router.db);
    upstreamMode = 'slow';

    const first = chat();
    // 等第一个请求**真的占住名额、并且上游在等**再发第二个:
    // 两个请求抢同一个名额,谁先谁后不保证 —— 靠 sleep 猜时间就是 flaky 的来源。
    let slotTaken = false;
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 20));
      if (releaseSlow !== null && activeProviderSlots('minimax') > 0) {
        slotTaken = true;
        break;
      }
    }
    expect(slotTaken).toBe(true);
    const second = await chat();
    const body = await second.json() as { ok: boolean; error: string; limit?: number };
    expect(second.status).toBe(429);
    expect(body.ok).toBe(false);
    expect(body.limit).toBe(1);
    expect(second.headers.get('retry-after')).toBe('60');
    // 没发上游 → 刚才占住的那一笔退回来了(不许把用户的钱冻在限流里)。
    const releaseRows = listCreditLedger(router.db, { accountId }).filter((r) => r.type === 'release');
    expect(releaseRows.length).toBe(1);
    expect(releaseRows[0]!.amountUsd).toBeGreaterThan(0);
    // 第一个请求还在跑,它的冻结本来就还在(不是漏解冻)。
    expect(balanceOf(router.db, accountId).heldUsd).toBeGreaterThan(0);

    // 放行第一个请求:它该正常跑完。
    releaseSlow?.();
    releaseSlow = null;
    const firstRes = await first;
    await firstRes.text();
    expect(firstRes.status).toBe(200);
    // 这一轮结束,名额还回去了,冻结也结清了。
    expect(activeProviderSlots('minimax')).toBe(0);
    expect(balanceOf(router.db, accountId).heldUsd).toBe(0);
  });

  it('余额不够:402,而且执行那一跳一次都不发', async () => {
    const tiny = createAccount(router.db, { label: 'tiny-credits', quotaUsd: 0.0000001 }).token;
    const execBefore = executionHits;
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tiny, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    const body = await res.json() as { ok: boolean; error: string; required_usd?: number };
    expect(res.status).toBe(402);
    expect(body.ok).toBe(false);
    expect(body.required_usd).toBeGreaterThan(0);
    // 执行那一跳压根没发。
    expect(executionHits).toBe(execBefore);
    // 一分钱都没占住。
    const tinyAccount = router.db
      .prepare('SELECT id FROM accounts WHERE label = ?')
      .get('tiny-credits') as { id: string };
    expect(balanceOf(router.db, tinyAccount.id).heldUsd).toBe(0);
  });
});
