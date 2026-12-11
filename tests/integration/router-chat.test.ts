import { describe, expect, it, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { costOf, ROUTER_HEADERS, ROUTER_META_FIELD, ROUTER_META_KEYS } from '@hermes/router-core';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { ROUTER_MODELS, decisionModel, modelByTier } from '../../apps/router/src/models.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { UPSTREAM_BASE_URL_ENV } from '../../apps/router/src/constants.js';

/** 上游发的第一个事件(带正文)。 */
const UPSTREAM_EVENT_1 = 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }]
}) + '\n\n';

/**
 * 执行那一跳(流式)上游报的 token 数。
 *
 * 单独提成常量:断言金额时要用它算期望值 —— 期望值得从「上游报了哪些 token」
 * 推出来,不能写死一个魔数。
 */
const UPSTREAM_INPUT_TOKENS = 11;
const UPSTREAM_OUTPUT_TOKENS = 7;

/** 上游发的第二个事件(收尾 + usage)。 */
const UPSTREAM_EVENT_2 = 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  usage: { prompt_tokens: UPSTREAM_INPUT_TOKENS, completion_tokens: UPSTREAM_OUTPUT_TOKENS }
}) + '\n\n';

/** 上游在 [DONE] 之前发出的全部字节。客户端应当原样收到这一段。 */
const UPSTREAM_BYTES = UPSTREAM_EVENT_1 + UPSTREAM_EVENT_2;

/** 假上游收到的一次请求。 */
interface UpstreamCall {
  /** 请求体里的 model 字段 */
  model: string;
  /** 是不是执行那一跳(决策那一跳是非流式的) */
  stream: boolean;
  /** 整个请求体(「参数有没有真的发到上游」只能靠它证) */
  body: Record<string, unknown>;
}

interface FakeUpstream {
  url: string;
  close: () => void;
  hits: () => number;
  /** 收到的请求(按先后顺序) */
  calls: () => UpstreamCall[];
}

/** 决策模型那一跳的结论:字段名按提示词里那套 snake_case。 */
interface DecisionReply {
  difficulty: string;
  preferred_model: string;
  reason: string;
  confidence: number;
  /** 批量分工(总指挥角色才有);不给就是「没给分工」 */
  workers?: Array<{ job: string; model: string; reason?: string; depends_on?: string }>;
  /** 编排模式:single / parallel / serial */
  mode?: string;
  /** 决策填的参数(可省) */
  params?: { temperature?: number; max_tokens?: number; effort?: string };
}

/** 假上游默认给的结论:简单任务 → 选 fast 档(与规则兜底一致)。 */
const DEFAULT_DECISION: DecisionReply = {
  difficulty: 'easy',
  preferred_model: 'minimax-m31-flash',
  reason: '任务简单',
  confidence: 0.9
};

/**
 * 决策那一跳报的 token 数。
 *
 * 与执行那一跳的数刻意不同:两行的钱要能分开看 ——
 * 两行都用同一组数的话,「决策费记在执行费上」这种错账就看不出差别。
 */
const DECISION_INPUT_TOKENS = 100;
const DECISION_OUTPUT_TOKENS = 20;

/**
 * 起一个本机假上游:它同时扮演**决策模型**与**执行模型**。
 *
 * 靠请求体里的 stream 字段分派:
 *   stream:false —— 决策那一跳(非流式),回一段严格 JSON;
 *   stream:true  —— 执行那一跳(流式),回原来的 SSE。
 *
 * 收到的请求都记下来:「AI 点的那个模型真的被执行了吗」只能靠它证。
 */
function serveFakeUpstream(
  handler: (res: http.ServerResponse) => void,
  opts: { decision?: DecisionReply } = {}
): Promise<FakeUpstream> {
  let hits = 0;
  const calls: UpstreamCall[] = [];
  const decision = opts.decision ?? DEFAULT_DECISION;
  const server = http.createServer((req, res) => {
    hits++;
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let parsed: { stream?: boolean; model?: string } = {};
      try {
        parsed = JSON.parse(body) as { stream?: boolean; model?: string };
      } catch {
        // 不是 JSON 就当没给字段,按执行那一跳处理
      }
      calls.push({
        model: String(parsed.model ?? ''),
        stream: parsed.stream === true,
        body: parsed as Record<string, unknown>
      });
      if (parsed.stream === false) {
        // 决策那一跳:回一段严格 JSON,只回给服务端,不透传给客户端。
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(decision) } }],
          usage: {
            prompt_tokens: DECISION_INPUT_TOKENS,
            completion_tokens: DECISION_OUTPUT_TOKENS
          }
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      handler(res);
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

/** 假上游:OpenAI 兼容的 SSE(执行那一跳的回应)。 */
function startFakeUpstream(opts: { decision?: DecisionReply } = {}): Promise<FakeUpstream> {
  return serveFakeUpstream((res) => {
    res.write(UPSTREAM_EVENT_1);
    res.write(UPSTREAM_EVENT_2);
    res.write('data: [DONE]\n\n');
    res.end();
  }, opts);
}

/** 假上游:不发 usage —— 上游没报 usage 时,路由器必须自己估。 */
function startFakeUpstreamWithoutUsage(): Promise<FakeUpstream> {
  return serveFakeUpstream((res) => {
    res.write(UPSTREAM_EVENT_1);
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

/**
 * 假上游:发一行就断 socket —— 模拟「SSE 已经开始之后上游挂掉」。
 *
 * 生产里最常见的失败形态:网络抖动、上游超时、上游进程被杀。
 * 上游已经回了 200 和第一行,连接却在流中途断了 ——
 * 客户端拿到第一行后就再也等不到结束。
 */
function startBrokenUpstream(): Promise<FakeUpstream> {
  return serveFakeUpstream((res) => {
    // 写回调在数据交给内核之后才触发 —— 在那之后断 socket,
    // 客户端才会先收到第一行、再读到「响应提前结束」。
    res.write(UPSTREAM_EVENT_1, () => {
      setTimeout(() => {
        try { res.socket?.destroy(); } catch { /* 已经断了就算了 */ }
      }, 50);
    });
  });
}

/** 账本里一共记了多少次调用。 */
function countRequests(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** 把流里的 data 事件解析出来(跳过 [DONE] 与非 JSON 行)。 */
function dataEvents(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') continue;
    try {
      out.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // 不是 JSON 的 data 行忽略
    }
  }
  return out;
}

/** 流末尾那条元数据行:带 xueya 字段的那条。 */
function metaEvent(text: string): Record<string, unknown> | null {
  return dataEvents(text).find((e) => e['xueya'] !== undefined) ?? null;
}

/** 数一数有多少条 data 事件带 usage。 */
function countUsageEvents(text: string): number {
  return dataEvents(text).filter((e) => e['usage'] !== undefined).length;
}

/**
 * 决策缓存是模块级的:上一个用例判过的结论会把下一个用例「命中」掉 ——
 * 那一跳没发出去,断言(上游被打了几次、决策模型是谁、这次判成了什么)就全乱了。
 *
 * 放在文件级:这个文件里每个 describe 都要干净的缓存。
 */
beforeEach(async () => {
  const { resetDecisionCache } = await import('../../apps/router/src/decision.js');
  resetDecisionCache();
});

describe('调度服务上游转发', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: FakeUpstream;
  let noUsageUpstream: FakeUpstream;
  let brokenUpstream: FakeUpstream;
  let token = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-chat-'));
    upstream = await startFakeUpstream();
    noUsageUpstream = await startFakeUpstreamWithoutUsage();
    brokenUpstream = await startBrokenUpstream();
    process.env.YUEYA_UPSTREAM_BASE_URL = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '测试', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    noUsageUpstream?.close();
    brokenUpstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    delete process.env.YUEYA_UPSTREAM_KEY;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('转发到上游并把 SSE 原样送回客户端', async () => {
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
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('你好');
    expect(text).toContain('[DONE]');
    // 一次聊天请求打上游两次:决策那一跳(非流式)+ 执行那一跳(流式)。
    expect(upstream.hits()).toBe(2);
  });

  it('响应头带上实际用的模型', async () => {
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
    expect(res.headers.get('x-yueya-model')).toBe('MiniMax-M3.1-Flash');
    expect(res.headers.get('x-yueya-provider')).toBe('minimax');
    expect(res.headers.get('x-yueya-tier')).toBe('fast');
    expect(res.headers.get('x-yueya-request-id')).toBeTruthy();
    await res.text();
  });

  it('模型名不是 yueya 角色就 400', async () => {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    expect(res.status).toBe(400);
  });

  it('没带令牌就 401,不会打到上游', async () => {
    const before = upstream.hits();
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'yueya/auto', messages: [] })
    });
    expect(res.status).toBe(401);
    expect(upstream.hits()).toBe(before);
  });

  it('上游的事件分隔符原样转发,不把空行多发一遍', async () => {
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
    const text = await res.text();
    // 上游那段字节逐字节出现在客户端收到的流的开头
    expect(text.startsWith(UPSTREAM_BYTES)).toBe(true);
    // 事件之间只该有一个空行分隔符,不能出现三个连续换行
    expect(text).not.toContain('\n\n\n');
  });

  it('上游报了 usage 就不要在元数据行里再报一遍', async () => {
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
    const text = await res.text();
    const meta = metaEvent(text);
    expect(meta).not.toBeNull();
    // 上游已经报过一次了,再报一次客户端会发两个 usage 事件,界面上的 token 数会翻倍
    expect(meta!['usage']).toBeUndefined();
    expect(countUsageEvents(text)).toBe(1);
    expect(meta!['xueya']).toMatchObject({ usage_estimated: false });
  });

  it('上游不报 usage 时自己估:输入按请求长度,输出按正文长度', async () => {
    const prev = process.env.YUEYA_UPSTREAM_BASE_URL;
    process.env.YUEYA_UPSTREAM_BASE_URL = noUsageUpstream.url;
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
      expect(res.status).toBe(200);
      const text = await res.text();
      const meta = metaEvent(text);
      expect(meta).not.toBeNull();
      const usage = meta!['usage'] as { prompt_tokens: number; completion_tokens: number };
      // 值断言:输入只能来自请求,不能来自响应。
      //   JSON.stringify([{role:'user',content:'你好'}]) = 32 字符 → ceil(32/4) = 8
      //   正文 2 个字 → ceil(2/4) = 1
      // 若把输入又改成按响应字节估(这段响应约 146~160 字符 → 37~40),这条立刻变红。
      expect(usage.prompt_tokens).toBe(8);
      expect(usage.completion_tokens).toBe(1);
      expect(usage.prompt_tokens).not.toBe(usage.completion_tokens);
      expect(meta!['xueya']).toMatchObject({ usage_estimated: true });
    } finally {
      if (prev === undefined) delete process.env.YUEYA_UPSTREAM_BASE_URL;
      else process.env.YUEYA_UPSTREAM_BASE_URL = prev;
    }
  });

  it('请求体不是 JSON 对象就 400,不会变成 500', async () => {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify(null)
    });
    expect(res.status).toBe(400);
  });

  it('上游中途断流:响应要收尾,这次调用要留在账本里', async () => {
    const prev = process.env[UPSTREAM_BASE_URL_ENV];
    process.env[UPSTREAM_BASE_URL_ENV] = brokenUpstream.url;
    // 路由器的 stderr:进程内 console.error 走的就是 stderr。
    const stderrLines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map((a) => String(a)).join(' '));
    });
    try {
      const before = countRequests(router.db);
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
        }),
        // 挂死的话这里会超时抛错,而不是把整条测试拖到 vitest 的 30 秒上限
        signal: AbortSignal.timeout(5000)
      });
      expect(res.status).toBe(200);
      // 客户端必须在有限时间内收到结束 —— 拿到全文就说明响应真的收尾了
      const text = await res.text();
      expect(text).toContain('你好');   // 断流之前那一行确实转到了客户端
      expect(text).toContain('[DONE]'); // 路由器补了收尾
      expect(text.trimEnd().endsWith('[DONE]')).toBe(true);

      // 账本:这次调用要查得到,而且留下两行 ——
      // 决策那一跳一行(它也打到了这个断流的上游),执行那一跳失败一行。
      // (账本主键是记账时自己生成的,跟响应头里的 request_id 不是一回事)
      expect(countRequests(router.db)).toBe(before + 2);
      const row = router.db
        .prepare('SELECT id, model, provider, tier, status, error FROM requests ORDER BY rowid DESC LIMIT 1')
        .get() as
        | { id: string; model: string; provider: string; tier: string; status: string; error: string }
        | undefined;
      expect(row).toBeDefined();
      expect(row!.status).toBe('error');
      expect(row!.error).toContain('上游中途断流');
      // 这一行确实是这次调用的:模型与 provider 跟响应头里说的一致
      expect(row!.model).toBe(res.headers.get(ROUTER_HEADERS.model));
      expect(row!.provider).toBe(res.headers.get(ROUTER_HEADERS.provider));

      // 半截调用按**已产出的 token** 计钱(规格 §14.3):
      // 上游确实被调过、确实花了 token —— 记 0 就是把用户的钱吞掉。
      const costRow = router.db
        .prepare('SELECT input_tokens, output_tokens, cost_usd, usage_estimated FROM requests ORDER BY rowid DESC LIMIT 1')
        .get() as
        | { input_tokens: number; output_tokens: number; cost_usd: number; usage_estimated: number }
        | undefined;
      expect(costRow).toBeDefined();
      expect(costRow!.input_tokens).toBeGreaterThan(0);
      expect(costRow!.output_tokens).toBeGreaterThan(0);
      expect(costRow!.cost_usd).toBeGreaterThan(0);
      // 上游没报 usage → 这一行的数是估的,要标出来(不拿猜的数当实测的数)
      expect(costRow!.usage_estimated).toBe(1);

      // 元数据行也要带这笔钱:客户端要看到「这次花了多少」——
      // 断流的那一跳不是免费,也不能显示成 0。
      const metaLine = text
        .split('\n')
        .find((l) => l.startsWith('data: ') && l.includes('"' + ROUTER_META_FIELD + '"'));
      const metaPayload = metaLine
        ? (JSON.parse(metaLine.slice('data: '.length)) as Record<string, Record<string, unknown>>)
        : null;
      const metaFields = metaPayload?.[ROUTER_META_FIELD];
      expect(metaFields).toBeTruthy();
      expect(metaFields!.cost_usd as number).toBeGreaterThan(0);
      expect(metaFields!.usage_estimated).toBe(true);

      // stderr 要有那一行:断流不能静默
      expect(stderrLines.some((line) => line.includes('上游中途断流'))).toBe(true);
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env[UPSTREAM_BASE_URL_ENV];
      else process.env[UPSTREAM_BASE_URL_ENV] = prev;
    }
  });

  it('元数据行的字段名 == RouterMeta 的键集合', async () => {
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
    const text = await res.text();
    const meta = metaEvent(text);
    expect(meta).not.toBeNull();
    // 服务端写的字段名必须就是契约里的那些 —— 多一个少一个都会让客户端读不到
    const fields = meta![ROUTER_META_FIELD] as Record<string, unknown>;
    expect(Object.keys(fields).sort()).toEqual([...ROUTER_META_KEYS].sort());
  });
});

/**
 * 决策步:一次调用在账本里留下两行 —— 决策行与执行行,执行行指向决策行。
 *
 * 每个用例起一份自己的账本:共用一份账的话,「恰好两行」数不清。
 */
describe('调度服务的决策步', () => {
  /** 起一个带自己账本的 router:账本干净,行数才数得清。 */
  async function startIsolatedRouter(upstreamUrl: string): Promise<{
    router: RouterServer;
    base: string;
    token: string;
    cleanup: () => Promise<void>;
  }> {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-router-decision-'));
    process.env.YUEYA_UPSTREAM_BASE_URL = upstreamUrl;
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    const router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    const base = 'http://127.0.0.1:' + router.port;
    const token = createAccount(router.db, { label: '决策', quotaUsd: 5 }).token;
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
    /** 额外要带的请求体字段(比如客户端自己显式给的 temperature) */
    extra: Record<string, unknown> = {}
  ): Promise<{ res: Response; text: string }> {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true,
        ...extra
      })
    });
    return { res, text: await res.text() };
  }

  it('一次调用在账本里留下决策行与执行行两行,且执行行指向决策行', async () => {
    const upstream = await startFakeUpstream();
    const app = await startIsolatedRouter(upstream.url);
    try {
      const { res } = await chat(app.base, app.token);
      expect(res.status).toBe(200);

      const rows = app.router.db
        .prepare('SELECT id, kind, model, parent_request_id, cost_usd FROM requests ORDER BY rowid')
        .all() as Array<{
        id: string;
        kind: string;
        model: string;
        parent_request_id: string;
        cost_usd: number;
      }>;
      expect(rows.length).toBe(2);
      expect(rows[0]!.kind).toBe('decision');
      expect(rows[1]!.kind).toBe('usage');
      // 执行行指向它依据的那次决策行
      expect(rows[1]!.parent_request_id).toBe(rows[0]!.id);
      // 决策行没有依据谁
      expect(rows[0]!.parent_request_id).toBe('');
      // 两行的钱分开算:决策行按决策那一跳的 token(100+20),
      // 执行行按执行那一跳的 token(11+7)—— 决策费不并进执行费。
      //
      // 期望值**从模型表算**,不写死数字:单价改一次,写死的那个数就成了谎话。
      const flash = ROUTER_MODELS.find((m) => m.id === 'minimax-m31-flash');
      expect(flash).toBeTruthy();
      const expectedDecision = costOf(flash!, { inputTokens: 100, outputTokens: 20 });
      const expectedExec = costOf(flash!, { inputTokens: 11, outputTokens: 7 });
      expect(rows[0]!.cost_usd).toBeCloseTo(expectedDecision, 10);
      expect(rows[1]!.cost_usd).toBeCloseTo(expectedExec, 10);

      // 流水表也分两行:决策那一跳自己一笔,执行那一跳自己一笔
      const ledger = app.router.db
        .prepare('SELECT kind, amount_usd FROM ledger ORDER BY id')
        .all() as Array<{ kind: string; amount_usd: number }>;
      expect(ledger.map((l) => l.kind)).toEqual(['decision', 'usage']);
      expect(ledger[0]?.amount_usd).toBeCloseTo(expectedDecision, 10);
      expect(ledger[1]?.amount_usd).toBeCloseTo(expectedExec, 10);
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  it('AI 判出来的模型就是真的被执行的那个', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'hard',
        preferred_model: 'minimax-m3',
        reason: '含代码',
        confidence: 0.9
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const { res } = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      expect(res.headers.get(ROUTER_HEADERS.model)).toBe('MiniMax-M3');
      expect(res.headers.get(ROUTER_HEADERS.tier)).toBe('flagship');
      expect(res.headers.get(ROUTER_HEADERS.decisionSource)).toBe('ai');
      expect(res.headers.get(ROUTER_HEADERS.difficulty)).toBe('hard');

      const calls = upstream.calls();
      const decisionCalls = calls.filter((c) => !c.stream);
      const execCalls = calls.filter((c) => c.stream);
      expect(decisionCalls.length).toBe(1);
      expect(execCalls.length).toBe(1);
      // 决策那一跳用决策模型自己(fast 档),执行那一跳用 AI 点的旗舰
      expect(decisionCalls[0]!.model).toBe('MiniMax-M3.1-Flash');
      expect(execCalls[0]!.model).toBe('MiniMax-M3');

      // 两行的钱各按**各自模型的单价**算 —— 这才是这条用例真正要锁死的东西。
      // 决策跳跑的是 fast 档、执行跳跑的是旗舰档,两个单价不一样;
      // 决策行的钱若记到执行模型的账上(旗舰价),金额会翻一倍,账就错了。
      const rows = app.router.db
        .prepare(
          'SELECT kind, model, tier, input_tokens, output_tokens, cost_usd FROM requests ORDER BY rowid'
        )
        .all() as Array<{
        kind: string;
        model: string;
        tier: string;
        input_tokens: number;
        output_tokens: number;
        cost_usd: number;
      }>;
      expect(rows.length).toBe(2);
      const decisionRow = rows[0]!;
      const execRow = rows[1]!;
      expect(decisionRow.kind).toBe('decision');
      expect(execRow.kind).toBe('usage');

      // 决策行:用的是决策模型(fast 档)自己的 token 与模型
      expect(decisionRow.model).toBe('MiniMax-M3.1-Flash');
      expect(decisionRow.tier).toBe('fast');
      expect(decisionRow.input_tokens).toBe(DECISION_INPUT_TOKENS);
      expect(decisionRow.output_tokens).toBe(DECISION_OUTPUT_TOKENS);

      // 执行行:用的是执行模型(旗舰档)自己的 token 与模型
      expect(execRow.model).toBe('MiniMax-M3');
      expect(execRow.tier).toBe('flagship');
      expect(execRow.input_tokens).toBe(UPSTREAM_INPUT_TOKENS);
      expect(execRow.output_tokens).toBe(UPSTREAM_OUTPUT_TOKENS);

      // 期望金额从「token 数 × 各自模型的单价」推出来,不是写死的魔数。
      // 单价口径只有一份:ROUTER_MODELS(价目表)+ costOf(算价),
      // 这里不再抄第二份价目 —— 抄了就等于多出一个可能漂移的真源。
      const decisionSpec = decisionModel();
      const execSpec = modelByTier('flagship');
      expect(decisionSpec).not.toBeNull();
      expect(execSpec).not.toBeNull();
      const expectedDecisionCost = costOf(decisionSpec!, {
        inputTokens: DECISION_INPUT_TOKENS,
        outputTokens: DECISION_OUTPUT_TOKENS
      });
      const expectedExecCost = costOf(execSpec!, {
        inputTokens: UPSTREAM_INPUT_TOKENS,
        outputTokens: UPSTREAM_OUTPUT_TOKENS
      });
      // costOf 保留 6 位小数:用容差比,别把浮点末位卡死。
      expect(decisionRow.cost_usd).toBeCloseTo(expectedDecisionCost, 10);
      expect(execRow.cost_usd).toBeCloseTo(expectedExecCost, 10);

      // 两行的金额必须**不相等**:哪天变成一样,说明有一行用错了单价。
      // (决策行若误用旗舰价,金额会翻一倍 —— 这条断言就是拦它的。)
      expect(decisionRow.cost_usd).not.toBe(execRow.cost_usd);
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  it('决策输出越界时,执行用的是规则兜底选出来的模型', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'hard',
        preferred_model: 'pool-out-model',
        reason: '乱点的',
        confidence: 0.9
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const { res } = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      // 规则兜底:commander + 简单任务 → fast 档
      expect(res.headers.get(ROUTER_HEADERS.model)).toBe('MiniMax-M3.1-Flash');
      expect(res.headers.get(ROUTER_HEADERS.tier)).toBe('fast');
      // 降级必须如实告知
      expect(res.headers.get(ROUTER_HEADERS.decisionSource)).toBe('rule_fallback');

      const row = app.router.db
        .prepare('SELECT decision FROM requests WHERE kind = ?')
        .get('decision') as { decision: string } | undefined;
      expect(row).toBeDefined();
      const record = JSON.parse(row!.decision) as {
        source: string;
        difficulty: string;
        preferredModel: string;
        fallbackReason: string;
      };
      expect(record.source).toBe('rule_fallback');
      expect(record.fallbackReason).toBe('ai_violated_pool');
      // 被点名的那一个仍如实记着 —— 否决过程要看得见
      expect(record.preferredModel).toBe('pool-out-model');
      // 降级时 difficulty 记的是**规则**判的难度(不是 AI 说的那个):
      // 任务很短、没代码,规则判 easy;AI 说的是 hard —— 两者不是一回事。
      expect(record.difficulty).toBe('easy');
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  it('没有上游密钥时不发决策那一跳,并如实记下没发过', async () => {
    const upstream = await startFakeUpstream();
    const app = await startIsolatedRouter(upstream.url);
    try {
      // 没有 key:发过去也注定 401,不发才是对的。
      // 候选池只放「有密钥」的模型,所以一把 key 都没有时连规则兜底都选不出模型 ——
      // 如实说「没配密钥」,而不是挑一个调不通的模型、再让用户看一个 401。
      delete process.env.YUEYA_UPSTREAM_KEY;
      const { res, text } = await chat(app.base, app.token);
      expect(res.status).toBe(503);
      const body = JSON.parse(text) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain('上游密钥');
      // 一个请求都不该发出去
      expect(upstream.calls().length).toBe(0);

      // 这一跳没发,但**留痕**:用户确实发起过一次请求,账本里查不到就等于吞了
      const row = app.router.db
        .prepare('SELECT status, error, decision FROM requests WHERE kind = ?')
        .get('decision') as { status: string; error: string; decision: string } | undefined;
      expect(row).toBeDefined();
      expect(row!.error).toContain('没发决策那一跳');
      const record = JSON.parse(row!.decision) as { fallbackReason: string; source: string };
      expect(record.fallbackReason).toBe('no_upstream_key');
      expect(record.source).toBe('rule_fallback');
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  /**
   * 七个决策字段的**值**也要钉住 —— 键集合另有用例钉着,但「键在」不等于「值对」。
   *
   * 写死一个值、翻错一个字母,界面就会静默显示成「不是 AI 判的」或「未定价」,
   * 而这类错误没有任何症状。这一条走的是真实链路:假上游 → 真实 router → 元数据行,
   * 不手写假 META(手写的假 META 证明不了服务端真的写了什么)。
   */
  it('执行那跳的元数据行带回七个决策字段的值(AI 判的那次)', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'normal',
        preferred_model: 'minimax-m3',
        reason: '要写一段代码',
        confidence: 0.72
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const { res, text } = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      const meta = metaEvent(text);
      expect(meta).not.toBeNull();
      const fields = meta![ROUTER_META_FIELD] as Record<string, unknown>;

      // 难度:这次判出来的那个
      expect(fields.difficulty).toBe('normal');
      // 来源:这次确实是 AI 判的(不是规则兜底)
      expect(fields.decision_source).toBe('ai');
      // 决策模型是**模型 id**(决策那一跳自己用的那个),不是上游模型名。
      expect(fields.decision_model).toBe('minimax-m31-flash');
      expect(fields.decision_model).not.toBe('MiniMax-M3.1-Flash');
      // AI 点名的首选:同样是模型 id
      expect(fields.decision_preferred).toBe('minimax-m3');
      // 理由:AI 给的那句,一字不差
      expect(fields.decision_reason).toBe('要写一段代码');
      // 把握:0~1 之间的那个数
      expect(fields.decision_confidence).toBe(0.72);
      // 决策那一跳的耗时:非负数,且与账本里决策行记的是同一个数
      // (写死 0 的话这里就会红 —— 界面上的「决策耗时」不能是编出来的)。
      expect(typeof fields.decision_latency_ms).toBe('number');
      expect(fields.decision_latency_ms as number).toBeGreaterThanOrEqual(0);
      const decisionRow = app.router.db
        .prepare('SELECT latency_ms FROM requests WHERE kind = ?')
        .get('decision') as { latency_ms: number } | undefined;
      expect(decisionRow).toBeDefined();
      expect(fields.decision_latency_ms).toBe(decisionRow!.latency_ms);

      // 分工:这次没给分工(AI 没写 workers),但**原因字段也必须在** ——
      // 客户端光看 decision_workers='[]' 分不清「本来就没分工」与「给了但被丢弃」。
      expect(fields.decision_workers).toBe('[]');
      expect(fields.decision_workers_reason).toBe('');
      // 参数被丢弃的原因:同样必须带(没有丢弃就是空串)——
      // 少了它,客户端会说成「决策给的参数生效了」。
      expect(fields.decision_params_reason).toBe('');

      // 两套命名空间别混:model 是**上游模型名**,decision_model / decision_preferred
      // 是**模型 id**。执行那一跳用的是 AI 点的旗舰档,所以 model 是旗舰档的上游名。
      expect(fields.model).toBe('MiniMax-M3');
      expect(fields.decision_preferred).not.toBe(fields.model);
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  /**
   * 分工被丢弃时,元数据行要**如实说清原因** ——
   * 分工被无声地扔掉,用户会以为编排生效了(计划 Global Constraints:
   * 降级要在响应头/元数据行/账本/界面如实体现)。
   */
  it('分工被丢弃时,元数据行带出丢弃的原因', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'normal',
        preferred_model: 'minimax-m3',
        // 旗舰档不在批量档清单里 → 这条分工越权,要被丢弃
        workers: [{ job: '让旗舰去干的活', model: 'minimax-m3', reason: 'r' }],
        reason: '要写一段代码',
        confidence: 0.72
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const { res, text } = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      const meta = metaEvent(text);
      expect(meta).not.toBeNull();
      const fields = meta![ROUTER_META_FIELD] as Record<string, unknown>;
      // 分工被丢了
      expect(fields.decision_workers).toBe('[]');
      // 但原因如实带出来了 —— 不静默吞错
      expect(fields.decision_workers_reason).toBe('ai_invalid_workers');
      // 总指挥仍然被采纳:来源仍是 ai、把握照常显示
      expect(fields.decision_source).toBe('ai');
      expect(fields.decision_confidence).toBe(0.72);
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  /**
   * 参数被丢弃时,元数据行也要**如实说清原因** ——
   * 决策填的参数里越界的那几项被丢掉了(不会发给上游),
   * 用户以为那份参数生效了,那就是拿猜的数据冒充结论。
   */
  it('参数被丢弃时,元数据行带出丢弃的原因', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'normal',
        preferred_model: 'minimax-m3',
        // temperature 超出允许范围 → 这一项被丢掉
        params: { temperature: 9 },
        reason: '要写一段代码',
        confidence: 0.72
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const { res, text } = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      const meta = metaEvent(text);
      expect(meta).not.toBeNull();
      const fields = meta![ROUTER_META_FIELD] as Record<string, unknown>;
      // 原因如实带出来了 —— 不静默吞错
      expect(fields.decision_params_reason).toBe('temperature_out_of_range');
      // 别的决策字段照旧(降级只丢参数那一项)
      expect(fields.decision_source).toBe('ai');
      expect(fields.decision_confidence).toBe(0.72);
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  /**
   * 规则兜底那一次也照实回传 —— 降级必须如实告知,不能拿一份空的 AI 结论冒充。
   *
   * 空串与 0 在这里是**事实**(压根没问过 AI),不是「数据丢了」:
   * decision_source 会告诉客户端这次不是 AI 判的。
   */
  it('规则兜底时元数据行如实说「不是 AI 判的」', async () => {
    const upstream = await startFakeUpstream();
    const app = await startIsolatedRouter(upstream.url);
    try {
      // 让「决策模型」那一档没模型可用 —— 决策那一跳压根发不出去,
      // 但执行那一跳还有旗舰可用,于是走规则兜底。
      //
      // (完全一把 key 都没有是另一回事:那时连规则兜底都选不出模型,
      //  服务如实回 503 —— 见上一条用例。)
      const fast = ROUTER_MODELS.find((m) => m.id === 'minimax-m31-flash');
      expect(fast).toBeTruthy();
      const wasEnabled = fast!.enabled;
      fast!.enabled = false;
      try {
      const { res, text } = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      const meta = metaEvent(text);
      expect(meta).not.toBeNull();
      const fields = meta![ROUTER_META_FIELD] as Record<string, unknown>;

      // 来源必须说清楚:这次不是 AI 判的
      expect(fields.decision_source).toBe('rule_fallback');
      // 难度是**规则**判出来的那个(任务很短 → easy)
      expect(fields.difficulty).toBe('easy');
      // 那一跳压根没发 → 没有决策模型、没有 AI 点名的、没有理由、没有把握
      expect(fields.decision_model).toBe('');
      expect(fields.decision_preferred).toBe('');
      expect(fields.decision_reason).toBe('');
      expect(fields.decision_confidence).toBe(0);
      expect(typeof fields.decision_latency_ms).toBe('number');
      expect(fields.decision_latency_ms as number).toBeGreaterThanOrEqual(0);
      } finally {
        fast!.enabled = wasEnabled;
      }
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });
});

/**
 * 决策补上的「参数填充」。
 *
 * 三条口径都在这里钉住:
 *   ① 决策填的参数真的发到上游(不是只记在账本里);
 *   ② 只填**调用方没给**的(客户端的显式意图优先);
 *   ③ 越界的丢掉 + 记原因,**绝不发到上游**。
 */
describe('调度服务的参数填充', () => {
  /** 起一个带自己账本的 router(账本干净,行数才数得清)。 */
  async function startIsolatedRouter(upstreamUrl: string): Promise<{
    router: RouterServer;
    base: string;
    token: string;
    cleanup: () => Promise<void>;
  }> {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-router-params-'));
    process.env.YUEYA_UPSTREAM_BASE_URL = upstreamUrl;
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    const router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    const base = 'http://127.0.0.1:' + router.port;
    const token = createAccount(router.db, { label: '参数', quotaUsd: 5 }).token;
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

  /** 发一次聊天请求。 */
  async function chat(
    base: string,
    token: string,
    extra: Record<string, unknown> = {}
  ): Promise<Response> {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true,
        ...extra
      })
    });
    await res.text();
    return res;
  }

  /** 执行那一跳的请求体(决策那一跳是非流式的,先排掉它)。 */
  function execBody(upstream: FakeUpstream): Record<string, unknown> {
    const call = upstream.calls().find((c) => c.stream === true);
    expect(call).toBeTruthy();
    return call!.body;
  }

  /** 账本里那条决策记录。 */
  function decisionRecord(router: RouterServer): Record<string, unknown> {
    const row = router.db
      .prepare('SELECT decision FROM requests WHERE kind = ? ORDER BY rowid LIMIT 1')
      .get('decision') as { decision?: string } | undefined;
    expect(row).toBeTruthy();
    return JSON.parse(String(row!.decision)) as Record<string, unknown>;
  }

  it('决策填的参数真的发到上游', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'easy',
        preferred_model: 'minimax-m31-flash',
        reason: '任务简单',
        confidence: 0.9,
        params: { temperature: 0.3 }
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const res = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      // 温度真的到了上游(不是只记在账本里)
      expect(execBody(upstream)['temperature']).toBe(0.3);
      // 账本里也记着决策填的那份参数
      expect(decisionRecord(app.router)['params']).toEqual({ temperature: 0.3 });
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  it('调用方显式给了 → 以调用方为准(决策不改)', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'easy',
        preferred_model: 'minimax-m31-flash',
        reason: '任务简单',
        confidence: 0.9,
        params: { temperature: 0.3 }
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const res = await chat(app.base, app.token, { temperature: 0 });
      expect(res.status).toBe(200);
      // 客户端点名要 0 → 上游拿到的就是 0,不是决策给的 0.3
      expect(execBody(upstream)['temperature']).toBe(0);
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });

  it('越界的参数丢掉并记原因(绝不发到上游)', async () => {
    const upstream = await startFakeUpstream({
      decision: {
        difficulty: 'easy',
        preferred_model: 'minimax-m31-flash',
        reason: '任务简单',
        confidence: 0.9,
        params: { temperature: 9 }
      }
    });
    const app = await startIsolatedRouter(upstream.url);
    try {
      const res = await chat(app.base, app.token);
      expect(res.status).toBe(200);
      // 越界的值一个都不许发到上游
      expect(execBody(upstream)['temperature']).toBeUndefined();
      // 丢了必须记原因(降级要如实告知)
      expect(decisionRecord(app.router)['paramsReason']).toBe('temperature_out_of_range');
    } finally {
      await app.cleanup();
      upstream.close();
      delete process.env.YUEYA_UPSTREAM_BASE_URL;
      delete process.env.YUEYA_UPSTREAM_KEY;
    }
  });
});

