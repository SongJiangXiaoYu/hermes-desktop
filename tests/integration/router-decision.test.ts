import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { DECISION_TIMEOUT_MS, UPSTREAM_BASE_URL_ENV } from '../../apps/router/src/constants.js';
import { ROUTER_MODELS } from '../../apps/router/src/models.js';

/** 让上游一直不回应 —— 用来测超时。 */
const HANG = Symbol('hang');
/** 让上游回应但不报 usage —— 用来测「token 数是估的」。 */
const NO_USAGE = Symbol('no-usage');
/** 让上游回 200 但 choices 为空 —— 「有响应,没内容」。 */
const EMPTY_CHOICES = Symbol('empty-choices');

/** 假决策上游:按 body 里的标记返回预设的决策输出。 */
let decisionHandler: (body: string) => unknown = () => ({});
let server: Server;
let baseUrl = '';
/** 假上游一共被叫了几次 —— 「该不该发这一跳」的证据。 */
let hits = 0;
/** 启用标志的快照:改完要还原,不能把状态漏给别的用例。 */
let enabledSnapshot: boolean[] = [];

beforeEach(async () => {
  enabledSnapshot = ROUTER_MODELS.map((m) => m.enabled);
  hits = 0;
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      hits++;
      const out = decisionHandler(body);
      if (out === HANG) return; // 一直不回应:客户端会自己超时
      if (out === null) {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      if (out === EMPTY_CHOICES) {
        // 200,但 choices 是空的:响应本身没问题,是里面没内容
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
        return;
      }
      const usage = out === NO_USAGE ? undefined : { prompt_tokens: 100, completion_tokens: 20 };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: typeof out === 'string' ? out : JSON.stringify(out) } }],
        ...(usage ? { usage } : {})
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  baseUrl = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0) + '/v1';
  process.env[UPSTREAM_BASE_URL_ENV] = baseUrl;
  // 候选池只放「有密钥」的模型 —— 没有 key,一个候选都没有。
  // 这里给 MiniMax 一把:它是主厂商,全局那把 YUEYA_UPSTREAM_KEY 也归它。
  process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
  // 决策缓存是模块级的:上一个用例的结论会把下一个用例「命中」掉。
  // 每个用例从干净的状态开始。
  const { resetDecisionCache } = await import('../../apps/router/src/decision.js');
  resetDecisionCache();
});

afterEach(async () => {
  // closeAllConnections:超时那条用例里上游还挂着连接,不掐掉 close() 等不回来
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  delete process.env[UPSTREAM_BASE_URL_ENV];
  delete process.env.YUEYA_UPSTREAM_KEY;
  ROUTER_MODELS.forEach((m, i) => { m.enabled = enabledSnapshot[i] ?? m.enabled; });
});

const MESSAGES = [
  { role: 'user', content: '帮我看看这段代码有没有问题' },
  { role: 'assistant', content: '好的' },
  { role: 'user', content: '```js\nconst a = 1;\n```' }
];

/**
 * 找一个确定连不上的端口。
 *
 * 办法:先绑上拿到端口号,再立刻放掉 —— 放掉之后这个端口就是「连不上」的状态,
 * fetch 会马上拿到 ECONNREFUSED。这正是「连不上」与「挂住」的区别:
 * 前者立刻返回,后者要等满 DECISION_TIMEOUT_MS。
 *
 * 放掉之后理论上端口可能被别的进程抢走(概率极低),所以用一次裸 TCP 连接复核:
 * 连不上才算数,连得上就换一个端口再来。
 */
async function refusedPort(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const addr = probe.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await new Promise<void>((r) => probe.close(() => r()));
    if (await isRefused(port)) return port;
  }
  throw new Error('找不到一个连不上的端口');
}

/** 这个端口是不是「连不上」(而不是连上了)。 */
function isRefused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ port, host: '127.0.0.1' });
    const done = (refused: boolean) => {
      sock.destroy();
      resolve(refused);
    };
    sock.on('connect', () => done(false));
    sock.on('error', () => done(true));
    sock.setTimeout(1000, () => done(true));
  });
}

describe('AI 决策', () => {

  it('AI 点名旗舰模型就真的用它', async () => {
    decisionHandler = () => ({ difficulty: 'hard', preferred_model: 'minimax-m3', reason: '含代码', confidence: 0.9 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('ai');
    expect(out.spec?.id).toBe('minimax-m3');
    expect(out.record.difficulty).toBe('hard');
    expect(out.record.reason).toBe('含代码');
    expect(out.inputTokens).toBe(100);
    expect(out.outputTokens).toBe(20);
  });

  it('AI 点名池外的模型 → 规则兜底,但仍记下它点了谁', async () => {
    decisionHandler = () => ({ difficulty: 'hard', preferred_model: '别家模型', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_violated_pool');
    expect(out.record.preferredModel).toBe('别家模型');
    expect(out.spec).toBeTruthy();
  });

  it('AI 输出不是 JSON → 规则兜底', async () => {
    decisionHandler = () => '我觉得用旗舰';
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_unparseable');
  });

  it('上游 200 但 choices 为空 → 规则兜底(ai_unparseable)', async () => {
    decisionHandler = () => EMPTY_CHOICES;
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_unparseable');
    expect(out.spec).toBeTruthy();
  });

  it('决策上游 500 → 规则兜底', async () => {
    decisionHandler = () => null;
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_unreachable');
  });

  it('上游端口被拒(连不上)→ 规则兜底,是 ai_unreachable 不是 ai_timeout', async () => {
    const port = await refusedPort();
    process.env[UPSTREAM_BASE_URL_ENV] = 'http://127.0.0.1:' + port + '/v1';
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const started = Date.now();
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    const elapsed = Date.now() - started;
    expect(out.record.source).toBe('rule_fallback');
    // 「连不上」是 ai_unreachable,不是 ai_timeout —— 两个标签不能混
    expect(out.record.fallbackReason).toBe('ai_unreachable');
    expect(out.record.fallbackReason).not.toBe('ai_timeout');
    // 连不上必须立刻返回:等满超时就是「挂住」,那是另一条分支
    expect(elapsed).toBeLessThan(DECISION_TIMEOUT_MS);
    // 根因要看得见:不能只剩一句没有信息量的 "fetch failed"
    expect(out.error).toMatch(/ECONNREFUSED/);
    expect(out.error).toContain(String(port));
  });

  it('决策请求里带了候选清单与特征', async () => {
    let seen = '';
    decisionHandler = (body) => { seen = body; return { difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: 'x', confidence: 1 }; };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(seen).toContain('minimax-m31-flash');
    expect(seen).toContain('has_code');
    expect(seen).toContain('system');
  });

  it('决策那一跳必须是非流式的(stream: false)', async () => {
    let seen = '';
    decisionHandler = (body) => {
      seen = body;
      return { difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: 'x', confidence: 1 };
    };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    const body = JSON.parse(seen) as { stream?: unknown };
    // 决策这一跳只回 JSON、不透传客户端 —— 哪天改成流式,这条断言会逮住
    expect(body.stream).toBe(false);
  });

  it('难度不是合法枚举 → 规则兜底', async () => {
    decisionHandler = () => ({ difficulty: '很难', preferred_model: 'minimax-m3', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_invalid_difficulty');
  });

  it('置信度越界 → 规则兜底', async () => {
    decisionHandler = () => ({ difficulty: 'hard', preferred_model: 'minimax-m3', reason: 'x', confidence: 1.5 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_invalid_confidence');
  });

  it('easy 却挑旗舰档 → 规则兜底(池里有更相容的档位)', async () => {
    decisionHandler = () => ({ difficulty: 'easy', preferred_model: 'minimax-m3', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_tier_mismatch');
    expect(out.record.preferredModel).toBe('minimax-m3');
  });

  it('决策上游不回应 → 超时后退回规则选型', async () => {
    decisionHandler = () => HANG;
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('ai_timeout');
    expect(out.spec).toBeTruthy();
  }, 15000);

  it('角色一个候选都没有 → 规则兜底,一次请求都不该发', async () => {
    decisionHandler = () => ({ difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    // judge 角色恒定用 balanced 档;这个测试里只配了 minimax,而 minimax 没有 balanced 档
    const out = await decideModel({ role: 'judge', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('no_candidates');
    expect(out.spec).toBeNull();
    expect(hits).toBe(0);
    expect(out.decisionModel).toBeNull();
  });

  it('批量角色恒定用 fast 档(难度再高也不烧旗舰的钱)', async () => {
    decisionHandler = () => ({ difficulty: 'hard', preferred_model: 'minimax-m31-flash', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'batch', messages: MESSAGES, apiKey: 'k' });
    // 难度是 hard,但批量角色恒定 fast —— AI 点 fast 也算数
    expect(out.record.source).toBe('ai');
    expect(out.spec?.tier).toBe('fast');
    expect(hits).toBe(1);
  });

  it('没有可用的决策模型 → 规则兜底,一次请求都不该发', async () => {
    const fast = ROUTER_MODELS.find((m) => m.tier === 'fast');
    expect(fast).toBeTruthy();
    if (fast) fast.enabled = false;
    decisionHandler = () => ({ difficulty: 'easy', preferred_model: 'minimax-m3', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.record.source).toBe('rule_fallback');
    expect(out.record.fallbackReason).toBe('no_decision_model');
    expect(hits).toBe(0);
    expect(out.decisionModel).toBeNull();
    // 规则兜底仍然挑得动:池里只剩旗舰档,hard 就该走旗舰
    expect(out.spec?.id).toBe('minimax-m3');
  });

  it('AI 看不见池外的模型(escalate 只看得到旗舰档)', async () => {
    let sent = '';
    decisionHandler = (body) => {
      sent = body;
      return { difficulty: 'hard', preferred_model: 'minimax-m3', reason: 'x', confidence: 1 };
    };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    await decideModel({ role: 'escalate', messages: MESSAGES, apiKey: 'k' });
    const body = JSON.parse(sent) as { messages: Array<{ role: string; content: string }> };
    // 决策载荷是 user 那条消息的内容(system 那条是提示词)
    const payload = JSON.parse(body.messages[1]?.content ?? '{}') as {
      candidates: Array<{ id: string }>;
    };
    expect(payload.candidates.map((c) => c.id)).toEqual(['minimax-m3']);
    expect(body.messages[0]?.role).toBe('system');
  });

  it('commander 能看见 fast 与 flagship 两个档位', async () => {
    let sent = '';
    decisionHandler = (body) => {
      sent = body;
      return { difficulty: 'hard', preferred_model: 'minimax-m3', reason: 'x', confidence: 1 };
    };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    const body = JSON.parse(sent) as { messages: Array<{ role: string; content: string }> };
    const payload = JSON.parse(body.messages[1]?.content ?? '{}') as {
      candidates: Array<{ id: string }>;
    };
    expect(payload.candidates.map((c) => c.id)).toEqual(['minimax-m31-flash', 'minimax-m3']);
  });

  it('决策那一跳的模型条目要记下来(Task 5 要用它记账)', async () => {
    decisionHandler = () => ({ difficulty: 'hard', preferred_model: 'minimax-m3', reason: '含代码', confidence: 0.9 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.decisionModel?.id).toBe('minimax-m31-flash');
    expect(out.decisionModel?.model).toBe('MiniMax-M3.1-Flash');
    expect(out.record.promptVersion).toBe('decision-prompt/v5');
  });

  it('上游没报 usage → token 数是估的,要标出来', async () => {
    decisionHandler = () => NO_USAGE;
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.usageEstimated).toBe(true);
    expect(out.inputTokens).toBeGreaterThan(0);
  });

  it('上游报了 usage → 不是估的', async () => {
    decisionHandler = () => ({ difficulty: 'hard', preferred_model: 'minimax-m3', reason: 'x', confidence: 1 });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(out.usageEstimated).toBe(false);
  });
});

describe('决策费优化(规格 §14.1)', () => {
  it('候选只给 AI 三样东西:id / tier / desc', async () => {
    let sent = '';
    decisionHandler = (body) => {
      sent = body;
      return { difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: 'x', confidence: 1 };
    };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    const body = JSON.parse(sent) as { messages: Array<{ role: string; content: string }> };
    const payload = JSON.parse(body.messages[1]?.content ?? '{}') as {
      candidates: Array<Record<string, unknown>>;
    };
    // provider / model / ctxWindow / supportsTools AI 一个都用不上 ——
    // 给过去只是白花 token:模型池扩到 16 个之后,光候选列表就 4KB。
    for (const c of payload.candidates) {
      expect(Object.keys(c).sort()).toEqual(['desc', 'id', 'tier']);
    }
  });

  it('任务正文太长要截断(决策费的另一个大头)', async () => {
    let sent = '';
    decisionHandler = (body) => {
      sent = body;
      return { difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: 'x', confidence: 1 };
    };
    const long = 'x'.repeat(5000);
    const { decideModel } = await import('../../apps/router/src/decision.js');
    await decideModel({
      role: 'commander',
      messages: [{ role: 'user', content: long }],
      apiKey: 'k'
    });
    const body = JSON.parse(sent) as { messages: Array<{ role: string; content: string }> };
    const payload = JSON.parse(body.messages[1]?.content ?? '{}') as { task: string };
    // 截断了,但要如实说明截了多少 —— 不能让 AI 以为看到的是全文
    expect(payload.task.length).toBeLessThan(1400);
    expect(payload.task).toContain('已截断');
  });

  it('同一个任务提交两次:第二次不调模型(结论复用)', async () => {
    decisionHandler = () => ({
      difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: '很简单', confidence: 0.9
    });
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const first = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    expect(first.record.cached).toBeUndefined();
    expect(hits).toBe(1);

    const second = await decideModel({ role: 'commander', messages: MESSAGES, apiKey: 'k' });
    // 第二次没有再调上游:那一次没有 token、没有钱
    expect(hits).toBe(1);
    expect(second.record.cached).toBe(true);
    expect(second.record.source).toBe('ai');
    expect(second.record.preferredModel).toBe(first.record.preferredModel);
    // 那一跳压根没发:没有决策模型、没有 token
    expect(second.decisionModel).toBeNull();
    expect(second.inputTokens).toBe(0);
    expect(second.outputTokens).toBe(0);
  });

  it('提示词不许长回去(它每一句都是钱)', async () => {
    const { DECISION_PROMPT } = await import('../../apps/router/src/decision-prompt.js');
    // **为什么从 300 涨到 460**:v3 多了 workers 字段与两条规则
    // (最多分几个、每个分工只能取批量档清单里的 id)。
    // 决策费按输入 token 算,所以仍然尽量短 —— 给个上限:再长回去就红。
    //
    // **为什么又从 460 涨到 490**:复核要求补一条「只有 role=commander 才给
    // workers」的规则(分工只对总指挥有意义,别的角色自己派自己)。
    //
    // **为什么从 490 涨到 520(R3 Task 3 的显式裁定)**:这一版要新增
    // 「编排模式(mode)」「参数填充(params)」「串行依赖(depends_on)」三样东西,
    // 490 装不下 —— 压到 490 得把「难度怎么判」「为什么给这个模型」这些
    // **已经在起作用**的规则删掉,那是拿决策质量换字符。
    // 这次腾空间的办法是压句子(开场那句的赘词、「收到:…」整行、
    // 「confidence 是把握」、每条分工的 reason),不是减规则条目。
    // 当前实测 518 字符,余量 2 字符。
    // ⚠ **上限 520 是最后一次抬**:以后只能压不能抬 —— 再抬就把「每一字符都是钱」
    // 的守门抬没了。
    expect(DECISION_PROMPT.length).toBeLessThanOrEqual(520);
  });
});

