import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { costOf } from '@hermes/router-core';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { ROUTER_MODELS } from '../../apps/router/src/models.js';

/** 假上游当前的状态码。测「上游报错也要留痕」时临时拨成 500。 */
let upstreamStatus = 200;

/**
 * 决策那一跳报的 token 数:与执行那一跳刻意不同 ——
 * 两行的钱要能分开看,两行都用同一组数的话,错账就看不出差别。
 */
const DECISION_INPUT_TOKENS = 8;
const DECISION_OUTPUT_TOKENS = 4;

/**
 * 假上游同时扮演**决策模型**与**执行模型**:靠请求体里的 stream 字段分派。
 * 决策那一跳是非流式的(stream:false),只回一段严格 JSON;
 * 执行那一跳是流式的(stream:true),回原来的 SSE。
 */
function startFakeUpstream(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      if (upstreamStatus !== 200) {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '上游炸了' }));
        return;
      }
      let parsed: { stream?: boolean } = {};
      try { parsed = JSON.parse(body) as { stream?: boolean }; } catch { /* 不是 JSON 就当没给字段 */ }
      if (parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            difficulty: 'easy',
            preferred_model: 'minimax-m31-flash',
            reason: '任务简单',
            confidence: 0.9
          }) } }],
          usage: {
            prompt_tokens: DECISION_INPUT_TOKENS,
            completion_tokens: DECISION_OUTPUT_TOKENS
          }
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }]
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7 }
      }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ url: 'http://127.0.0.1:' + port + '/v1', close: () => server.close() });
    });
  });
}

/**
 * 找一个确定没人监听的端口:先 listen 拿到端口号,再 close。
 * 用来测「连不上上游」那条分支 —— fetch 直接抛 ECONNREFUSED。
 */
async function findClosedPort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const addr = probe.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('调度服务记账与用量查询', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: { url: string; close: () => void };
  let token = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-usage-'));
    upstream = await startFakeUpstream();
    process.env.YUEYA_UPSTREAM_BASE_URL = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '测试', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    delete process.env.YUEYA_UPSTREAM_KEY;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('一次调用后账本里留下决策行与执行行两行', async () => {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    await res.text();

    const rows = router.db
      .prepare('SELECT kind, role, provider, model, input_tokens, output_tokens, status' +
        ' FROM requests ORDER BY rowid')
      .all() as Array<{
        kind: string; role: string; provider: string; model: string;
        input_tokens: number; output_tokens: number; status: string;
      }>;
    // 一次调用留下两行:决策那一跳 + 执行那一跳。
    expect(rows).toHaveLength(2);
    expect(rows[0]!.kind).toBe('decision');
    expect(rows[1]!.kind).toBe('usage');
    // 断言落在执行行上 —— rows[0] 现在是决策行
    expect(rows[1]!.role).toBe('commander');
    expect(rows[1]!.provider).toBe('minimax');
    expect(rows[1]!.model).toBe('MiniMax-M3.1-Flash');
    expect(rows[1]!.input_tokens).toBe(11);
    expect(rows[1]!.output_tokens).toBe(7);
    expect(rows[1]!.status).toBe('ok');
    // 决策行有自己的 token 与模型 —— 决策费不并进执行费
    expect(rows[0]!.model).toBe('MiniMax-M3.1-Flash');
    expect(rows[0]!.input_tokens).toBe(DECISION_INPUT_TOKENS);
    expect(rows[0]!.output_tokens).toBe(DECISION_OUTPUT_TOKENS);
    expect(rows[0]!.status).toBe('ok');
  });

  it('用量端点能查到这次调用', async () => {
    const res = await fetch(base + '/v1/usage', {
      headers: { authorization: 'Bearer ' + token }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: { requests: Array<{ kind: string; model: string; modelId: string; role: string; priced: boolean }> };
    };
    expect(body.ok).toBe(true);
    expect(body.data.requests.length).toBeGreaterThanOrEqual(2);
    // 断言落在执行行上 —— 决策行也在列表里,不能默认它就是第一条
    const execRow = body.data.requests.find((r) => r.kind === 'usage');
    expect(execRow).toBeDefined();
    expect(execRow!.model).toBe('MiniMax-M3.1-Flash');
    // 模型 id:账本里存的是上游模型名,而决策记录里的 preferredModel 是模型 id ——
    // 界面要拿这个 id 去比「AI 原本想用谁 vs 实际用了谁」,不能拿模型名去比 id。
    expect(execRow!.modelId).toBe('minimax-m31-flash');
    // 单价已核对官网价目 → 已定价。消费方靠这个标志区分「有金额」与「未定价」,
    // 不能把没核对过的 0 渲染成「$0.0000」让人以为免费。
    expect(execRow!.priced).toBe(true);
  });

  it('额度查询能查到这次用量', async () => {
    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + token }
    });
    const body = await res.json() as { data: { used_usd: number } };
    // 「已用」是两行之和:执行那一跳(11 输入 + 7 输出)与决策那一跳(8 输入 + 4 输出)。
    // 期望值**从模型表算**,不写死数字:单价改一次,写死的那个数就成了谎话。
    //
    // 决策那一跳也是真实的上游调用,它的钱也进余额 —— 漏了就是少算钱。
    const flash = ROUTER_MODELS.find((m) => m.id === 'minimax-m31-flash');
    expect(flash).toBeTruthy();
    const expectedTotal =
      costOf(flash!, { inputTokens: 11, outputTokens: 7 }) +
      costOf(flash!, { inputTokens: 8, outputTokens: 4 });
    expect(body.data.used_usd).toBeCloseTo(expectedTotal, 9);
    const rows = router.db.prepare('SELECT count(*) AS n FROM ledger').get() as { n: number };
    // 失败的上游调用也会写一条零金额流水,所以条数可能不止一条 ——
    // 但至少要有一条,否则就是「根本没记账」。
    expect(rows.n).toBeGreaterThanOrEqual(1);
  });

  it('余额带 priced 标志:账本里全是已定价的模型 → 已定价', async () => {
    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + token }
    });
    const body = await res.json() as { data: { priced: boolean } };
    // 口径与 /v1/usage 逐行那个 priced 一致:这个账号的账本里只有
    // MiniMax-M3.1-Flash(单价已核对官网)→ 余额是按官网价算出来的。
    expect(body.data.priced).toBe(true);
  });

  it('账本里出现没核对过单价的模型 → 余额标未定价(不是 0 元)', async () => {
    // 另起一个账号:别把别的用例的账搅乱。
    const acc = createAccount(router.db, { label: '未定价场景', quotaUsd: 5 });
    router.db.prepare(
      'INSERT INTO requests(id,account_id,task_id,role,tier,provider,model,input_tokens,' +
        'output_tokens,cost_usd,latency_ms,usage_estimated,status,error,created_at)' +
        ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      'yr_test_unpriced', acc.account.id, '', 'commander', 'flagship', 'minimax',
      'MiniMax-没核对过单价的模型', 100, 50, 0, 10, 0, 'ok', '', Date.now()
    );

    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + acc.token }
    });
    const body = await res.json() as { data: { priced: boolean; used_usd: number } };
    // 这条调用没按价算(cost 记 0),余额里的「已用」就少算了 ——
    // 那时必须标未定价,不能显示「已用 0 USD」。
    expect(body.data.used_usd).toBe(0);
    expect(body.data.priced).toBe(false);
  });

  it('上游报错时也留痕,status 记为 error', async () => {
    // 先复位:上一条用例留下的脏状态不能带进来
    upstreamStatus = 200;
    try {
      upstreamStatus = 500;
      const res = await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'yueya/auto',
          messages: [{ role: 'user', content: '你好' }],
          stream: true
        })
      });
      expect(res.status).toBe(502);
      await res.text();

      // 按错误类型取自己那一条 —— 不依赖别的用例先跑还是后跑
      const rows = router.db
        .prepare("SELECT status, error, input_tokens, output_tokens, cost_usd, usage_estimated" +
          " FROM requests WHERE status = 'error' AND error LIKE '上游返回 HTTP%'")
        .all() as Array<{
          status: string; error: string;
          input_tokens: number; output_tokens: number;
          cost_usd: number; usage_estimated: number;
        }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error).not.toBe('');
      // 0 不是「估算的 0」,是「没产生」—— 不确定性由 status/error 承担
      expect(rows[0]!.input_tokens).toBe(0);
      expect(rows[0]!.output_tokens).toBe(0);
      expect(rows[0]!.cost_usd).toBe(0);
      expect(rows[0]!.usage_estimated).toBe(0);

      // 用量端点也要能查到这条失败记录 —— status 字段不能是个摆设
      const usageRes = await fetch(base + '/v1/usage', {
        headers: { authorization: 'Bearer ' + token }
      });
      const usageBody = await usageRes.json() as {
        data: { requests: Array<{ status: string; error: string }> };
      };
      const errorRow = usageBody.data.requests.find(
        (r) => r.status === 'error' && r.error.startsWith('上游返回 HTTP')
      );
      expect(errorRow).toBeDefined();
      expect(errorRow!.error).not.toBe('');
    } finally {
      // 复位不能依赖前面的断言过没过
      upstreamStatus = 200;
    }
  });

  it('上游连不上时也留痕', async () => {
    const closedPort = await findClosedPort();
    const saved = process.env.YUEYA_UPSTREAM_BASE_URL;
    process.env.YUEYA_UPSTREAM_BASE_URL = 'http://127.0.0.1:' + closedPort + '/v1';
    try {
      const res = await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'yueya/auto',
          messages: [{ role: 'user', content: '你好' }],
          stream: true
        })
      });
      expect(res.status).toBe(502);
      await res.text();

      // 「连不上」是 502 的另一个出口,它也必须落一行 status='error' 的账
      const rows = router.db
        .prepare("SELECT status, error FROM requests" +
          " WHERE status = 'error' AND error LIKE '连不上上游%'")
        .all() as Array<{ status: string; error: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.error).not.toBe('');
    } finally {
      // 这条用例改了全局环境变量,跑完必须还原,否则污染后面的用例
      if (saved === undefined) delete process.env.YUEYA_UPSTREAM_BASE_URL;
      else process.env.YUEYA_UPSTREAM_BASE_URL = saved;
    }
  });
});
