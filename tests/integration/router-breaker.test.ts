import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { ROUTER_MODELS } from '../../apps/router/src/models.js';
import { breakers, resetBreakers } from '../../apps/router/src/breaker.js';
import { resetDecisionCache } from '../../apps/router/src/decision.js';
import {
  BREAKER_SCOPE_DECISION,
  BREAKER_SCOPE_EXECUTION
} from '../../apps/router/src/constants.js';

/** 一台假上游。 */
interface FakeUpstream {
  url: string;
  close: () => void;
  hits: () => number;
}

/** 假上游回给决策跳的那份结论。 */
interface DecisionReply {
  difficulty: string;
  preferred_model: string;
  reason: string;
  confidence: number;
}

/**
 * 起一台假上游。
 *
 * behavior:
 *   'ok'   —— 决策跳回一份合法 JSON,执行跳回 SSE(与生产同形)。
 *   'fail' —— 两个跳都回 500(模拟端点挂了)。
 *
 * 两家分开起、端口不同 —— 测试要能证明「坏的那家被踢掉之后,
 * 流量真的换到了另一家」。两家混在一台上就证不成了。
 */
async function startFakeUpstream(
  behavior: 'ok' | 'fail',
  decision: DecisionReply
): Promise<FakeUpstream> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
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
      if (behavior === 'fail') {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '故意让这家挂掉' }));
        return;
      }
      if (parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(decision) } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 }
          })
        );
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
    close: () => server.close(),
    hits: () => hits
  };
}

/**
 * 熔断集成:一家连着挂了 → 它退出候选池 → 流量换到另一家。
 *
 * 这个用例要证明的是**换流量**这件事,不是「熔断器会打开」
 * (那件事由单测钉着)。所以断言落在:
 *   ① 坏的那家连续失败后退出候选池;
 *   ② 之后的请求**真的打到了另一家**;
 *   ③ 好的那家一次也没被牵连。
 *
 * 两家的分工:决策模型按单价挑 → 通义那家(更便宜),它那台是好的;
 * AI 点名要 minimax 的模型去执行 → 执行那一跳打到坏的那台。
 * 于是「决策跳通、执行跳断」这条路径被真实地走了一遍。
 */
describe('上游熔断:坏掉的厂商退出候选池,流量换到另一家', () => {
  let dir = '';
  let router: RouterServer;
  let bad: FakeUpstream;
  let good: FakeUpstream;
  let token = '';
  let base = '';
  let seq = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-breaker-'));
    // 坏的那家:所有请求都回 500。
    bad = await startFakeUpstream('fail', {
      difficulty: 'easy',
      preferred_model: 'minimax-m31-flash',
      reason: 'x',
      confidence: 1
    });
    // 好的一家:决策跳回「用 minimax 去执行」——执行那一跳因此打到坏的那台。
    good = await startFakeUpstream('ok', {
      difficulty: 'easy',
      preferred_model: 'minimax-m31-flash',
      reason: '让执行跳打到坏的那家',
      confidence: 0.9
    });

    // 两家的端点各走各的 —— 全局那个只归主厂商(minimax)。
    process.env.YUEYA_UPSTREAM_BASE_URL_MINIMAX = bad.url;
    process.env.YUEYA_UPSTREAM_BASE_URL_QWEN = good.url;
    process.env.YUEYA_UPSTREAM_KEY_MINIMAX = 'k-minimax';
    process.env.YUEYA_UPSTREAM_KEY_QWEN = 'k-qwen';
    // 全局那把 key 别开:它会把 minimax 之外的厂商也带进候选池。
    delete process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_UPSTREAM_BASE_URL;

    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '熔断', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    bad?.close();
    good?.close();
    for (const k of [
      'YUEYA_UPSTREAM_BASE_URL_MINIMAX',
      'YUEYA_UPSTREAM_BASE_URL_QWEN',
      'YUEYA_UPSTREAM_KEY_MINIMAX',
      'YUEYA_UPSTREAM_KEY_QWEN'
    ]) {
      delete process.env[k];
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  });

  beforeEach(() => {
    // 熔断与决策缓存都是模块级状态:上一个用例把它拉黑了,
    // 下一个用例的候选池就少一家,断言全乱。
    resetBreakers();
    resetDecisionCache();
  });

  /**
   * 发一次聊天请求。
   *
   * 任务正文每次都换一句:决策缓存是精确键(角色+任务+特征+候选池),
   * 任务一样就会命中缓存 —— 命中时决策跳压根不发,
   * 「决策跳走好的那台」这件事就测不到了。
   */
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

  it('一家连着挂两次之后退出候选池,后面的请求打到另一家', async () => {
    // 第一次:决策跳走好的那台,执行跳打到坏的那台 → 500
    const r1 = await chat();
    expect(r1.status).toBe(502);
    await r1.text();
    expect(bad.hits()).toBeGreaterThan(0);

    // 第二次:又一次网络层失败 → 到阈值 → 这家在执行跳上熔断
    const r2 = await chat();
    expect(r2.status).toBe(502);
    await r2.text();
    expect(breakers.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');

    // 第三次:坏的那家已退出候选池 → 流量换到好的那家
    const badBefore = bad.hits();
    const goodBefore = good.hits();
    const r3 = await chat();
    expect(r3.status).toBe(200);
    const text = await r3.text();
    expect(text).toContain('通');
    // 坏的那家一个请求都没再收到
    expect(bad.hits()).toBe(badBefore);
    // 好的一家真的接到了这一轮
    expect(good.hits()).toBeGreaterThan(goodBefore);
  });

  /**
   * 决策跳**成功**不会把执行跳的连续失败洗掉。
   *
   * 这条必须走真实链路:直接操作熔断器只能证明熔断器本身,
   * 证不了「生产链路里决策跳的成功会洗掉执行跳的计数」这件事。
   */
  it('决策跳一直成功,执行跳连着失败 → 执行跳照样熔断', async () => {
    // 第一轮:决策跳走好的那家(成功),执行跳打到坏的那家(500)
    const r1 = await chat();
    expect(r1.status).toBe(502);
    await r1.text();
    // 决策跳是通的 —— 决策模型走的是好家
    expect(breakers.state(BREAKER_SCOPE_DECISION, 'minimax')).toBe('closed');
    expect(breakers.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');

    // 第二轮:决策跳又成功了(如果成功会洗计数,这里就该是 0 次失败)
    const r2 = await chat();
    expect(r2.status).toBe(502);
    await r2.text();
    // 执行跳连着两次失败 → 熔断。决策跳的成功**没有**把它洗掉。
    expect(breakers.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
    expect(breakers.state(BREAKER_SCOPE_DECISION, 'minimax')).toBe('closed');
  });
});

/**
 * 「配了密钥但型号全被停用」→ 503 要说**这件事**,不能���「没配密钥」。
 *
 * 说成「没配密钥」会让用户去改一个根本没坏的设置 —— 他确实配了密钥,
 * 只是那家的型号已经退役了(见 docs/router/pricing/anthropic-2026-11-23.md)。
 */
describe('上游熔断:配了密钥但型号全停用时,文案不能说「没配密钥」', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: FakeUpstream;
  let token = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-retired-'));
    upstream = await startFakeUpstream('ok', {
      difficulty: 'easy',
      preferred_model: 'minimax-m31-flash',
      reason: 'x',
      confidence: 1
    });
    process.env.YUEYA_UPSTREAM_BASE_URL_MINIMAX = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY_MINIMAX = 'k-minimax';
    // 把这一家的型号**全部**停用:密钥配着,但池里没有可用型号。
    const saved = ROUTER_MODELS.filter((m) => m.provider === 'minimax').map((m) => m.enabled);
    for (const m of ROUTER_MODELS) {
      if (m.provider === 'minimax') m.enabled = false;
    }
    delete process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_UPSTREAM_BASE_URL;

    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '停用', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    for (const m of ROUTER_MODELS) {
      if (m.provider === 'minimax') m.enabled = true;
    }
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL_MINIMAX;
    delete process.env.YUEYA_UPSTREAM_KEY_MINIMAX;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  });

  beforeEach(() => {
    resetBreakers();
    resetDecisionCache();
  });

  it('503 说「没有可用的模型」,不说「没配密钥」', async () => {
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
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    // 密钥是配着的 —— 说「没配密钥」是假话
    expect(body.error).not.toContain('密钥');
    expect(body.error).toContain('没有可用的模型');
  });
});

/**
 * 只有一家厂商、而它挂了 → 全都在冷却 → 503 如实说是「冷却中」。
 *
 * 这条要证的是**文案**:说成「没配密钥」会让用户去改一个根本没坏的设置。
 */
describe('上游熔断:所有上游都在冷却时,如实说是冷却', () => {
  let dir = '';
  let router: RouterServer;
  let bad: FakeUpstream;
  let token = '';
  let base = '';
  let seq = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-breaker-all-'));
    bad = await startFakeUpstream('fail', {
      difficulty: 'easy',
      preferred_model: 'minimax-m31-flash',
      reason: 'x',
      confidence: 1
    });
    process.env.YUEYA_UPSTREAM_BASE_URL_MINIMAX = bad.url;
    process.env.YUEYA_UPSTREAM_KEY_MINIMAX = 'k-minimax';
    delete process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '全冷却', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    bad?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL_MINIMAX;
    delete process.env.YUEYA_UPSTREAM_KEY_MINIMAX;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  });

  beforeEach(() => {
    resetBreakers();
    resetDecisionCache();
  });

  it('唯一一家连着挂之后 → 503 说「都在熔断冷却中」,不是「没配密钥」', async () => {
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

    // 两轮:决策跳与执行跳各自失败两次,两跳都到阈值
    const r1 = await chat();
    expect(r1.status).toBe(502);
    await r1.text();
    const r2 = await chat();
    expect(r2.status).toBe(502);
    await r2.text();

    // 第三轮:一个能用的都没有了
    const r3 = await chat();
    expect(r3.status).toBe(503);
    const body = (await r3.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('熔断冷却');
    // 不能说成「没配密钥」—— 密钥配着的,是那家挂了
    expect(body.error).not.toContain('密钥');
  });
});