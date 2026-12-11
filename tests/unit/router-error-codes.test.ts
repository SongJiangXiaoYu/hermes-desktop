/**
 * 稳定错误码 —— **一份码表,三处都用它**。
 *
 * 路由器按它返、客户端按它读、界面按它显示:
 * 任何一处另抄一份,就会出现「服务端改了码、界面还按老码显示」——
 * 那不是显示难看,是**用户看到的是另一类错**(拿猜的数据冒充结论)。
 *
 * 这一条把三处**接在一起**验:
 *   ① 码表本身(清单、状态码、中文说法);
 *   ② 路由器真的按它返(三种 400、401/403、402、503、502、404);
 *   ③ 客户端按它读、界面按它显示(拿不到码就如实说「服务端没有给错误码」)。
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import {
  ACCOUNT_STATUS_SUSPENDED,
  BREAKER_SCOPE_EXECUTION,
  UPSTREAM_BASE_URL_ENV,
  UPSTREAM_KEY_ENV
} from '../../apps/router/src/constants.js';
import { breakers, resetBreakers } from '../../apps/router/src/breaker.js';
import {
  ERROR_CODES,
  ERROR_STATUS,
  ERROR_TEXTS,
  NO_ERROR_CODE_TEXT,
  RECHARGE_NO_URL_TEXT,
  errorText,
  isErrorCode,
  rechargeHint
} from '@hermes/router-core';
import { createYueyaAdapter } from '@hermes/core/providers/yueya';
import { streamErrorView } from '@hermes/ui/components/streamModel';
import {
  routerOrchestrationLabel,
  type OrchestrationReceipt
} from '@hermes/ui/components/orchestrationModel';

describe('错误码:唯一真源本身', () => {
  it('九个码,一个不多一个不少', () => {
    expect([...ERROR_CODES]).toEqual([
      'unauthorized',
      'bad_request',
      'quota_exceeded',
      'rate_limited',
      'model_not_found',
      'model_not_ready',
      'provider_cooling',
      'upstream_error',
      'internal_error'
    ]);
  });

  it('每个码都有状态码与中文说法(缺一个就是用户眼前的「未知错误」)', () => {
    for (const code of ERROR_CODES) {
      expect(typeof ERROR_STATUS[code]).toBe('number');
      expect(ERROR_TEXTS[code].length).toBeGreaterThan(0);
    }
  });

  it('状态码与既有那套钉住失败口径完全对齐', () => {
    // 模型不存在是 400(不是 404);没密钥与在冷却都是 503。
    expect(ERROR_STATUS.model_not_found).toBe(400);
    expect(ERROR_STATUS.model_not_ready).toBe(503);
    expect(ERROR_STATUS.provider_cooling).toBe(503);
    expect(ERROR_STATUS.quota_exceeded).toBe(402);
    expect(ERROR_STATUS.upstream_error).toBe(502);
    expect(ERROR_STATUS.internal_error).toBe(500);
  });

  it('不认识的码 → 不猜,退回「服务端没有给错误码」', () => {
    expect(isErrorCode('nope')).toBe(false);
    expect(errorText('nope')).toBe(NO_ERROR_CODE_TEXT);
    expect(errorText(undefined)).toBe(NO_ERROR_CODE_TEXT);
    // 清单上的码给的是它自己那一句
    expect(errorText('quota_exceeded')).toBe(ERROR_TEXTS.quota_exceeded);
  });

  it('充值引导:有链接给链接,没链接给一句话', () => {
    expect(rechargeHint('https://pay.example.com/topup')).toContain('https://pay.example.com/topup');
    expect(rechargeHint('  ')).toBe(RECHARGE_NO_URL_TEXT);
  });
});

describe('路由器:每个错误都带上稳定的错误码', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: http.Server;
  let token = '';
  let brokeToken = '';
  let suspendedToken = '';
  let base = '';
  /** 假上游这一轮是正常回还是直接报错 */
  let upstreamMode: 'ok' | 'error' = 'ok';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-error-codes-'));
    upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += String(c); });
      req.on('end', () => {
        if (upstreamMode === 'error') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: '上游炸了' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
      });
    });
    await new Promise<void>((resolve) => { upstream.listen(0, '127.0.0.1', () => resolve()); });
    const upPort = (upstream.address() as { port: number }).port;

    // 全局那把 key 只给主厂商 —— deepseek 故意不给,好让「没配密钥」那条能触发。
    process.env[UPSTREAM_BASE_URL_ENV] = 'http://127.0.0.1:' + upPort + '/v1';
    process.env[UPSTREAM_KEY_ENV] = 'fake-key';

    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '错误码', quotaUsd: 5 }).token;
    brokeToken = createAccount(router.db, { label: '没额度', quotaUsd: 0 }).token;
    const suspended = createAccount(router.db, { label: '停用', quotaUsd: 5 });
    suspendedToken = suspended.token;
    router.db.prepare('UPDATE accounts SET status = ? WHERE id = ?')
      .run(ACCOUNT_STATUS_SUSPENDED, suspended.account.id);
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env[UPSTREAM_BASE_URL_ENV];
    delete process.env[UPSTREAM_KEY_ENV];
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  beforeEach(() => {
    resetBreakers();
    upstreamMode = 'ok';
  });

  /** 发一次聊天请求,拿状态码与正文。 */
  async function post(
    body: unknown,
    auth = token,
    raw?: string
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
      body: raw ?? JSON.stringify(body)
    });
    const json = await res.json() as Record<string, unknown>;
    return { status: res.status, json };
  }

  it('令牌不对 → 401 + unauthorized', async () => {
    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer nope' }
    });
    const json = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(401);
    expect(json['code']).toBe('unauthorized');
  });

  it('账号停用 → 403 + unauthorized(同一类错,两个状态码)', async () => {
    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + suspendedToken }
    });
    const json = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(403);
    expect(json['code']).toBe('unauthorized');
  });

  it('三种 400 **一个形状**:顶层 code 都是 bad_request,都带 errors[]', async () => {
    // ① 参数校验不过(chat.ts 那一套)
    const a = await post({
      model: 'yueya/auto',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: -1
    });
    // ② 请求体不是合法 JSON(server.ts 那一套)
    const b = await post(null, token, '{ 这不是 JSON');
    // ③ 请求体不是 JSON 对象(server.ts 那一套)
    const c = await post(null, token, '[1,2,3]');

    for (const r of [a, b, c]) {
      expect(r.status).toBe(400);
      expect(r.json['ok']).toBe(false);
      expect(r.json['code']).toBe('bad_request');
      // 顶层那句中文就是界面显示的那句(唯一真源)
      expect(r.json['error']).toBe(errorText('bad_request'));
      // 能带 errors[] 的都带了
      const errors = r.json['errors'] as Array<{ field: string; code: string; message: string }>;
      expect(Array.isArray(errors)).toBe(true);
      expect(errors.length).toBeGreaterThan(0);
      for (const e of errors) {
        expect(typeof e.field).toBe('string');
        expect(typeof e.message).toBe('string');
      }
    }
  });

  it('额度用完 → 402 + quota_exceeded', async () => {
    const r = await post({
      model: 'yueya/auto',
      messages: [{ role: 'user', content: '你好' }]
    }, brokeToken);
    expect(r.status).toBe(402);
    expect(r.json['code']).toBe('quota_exceeded');
    expect(String(r.json['error'])).toContain('额度');
  });

  it('钉住的模型不存在 → 400 + model_not_found', async () => {
    const r = await post({
      model: 'yueya/model/no-such-model',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(r.status).toBe(400);
    expect(r.json['code']).toBe('model_not_found');
  });

  it('那家没配密钥 → 503 + model_not_ready', async () => {
    const r = await post({
      model: 'yueya/model/deepseek-flash',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(r.status).toBe(503);
    expect(r.json['code']).toBe('model_not_ready');
  });

  it('那家在熔断冷却 → 503 + provider_cooling', async () => {
    breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    const r = await post({
      model: 'yueya/model/minimax-m3',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(r.status).toBe(503);
    expect(r.json['code']).toBe('provider_cooling');
  });

  it('上游挂了 → 502 + upstream_error', async () => {
    upstreamMode = 'error';
    const r = await post({
      model: 'yueya/model/minimax-m3',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(r.status).toBe(502);
    expect(r.json['code']).toBe('upstream_error');
  });

  it('路径不存在 → 404 + bad_request(语义是「这个请求不对」)', async () => {
    const res = await fetch(base + '/v1/no-such-endpoint');
    const json = await res.json() as Record<string, unknown>;
    expect(res.status).toBe(404);
    expect(json['code']).toBe('bad_request');
  });
});

describe('客户端:按错误码读,拿不到就如实说', () => {
  /** 只会回指定错误体的假调度服务 */
  async function withFakeRouter(
    body: unknown,
    run: (baseUrl: string) => Promise<void>
  ): Promise<void> {
    const server = http.createServer((_req, res) => {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
    const port = (server.address() as { port: number }).port;
    try {
      await run('http://127.0.0.1:' + port + '/v1');
    } finally {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  }

  /** 跑一次适配器,拿它发出的第一个事件。 */
  async function firstEvent(baseUrl: string): Promise<{ kind: string; message: string; code?: string }> {
    const adapter = createYueyaAdapter({ id: 'yueya', apiKey: 'k', baseUrl });
    for await (const ev of adapter.stream({
      model: 'yueya/auto',
      messages: [{ role: 'user', content: '你好' }],
      maxTokens: 100
    })) {
      return ev as { kind: string; message: string; code?: string };
    }
    throw new Error('适配器一个事件都没发');
  }

  it('服务端给了码 → 客户端按码读,说的是人话不是整段 JSON', async () => {
    await withFakeRouter(
      { ok: false, code: 'quota_exceeded', error: '额度用完了:已用 0.001000 USD / 额度 0.001000 USD' },
      async (baseUrl) => {
        const ev = await firstEvent(baseUrl);
        expect(ev.kind).toBe('error');
        expect(ev.code).toBe('quota_exceeded');
        expect(ev.message).toContain('额度用完了');
        expect(ev.message).not.toContain('{"ok"');
      }
    );
  });

  it('服务端没给码 → 如实说「服务端没有给错误码」,不许瞎猜', async () => {
    await withFakeRouter(
      { ok: false, error: '某个说不清的错误' },
      async (baseUrl) => {
        const ev = await firstEvent(baseUrl);
        expect(ev.kind).toBe('error');
        expect(ev.code).toBeUndefined();
        expect(ev.message.startsWith(NO_ERROR_CODE_TEXT)).toBe(true);
        expect(ev.message).toContain('某个说不清的错误');
      }
    );
  });

  it('字段级明细也带上来(参数不对要说清哪儿不对)', async () => {
    await withFakeRouter(
      {
        ok: false,
        code: 'bad_request',
        error: '请求参数有问题',
        errors: [{ field: 'max_tokens', code: 'max_tokens_invalid', message: 'max_tokens 必须是 1 到 131072 之间的整数' }]
      },
      async (baseUrl) => {
        const ev = await firstEvent(baseUrl);
        expect(ev.code).toBe('bad_request');
        expect(ev.message).toContain('max_tokens');
      }
    );
  });
});

describe('界面:按错误码显示,充值给得出下一步', () => {
  it('有码 → 标题按码说,原文当细节', () => {
    const v = streamErrorView('quota_exceeded', '额度用完了:已用 0.001000 USD', '');
    expect(v.headline).toBe(ERROR_TEXTS.quota_exceeded);
    expect(v.detail).toContain('已用');
  });

  it('额度用完 + 设了入口 → 给一个可点的链接', () => {
    const v = streamErrorView('quota_exceeded', '额度用完了', 'https://pay.example.com/topup');
    expect(v.rechargeLabel).toContain('充值入口');
    expect(v.rechargeUrl).toBe('https://pay.example.com/topup');
  });

  it('额度用完 + 没设入口 → 说「请在客户端充值后重试」(不许弹一句「请求失败」)', () => {
    const v = streamErrorView('quota_exceeded', '额度用完了', '');
    expect(v.rechargeLabel).toBe(RECHARGE_NO_URL_TEXT);
    expect(v.rechargeUrl).toBe('');
  });

  it('没有错误码 → 不猜,原文照实显示', () => {
    const v = streamErrorView('', NO_ERROR_CODE_TEXT + ':HTTP 500', '');
    expect(v.headline).toContain('服务端没有给错误码');
    expect(v.detail).toBe('');
    // 不是额度用完 → 不给充值引导(那不是这一类错)
    expect(v.rechargeLabel).toBe('');
  });
});

describe('界面:编排模式看得见', () => {
  const base: OrchestrationReceipt = {
    sessionId: 's1',
    known: true,
    needed: true,
    difficulty: '',
    commander: 'minimax-m31-flash',
    workers: [
      { job: '查资料', model: 'glm-5.3-flash', reason: '' },
      { job: '写代码', model: 'glm-5.3-flash', reason: '' },
      { job: '写测试', model: 'glm-5.3-flash', reason: '' }
    ],
    reason: '',
    source: 'ai',
    workersReason: '',
    fallbackReason: '',
    paramsReason: '',
    decisionCostUsd: 0,
    decisionPriced: false,
    decisionCostUnknown: false,
    decisionUsageEstimated: false
  };

  it('串行 → 「总指挥 + 3 个分工(按顺序做)」', () => {
    expect(routerOrchestrationLabel({ ...base, mode: 'serial' })).toBe('总指挥 + 3 个分工(按顺序做)');
  });

  it('并行 → 说清是「同时做」', () => {
    expect(routerOrchestrationLabel({ ...base, mode: 'parallel' })).toContain('同时做');
  });

  it('单模型 → 说清没有可派的活', () => {
    expect(routerOrchestrationLabel({ ...base, mode: 'single', workers: [] })).toContain('单模型');
  });

  it('没拿到模式 → 不显示,也不拿分工数去猜', () => {
    const label = routerOrchestrationLabel(base);
    expect(label).toBe('总指挥 + 3 个分工');
    expect(label).not.toContain('同时做');
    expect(label).not.toContain('按顺序做');
  });
});
