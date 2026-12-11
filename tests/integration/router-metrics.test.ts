import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { resetDecisionCache } from '../../apps/router/src/decision.js';

/**
 * 决策那一跳故意慢 120ms。
 *
 * 不这样的话,决策跳与执行跳在假上游上都只要几毫秒,
 * 「决策比执行快」这条断言就变成**比运气** —— 机器快一点慢一点就随机红。
 * 慢下来之后,两跳的耗时是两个量级,断言才有鉴别力。
 */
const DECISION_DELAY_MS = 120;

/** 假上游:决策跳回一份合法 JSON,执行跳回 SSE。 */
async function startFakeUpstream(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += String(c);
    });
    req.on('end', () => {
      let parsed: { stream?: boolean } = {};
      try {
        parsed = JSON.parse(body) as { stream?: boolean };
      } catch {
        // 不是 JSON 就按执行跳处理
      }
      if (parsed.stream === false) {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      difficulty: 'normal',
                      preferred_model: 'minimax-m3',
                      reason: '要改一整套协议',
                      confidence: 0.9
                    })
                  }
                }
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 }
            })
          );
        }, DECISION_DELAY_MS);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta: { content: '通' }, finish_reason: null }]
          }) +
          '\n\n'
      );
      res.write(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 11, completion_tokens: 7 }
          }) +
          '\n\n'
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: 'http://127.0.0.1:' + port + '/v1',
    close: () => server.close()
  };
}

/**
 * 指标端点:端到端跑一遍真实的账本。
 *
 * 这个用例要证的是「端点算出来的数**与账本里的行对得上**」——
 * 单测只证了聚合函数本身对不对,证不了端点有没有取错表、取错窗口。
 */
describe('GET /v1/metrics', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: { url: string; close: () => void };
  let token = '';
  let base = '';
  let seq = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-metrics-'));
    upstream = await startFakeUpstream();
    process.env.YUEYA_UPSTREAM_BASE_URL = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '指标', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    delete process.env.YUEYA_UPSTREAM_KEY;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  });

  beforeEach(() => {
    resetDecisionCache();
  });

  const chat = async (): Promise<Response> =>
    fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好 ' + seq++ }],
        stream: true
      })
    });

  const metrics = async (): Promise<Record<string, unknown>> => {
    const res = await fetch(base + '/v1/metrics', {
      headers: { authorization: 'Bearer ' + token }
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(body.ok).toBe(true);
    return body.data;
  };

  it('没带令牌就 401', async () => {
    const res = await fetch(base + '/v1/metrics');
    expect(res.status).toBe(401);
  });

  it('一次请求之后:决策与执行各一行,降级率 0', async () => {
    const r = await chat();
    expect(r.status).toBe(200);
    await r.text();

    const m = await metrics();
    const totals = m['totals'] as Record<string, number>;
    const decision = m['decision'] as Record<string, unknown>;
    const execution = m['execution'] as Record<string, unknown>;

    // 账本里两行(决策 + 执行)
    expect(totals['requests']).toBe(2);
    expect(totals['decisions']).toBe(1);
    expect(totals['executions']).toBe(1);
    // 这次是 AI 判的 → 没有降级
    expect(decision['aiCount']).toBe(1);
    expect(decision['fallbackCount']).toBe(0);
    expect(decision['degradeRate']).toBe(0);
    // 执行档位是旗舰(AI 点名的)
    expect((execution['byTier'] as Record<string, number>)['flagship']).toBe(1);
  });

  it('两跳的金额分开列,决策开销也真实记着', async () => {
    const m = await metrics();
    const cost = m['cost'] as Record<string, Record<string, number>>;
    // 决策跳与执行跳的钱分开
    expect(cost['realUsdByKind']!['decision']).toBeGreaterThan(0);
    expect(cost['realUsdByKind']!['usage']).toBeGreaterThan(0);
    // 本地模式:决策开销照实计入用户账(见规格 §14.1.3)
    expect(cost['billedUsdByKind']!['decision']).toBeGreaterThan(0);
    expect(cost['billedUsdByKind']!['decision']).toBeCloseTo(
      cost['realUsdByKind']!['decision']!,
      10
    );
  });

  it('决策延迟与执行延迟分开统计(两个量级)', async () => {
    const m = await metrics();
    const decision = m['decision'] as Record<string, unknown>;
    const execution = m['execution'] as Record<string, unknown>;
    const dLat = decision['latencyMs'] as Record<string, number>;
    const eLat = execution['latencyMs'] as Record<string, number>;
    expect(dLat['count']).toBe(1);
    expect(eLat['count']).toBe(1);
    // 决策跳的耗时是**实测的**(假上游在那一跳上慢了 120ms),
    // 不是写死的 0 —— 「typeof number && >= 0」那种弱断言会放过一个恒返回 0 的实现。
    expect(dLat['p50']).toBeGreaterThanOrEqual(DECISION_DELAY_MS);
    // 执行跳要把整个回答吐完,两跳是同一个量级 —— 证明它们**分别**统计了,
    // 不是同一个数组算了两次。
    expect(dLat['p50']).not.toBe(eLat['p50']!);
  });

  it('带 upstream_breakers:它是进程级状态,不是这个账号的账', async () => {
    const m = await metrics();
    expect(Array.isArray(m['upstream_breakers'])).toBe(true);
  });

  it('hours 窗口能筛掉窗口外的行', async () => {
    // 造一条**窗口外**的行(两天前):窗口过滤坏了的话它会被算进来。
    const account = router.db
      .prepare("SELECT id FROM accounts WHERE label = '指标' LIMIT 1")
      .get() as { id: string } | undefined;
    expect(account).toBeTruthy();
    const old = Date.now() - 2 * 24 * 3600_000;
    router.db
      .prepare(
        'INSERT INTO requests(id,account_id,task_id,role,tier,provider,model,' +
          'input_tokens,output_tokens,cost_usd,latency_ms,usage_estimated,status,error,kind,' +
          'parent_request_id,decision,cache_read_tokens,priority_tier,created_at)' +
          ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        'old-row', account!.id, '', 'commander', 'fast', 'minimax', 'MiniMax-M3.1-Flash',
        10, 5, 0.001, 100, 0, 'ok', '', 'usage', '', '', 0, '', old
      );
    router.db
      .prepare(
        'INSERT INTO ledger(account_id,request_id,kind,amount_usd,note,created_at)' +
          ' VALUES(?,?,?,?,?,?)'
      )
      .run(account!.id, 'old-row', 'usage', 0.001, 'MiniMax-M3.1-Flash', old);

    const before = await metrics();
    const beforeTotals = before['totals'] as Record<string, number>;
    // 窗口外的行确实在账本里(不限窗口时看得到)
    expect(beforeTotals['requests']).toBeGreaterThan(0);

    const res = await fetch(base + '/v1/metrics?hours=1', {
      headers: { authorization: 'Bearer ' + token }
    });
    const body = (await res.json()) as { ok: boolean; data: Record<string, unknown> };
    const window = body.data['window'] as Record<string, number>;
    expect(window['hours']).toBe(1);
    const totals = body.data['totals'] as Record<string, number>;
    // 窗口内正好少一条 —— 两天前那条被滤掉了。
    // (用「差一条」而不是「小于某个金额」:前者精确,后者靠阈值凑)
    expect(totals['requests']).toBe((beforeTotals['requests'] ?? 0) - 1);
    // 流水表也是同一个窗口 —— 两张表必须同步筛,否则金额口径就错位了
    const beforeCost = before['cost'] as Record<string, Record<string, number>>;
    const cost = body.data['cost'] as Record<string, Record<string, number>>;
    expect(cost['realUsdByKind']!['usage']).toBeCloseTo(
      beforeCost['realUsdByKind']!['usage']! - 0.001,
      10
    );
    expect(cost['billedUsdByKind']!['usage']).toBeCloseTo(
      beforeCost['billedUsdByKind']!['usage']! - 0.001,
      10
    );
  });
});