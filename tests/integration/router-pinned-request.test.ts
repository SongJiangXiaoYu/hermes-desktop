/**
 * 钉住模型的那一跳(yueya/model/<模型 id>)。
 *
 * 钉住 = 客户端点名要哪个模型,这一跳就发哪个:
 * **决策那一跳压根不发** —— 这是它省钱的原理,账本上也看得出来(没有决策行)。
 *
 * 三条底线在这一层守着:
 *   - 钉住的那一跳只打上游一次(没多发决策调用);
 *   - 模型不存在 / 没配密钥 / 在冷却 → 如实报错,绝不悄悄换成别的模型;
 *   - 元数据行一个字段都不能少(客户端把它们全当必填)。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import {
  MODEL_FORMAT_MESSAGE,
  ROUTER_META_FIELD,
  ROUTER_META_KEYS,
  routerKeyEnv
} from '@hermes/router-core';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { breakers, resetBreakers } from '../../apps/router/src/breaker.js';
import {
  BREAKER_SCOPE_EXECUTION,
  UPSTREAM_BASE_URL_ENV,
  UPSTREAM_KEY_ENV
} from '../../apps/router/src/constants.js';

/** 假上游收到的一次请求。 */
interface UpstreamCall {
  /** 请求体里的 model 字段 */
  model: string;
  /** 是不是执行那一跳(决策那一跳是非流式的) */
  stream: boolean;
}

interface FakeUpstream {
  url: string;
  close: () => void;
  hits: () => number;
  calls: () => UpstreamCall[];
}

/**
 * 假上游:OpenAI 兼容的 SSE(执行那一跳的回应)。
 *
 * 收到的请求都记下来:「钉住的那一跳有没有多发一次决策调用」只能靠它证。
 */
function startFakeUpstream(): Promise<FakeUpstream> {
  let hits = 0;
  const calls: UpstreamCall[] = [];
  const server = http.createServer((req, res) => {
    hits++;
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let parsed: { stream?: boolean; model?: string } = {};
      try {
        parsed = JSON.parse(body) as { stream?: boolean; model?: string };
      } catch {
        // 不是 JSON 就当没给字段
      }
      calls.push({ model: String(parsed.model ?? ''), stream: parsed.stream === true });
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
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: 'http://127.0.0.1:' + port + '/v1',
        close: () => server.close(),
        hits: () => hits,
        calls: () => calls.slice()
      });
    });
  });
}

/** 起一个带自己账本的 router:账本干净,行数才数得清。 */
async function startIsolatedRouter(): Promise<{
  router: RouterServer;
  base: string;
  token: string;
  cleanup: () => Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-router-pinned-'));
  const router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
  const base = 'http://127.0.0.1:' + router.port;
  const token = createAccount(router.db, { label: '钉住', quotaUsd: 5 }).token;
  return {
    router,
    base,
    token,
    cleanup: async () => {
      await router.close();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  };
}

/** 发一次聊天请求,返回响应与正文。 */
async function chat(
  base: string,
  token: string,
  model: string
): Promise<{ res: Response; text: string }> {
  const res = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '你好' }],
      stream: true
    })
  });
  return { res, text: await res.text() };
}

/** 流末尾那条元数据行:带 xueya 字段的那条。 */
function metaEvent(text: string): Record<string, unknown> | null {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload) as Record<string, unknown>;
      if (obj[ROUTER_META_FIELD] !== undefined) return obj;
    } catch {
      // 不是 JSON 的 data 行忽略
    }
  }
  return null;
}

describe('钉住模型的那一跳', () => {
  let upstream: FakeUpstream;
  /** 「这一家没配密钥」那个用例要用:把按厂商的 key 明确清掉,别靠机器上碰巧没有。 */
  const kimiKeyEnv = routerKeyEnv('kimi');
  let kimiKeyBefore = '';

  beforeAll(async () => {
    upstream = await startFakeUpstream();
    process.env[UPSTREAM_BASE_URL_ENV] = upstream.url;
    // 全局那把 key 归 minimax(见 constants.ts 的 DEFAULT_UPSTREAM_PROVIDER)。
    process.env[UPSTREAM_KEY_ENV] = 'fake-key';
    kimiKeyBefore = process.env[kimiKeyEnv] ?? '';
    delete process.env[kimiKeyEnv];
  });

  afterAll(async () => {
    upstream?.close();
    delete process.env[UPSTREAM_BASE_URL_ENV];
    delete process.env[UPSTREAM_KEY_ENV];
    if (kimiKeyBefore) process.env[kimiKeyEnv] = kimiKeyBefore;
    else delete process.env[kimiKeyEnv];
  });

  it('钉住一个存在的模型:上游只被调用一次(没有多发决策跳)', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      const { res, text } = await chat(app.base, app.token, 'yueya/model/minimax-m31-flash');
      expect(res.status).toBe(200);

      // **上游只被调用一次**:决策那一跳压根没发 —— 这就是钉住省下的那一次调用。
      expect(upstream.hits()).toBe(before + 1);
      const calls = upstream.calls().slice(-1);
      expect(calls.length).toBe(1);
      expect(calls[0]!.stream).toBe(true);
      // 用的就是钉住的那个模型(上游模型名)
      expect(calls[0]!.model).toBe('MiniMax-M3.1-Flash');
      expect(res.headers.get('x-yueya-model')).toBe('MiniMax-M3.1-Flash');
      expect(res.headers.get('x-yueya-tier')).toBe('fast');
      expect(res.headers.get('x-yueya-decision-source')).toBe('pinned');

      // 元数据行:九个决策字段一个都不能少,取值如实
      const meta = metaEvent(text);
      expect(meta).not.toBeNull();
      const fields = meta![ROUTER_META_FIELD] as Record<string, unknown>;
      // 客户端把这 sixteen 个字段全当必填:少一个整条 route_info 就作废。
      expect(Object.keys(fields).sort()).toEqual([...ROUTER_META_KEYS].sort());
      expect(fields.decision_source).toBe('pinned');
      // 没判难度 —— 如实说没判,不填 'easy'(那是编一个结论出来)
      expect(fields.difficulty).toBe('');
      // 压根没有决策跳:没有决策模型、没有把握值
      expect(fields.decision_model).toBe('');
      expect(fields.decision_confidence).toBe(0);
      expect(fields.decision_latency_ms).toBe(0);
      // 点名的是谁:就是钉住的那个模型 id
      expect(fields.decision_preferred).toBe('minimax-m31-flash');
      expect(fields.decision_reason).toBe('客户端指定模型');
      // 没有分工
      expect(fields.decision_workers).toBe('[]');
      expect(fields.decision_workers_reason).toBe('');

      // 账本:**没有决策行** —— 那一跳压根没发,省下的就是这一跳的钱。
      const rows = app.router.db
        .prepare('SELECT id, kind, role, model, parent_request_id, decision FROM requests ORDER BY rowid')
        .all() as Array<{
        id: string;
        kind: string;
        role: string;
        model: string;
        parent_request_id: string;
        decision: string;
      }>;
      expect(rows.length).toBe(1);
      expect(rows[0]!.kind).toBe('usage');
      // 角色按档位推断(fast → 批量)
      expect(rows[0]!.role).toBe('batch');
      // 没有决策行可指
      expect(rows[0]!.parent_request_id).toBe('');
      // 这一行自己记着「是客户端指定的」
      const record = JSON.parse(rows[0]!.decision) as { source: string; preferredModel: string };
      expect(record.source).toBe('pinned');
      expect(record.preferredModel).toBe('minimax-m31-flash');

      // 流水里也只有执行那一笔:没有决策费
      const ledger = app.router.db
        .prepare('SELECT kind FROM ledger ORDER BY id')
        .all() as Array<{ kind: string }>;
      expect(ledger.map((l) => l.kind)).toEqual(['usage']);
    } finally {
      await app.cleanup();
    }
  });

  it('钉住一个不存在的 id → 400,一次上游调用都不发', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      const { res, text } = await chat(app.base, app.token, 'yueya/model/not-a-real-model');
      expect(res.status).toBe(400);
      const body = JSON.parse(text) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain('不存在或已停用');
      // 绝不悄悄换成别的模型:一次上游调用都不该发
      expect(upstream.hits()).toBe(before);
    } finally {
      await app.cleanup();
    }
  });

  it('钉住一个已停用的模型 → 400(同样的话术)', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      // claude-sonnet-4 官方已退役,模型表里 enabled=false
      const { res, text } = await chat(app.base, app.token, 'yueya/model/claude-sonnet-4');
      expect(res.status).toBe(400);
      const body = JSON.parse(text) as { ok: boolean; error: string };
      expect(body.error).toContain('不存在或已停用');
      expect(upstream.hits()).toBe(before);
    } finally {
      await app.cleanup();
    }
  });

  it('钉住一个没配密钥的模型 → 503,文案要说清是「没配密钥」', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      // kimi 那家没配 key(全局那把 key 只归 minimax)
      const { res, text } = await chat(app.base, app.token, 'yueya/model/kimi-k3');
      expect(res.status).toBe(503);
      const body = JSON.parse(text) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain('没配密钥');
      // 同样一次上游调用都不发
      expect(upstream.hits()).toBe(before);
    } finally {
      await app.cleanup();
    }
  });

  it('模型名不认识的写法 → 400,文案里要把新形式也说上', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      const { res, text } = await chat(app.base, app.token, 'gpt-4o');
      expect(res.status).toBe(400);
      const body = JSON.parse(text) as {
        ok: boolean;
        error: string;
        errors: Array<{ field: string; code: string; message: string }>;
      };
      // 输入审核那一道的 400:正文固定是「请求参数有问题」,
      // 具体哪儿不对在 errors 里(哪一项、哪一类、怎么改)。
      expect(body.ok).toBe(false);
      expect(body.error).toBe('请求参数有问题');
      expect(body.errors[0]!.field).toBe('model');
      expect(body.errors[0]!.code).toBe('model_invalid');
      // 合法的新写法要说上(钉住形式 yueya/model/<模型 id>)
      expect(body.errors[0]!.message).toBe(MODEL_FORMAT_MESSAGE);
      expect(body.errors[0]!.message).toContain('yueya/model');
      expect(upstream.hits()).toBe(before);
    } finally {
      await app.cleanup();
    }
  });

  it('额度用尽时,钉住一个不存在的 id 仍然是 400(不是 402)', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      // 额度为 0 的账号:第一次请求就该被额度闸门拒(402)—— 见下面那条断言。
      const poor = createAccount(app.router.db, { label: '没额度', quotaUsd: 0 }).token;

      // **请求级的错优先于资源级的错**:钉了个不存在的模型 id,
      // 错误码不该由账户的额度状态决定(额度未用完时 400、额度用完时 402,
      // 那是把同一类错劈成两半,只因实现顺序)。
      const { res, text } = await chat(app.base, poor, 'yueya/model/not-a-real-model');
      expect(res.status).toBe(400);
      const body = JSON.parse(text) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain('不存在或已停用');
      expect(upstream.hits()).toBe(before);

      // 但**额度闸门仍然管着钉住那一跳**:模型是好的、额度用完了 → 402。
      // (钉住的那一跳照样花钱,不能绕过额度。)
      const { res: res2 } = await chat(app.base, poor, 'yueya/model/minimax-m31-flash');
      expect(res2.status).toBe(402);
      // 超额的请求一次上游调用都不发
      expect(upstream.hits()).toBe(before);
    } finally {
      await app.cleanup();
    }
  });

  it('钉住一个在熔断冷却中的厂商的模型 → 503', async () => {
    const app = await startIsolatedRouter();
    const before = upstream.hits();
    try {
      // 把 minimax 打进冷却:熔断阈值是连续失败 2 次(见 constants.ts)。
      // 熔断器是模块级状态,所以这里要显式打进去、测完再清掉。
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');

      const { res, text } = await chat(app.base, app.token, 'yueya/model/minimax-m31-flash');
      expect(res.status).toBe(503);
      const body = JSON.parse(text) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      // 文案要说清是「在冷却中」,以及会自己恢复
      expect(body.error).toContain('在冷却中');
      expect(body.error).toContain('稍后自动恢复');
      // 一次上游调用都不发
      expect(upstream.hits()).toBe(before);
    } finally {
      resetBreakers();
      await app.cleanup();
    }
  });
});
