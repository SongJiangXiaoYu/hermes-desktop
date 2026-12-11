import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { resetBreakers } from '../../apps/router/src/breaker.js';
import { resetDecisionCache } from '../../apps/router/src/decision.js';

/**
 * 「一次决策输出整个编排」的端到端。
 *
 * 这个用例要证明五件事:
 * 1. 一次决策就给出**整个编排** —— 总指挥 + 若干批量分工,不是一个模型名;
 * 2. 分工不合法时**只丢分工**,总指挥仍然被采纳 —— 两件事分开说
 *    (workersReason 与 fallbackReason 是两个字段);
 * 3. 载荷里给 AI 看的**批量档清单**,与服务器校验分工时用的**池**,
 *    是同一套 id —— 两套对不上,合法的分工会被误判成越权;
 * 4. 决策那一跳**进了账本**(它花 token、它花钱);
 * 5. 没配密钥 / 超额 时,如实说清楚,而不是装作判出来了。
 */

/** 假决策上游:回什么由用例决定。 */
let decisionReply: unknown = {};
/**
 * 假上游回什么状态码。
 *
 * 500 = 那一跳**真的发出去了**,但一个 token 数都没拿到
 * (那一跳可能已经花了钱 —— 那个 0 元是「不知道」,不是「免费」)。
 */
let upstreamStatus = 200;
/**
 * 上游报不报 usage。
 *
 * false = 上游没报 → 用量是按字符数**估的**(界面必须标出来)。
 */
let upstreamReportsUsage = true;
/** 最近一次决策请求的原文 —— 用来查「载荷里给了 AI 什么」。 */
let lastRequestBody = '';
/** 假上游被叫了几次。 */
let hits = 0;

async function startFakeUpstream(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    hits++;
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      lastRequestBody = body;
      if (upstreamStatus !== 200) {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '上游炸了' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(decisionReply) } }],
        // 上游没报 usage → 那一跳的用量是**估的**。
        ...(upstreamReportsUsage ? { usage: { prompt_tokens: 120, completion_tokens: 30 } } : {})
      }));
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
 * 决策载荷(载荷是 user 那条消息的内容)。
 *
 * worker_candidates **可能整块不存在** —— 只有总指挥角色才有它
 * (别的角色不需要分工),所以这里是可选的。
 */
function decisionPayload(): {
  candidates: Array<{ id: string }>;
  worker_candidates?: Array<{ id: string }>;
} {
  const body = JSON.parse(lastRequestBody) as {
    messages: Array<{ role: string; content: string }>;
  };
  return JSON.parse(body.messages[1]?.content ?? '{}') as {
    candidates: Array<{ id: string }>;
    worker_candidates?: Array<{ id: string }>;
  };
}

describe('POST /v1/orchestrate', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: { url: string; close: () => void };
  let token = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-orchestrate-'));
    upstream = await startFakeUpstream();
    process.env.YUEYA_UPSTREAM_BASE_URL = upstream.url;
    // 全局那把 key 归主厂商(minimax):候选池里只有 MiniMax 的两个档。
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '编排', quotaUsd: 5 }).token;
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
    resetBreakers();
    // 决策缓存是模块级的:上一个用例的结论会把下一个用例「命中」掉。
    resetDecisionCache();
    decisionReply = {};
    lastRequestBody = '';
    hits = 0;
    upstreamStatus = 200;
    upstreamReportsUsage = true;
  });

  const orchestrate = async (
    body: unknown,
    tok: string = token
  ): Promise<{ status: number; data: Record<string, unknown>; error: string }> => {
    const res = await fetch(base + '/v1/orchestrate', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tok,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    const parsed = (await res.json()) as {
      ok: boolean;
      data?: Record<string, unknown>;
      error?: string;
    };
    return { status: res.status, data: parsed.data ?? {}, error: parsed.error ?? '' };
  };

  it('没带令牌就 401', async () => {
    const res = await fetch(base + '/v1/orchestrate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '写个脚本' })
    });
    expect(res.status).toBe(401);
  });

  it('一次决策输出整个编排:总指挥 + 3 个分工', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [
        { job: '查三个库的表结构', model: 'minimax-m31-flash', reason: '量大但不难' },
        { job: '整理接口清单', model: 'minimax-m31-flash', reason: '量大但不难' },
        { job: '写出调用示例', model: 'minimax-m31-flash', reason: '量大但不难' }
      ],
      reason: '要改一整套协议',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '把这套协议的三个接口都补上示例' });
    expect(status).toBe(200);
    // 总指挥是 AI 点名的那个
    expect(data['commander']).toBe('minimax-m3');
    expect(data['source']).toBe('ai');
    expect(data['difficulty']).toBe('hard');
    expect(data['confidence']).toBe(0.9);
    expect(data['fallbackReason']).toBe('');
    expect(data['workersReason']).toBe('');
    // 三个分工原样带出来
    const workers = data['workers'] as Array<{ job: string; model: string; reason: string }>;
    expect(workers).toHaveLength(3);
    expect(workers[0]?.job).toBe('查三个库的表结构');
    expect(workers[0]?.model).toBe('minimax-m31-flash');
    // 决策模型 id(不是上游模型名)
    expect(data['decisionModel']).toBe('minimax-m31-flash');
  });

  it('载荷里的批量档清单 == 服务器校验分工用的池(同一套 id)', async () => {
    // 这是最容易出错的地方:两套对不上,AI 点名的模型会被误判成「越权」。
    // 自查办法:**照着载荷里的清单点名**,必须被接受。
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [],
      reason: 'x',
      confidence: 0.9
    };
    await orchestrate({ task: '载荷清单自查' });
    const payload = decisionPayload();
    const poolIds = (payload.worker_candidates ?? []).map((c) => c.id);
    expect(poolIds.length).toBeGreaterThan(0);

    // 照着载荷里的清单点一个 → 必须被采纳(没被误判成越权)
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [{ job: '照着清单点的活', model: poolIds[0]!, reason: 'r' }],
      reason: 'x',
      confidence: 0.9
    };
    const { data } = await orchestrate({ task: '载荷清单自查二' });
    expect(data['workersReason']).toBe('');
    const workers = data['workers'] as Array<{ model: string }>;
    expect(workers).toHaveLength(1);
    expect(workers[0]?.model).toBe(poolIds[0]);
  });

  it('分工点名到批量档之外 → 只丢分工,总指挥仍在', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      // minimax-m3 是旗舰档,不在批量档清单里
      workers: [{ job: '让旗舰去干的活', model: 'minimax-m3', reason: 'r' }],
      reason: 'x',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '越权的分工' });
    expect(status).toBe(200);
    // 分工被丢了
    expect(data['workers']).toEqual([]);
    // 原因说清楚是分工不合法
    expect(data['workersReason']).toBe('ai_invalid_workers');
    // **总指挥仍然被采纳** —— 整轮没有退化
    expect(data['commander']).toBe('minimax-m3');
    expect(data['source']).toBe('ai');
    expect(data['fallbackReason']).toBe('');
  });

  it('分工超过上限 → 丢掉分工并记下超限', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: Array.from({ length: 9 }, (_, i) => ({
        job: '活' + i,
        model: 'minimax-m31-flash',
        reason: 'r'
      })),
      reason: 'x',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '分工太多了' });
    expect(status).toBe(200);
    expect(data['workers']).toEqual([]);
    expect(data['workersReason']).toBe('ai_too_many_workers');
    // 总指挥仍然被采纳
    expect(data['commander']).toBe('minimax-m3');
    expect(data['source']).toBe('ai');
  });

  it('规则兜底选出了总指挥 → known 仍然是 true(降级由 source/fallbackReason 说)', async () => {
    // known 回答的是「这份编排能不能用」,**不是**「是不是 AI 判的」。
    // 规则兜底选出来的总指挥是真实可用的模型 —— 报 known=false 的话,
    // 客户端会把整份编排丢掉,用户付过的那一跳决策 token 就白付了。
    decisionReply = {
      difficulty: 'hard',
      // 池子外的模型 → 整份退回规则兜底
      preferred_model: 'minimax-not-in-pool',
      workers: [{ job: '抄表结构', model: 'minimax-m31-flash', reason: 'r' }],
      reason: '点名一个池子外的模型',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '规则兜底但选出了总指挥' });
    expect(status).toBe(200);
    // 有总指挥 = 这份编排能用
    expect(data['known']).toBe(true);
    expect(String(data['commander'])).not.toBe('');
    // 降级如实说明:来源与原因都在,但不藏进 known
    expect(data['source']).toBe('rule_fallback');
    expect(data['fallbackReason']).toBe('ai_violated_pool');
    // 整轮退回规则兜底 → 没有分工
    expect(data['workers']).toEqual([]);
  });

  it('没有配任何上游密钥 → 仍返 200,如实说这是规则兜底', async () => {
    const prevKey = process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_UPSTREAM_KEY;
    try {
      const { status, data } = await orchestrate({ task: '没有密钥的时候' });
      expect(status).toBe(200);
      expect(data['source']).toBe('rule_fallback');
      expect(String(data['fallbackReason'])).not.toBe('');
      expect(data['workers']).toEqual([]);
      // 规则兜底没有决策模型:那一跳压根没发出去
      expect(data['decisionModel']).toBe('');
      // **一个可用的总指挥都选不出来**(一把密钥都没配 → 候选池是空的)
      // → 这份编排没法用,known=false。
      // 注意与上面那条的区别:那里规则兜底选出了总指挥,known 是 true。
      expect(data['known']).toBe(false);
      expect(data['commander']).toBe('');
      expect(hits).toBe(0);
    } finally {
      process.env.YUEYA_UPSTREAM_KEY = prevKey ?? '';
    }
  });

  it('参数被丢弃 → 响应里带上 paramsReason(降级要如实告知)', async () => {
    // 决策填的参数里越界的那几项**被丢掉了**(不会发给上游)——
    // 客户端必须能知道这件事,不然用户以为那份参数生效了。
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      // temperature 超出允许范围 → 这一项被丢掉
      params: { temperature: 9 },
      workers: [],
      reason: 'x',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '参数越界' });
    expect(status).toBe(200);
    expect(data['paramsReason']).toBe('temperature_out_of_range');
  });

  it('参数都合法 → paramsReason 是空串(没丢就是没丢)', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      params: { temperature: 0.5 },
      workers: [],
      reason: 'x',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '参数合法' });
    expect(status).toBe(200);
    expect(data['paramsReason']).toBe('');
  });

  it('响应带上决策那一跳自己的费用(那一跳是真实的上游调用,账本里有一行)', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [],
      reason: 'x',
      confidence: 0.9
    };
    const { status, data } = await orchestrate({ task: '费用要看得见' });
    expect(status).toBe(200);
    // 决策模型是 priced 的(官网价目核对过)→ 这一跳的钱算得出来
    expect(data['decisionPriced']).toBe(true);
    expect(typeof data['decisionCostUsd']).toBe('number');
    expect(data['decisionCostUsd'] as number).toBeGreaterThan(0);
    // 与账本里那一行是同一笔账 —— 口径只有一份(decisionCost)
    const row = router.db
      .prepare('SELECT cost_usd FROM requests WHERE kind = ?')
      .get('decision') as { cost_usd: number } | undefined;
    expect(row).toBeDefined();
    expect(data['decisionCostUsd']).toBeCloseTo(row!.cost_usd, 12);
    // 用量是上游**实测**的 → 那个数不是「估的」
    expect(data['decisionUsageEstimated']).toBe(false);
    // 拿到了用量 → 金额算得出来,不是「未知」
    expect(data['decisionCostUnknown']).toBe(false);
  });

  it('决策那一跳发出去了但没拿到用量 → 金额未知(那个 0 不是「免费」)', async () => {
    // 上游报 500:那一跳**真的发出去了**(decisionModel 非空),
    // 但一个 token 数都没拿到 —— 它可能已经花了钱。
    upstreamStatus = 500;
    const { status, data } = await orchestrate({ task: '上游炸了' });
    expect(status).toBe(200);
    // 降级如实说明
    expect(data['source']).toBe('rule_fallback');
    expect(data['fallbackReason']).toBe('ai_unreachable');
    // 那一跳真的发出去了(不是「压根没发」)
    expect(String(data['decisionModel'])).not.toBe('');
    // 决策模型的价核对过官网 → 那个 0 **不是「免费」**,是「不知道」
    expect(data['decisionPriced']).toBe(true);
    expect(data['decisionCostUnknown']).toBe(true);
    expect(data['decisionCostUsd']).toBe(0);
    // 用量一个都没拿到 → 也不是「估的」
    expect(data['decisionUsageEstimated']).toBe(false);
  });

  it('上游没报 usage → 那一跳的用量是**估的**,响应里标出来', async () => {
    upstreamReportsUsage = false;
    const { status, data } = await orchestrate({ task: '上游没报 usage' });
    expect(status).toBe(200);
    // 估出来的数照样要报出来 —— 但必须标成「估的」
    expect(data['decisionUsageEstimated']).toBe(true);
    expect(data['decisionCostUsd'] as number).toBeGreaterThan(0);
    // 拿到了(估出来的)用量 → 金额算得出来,不是「未知」
    expect(data['decisionCostUnknown']).toBe(false);
  });

  it('决策那一跳进了账本(它花 token、它花钱)', async () => {
    const before = router.db
      .prepare("SELECT COUNT(*) AS n FROM requests WHERE kind = 'decision'")
      .get() as { n: number };
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [{ job: '记账用的活', model: 'minimax-m31-flash', reason: 'r' }],
      reason: 'x',
      confidence: 0.9
    };
    await orchestrate({ task: '记一笔账' });
    const after = router.db
      .prepare("SELECT COUNT(*) AS n FROM requests WHERE kind = 'decision'")
      .get() as { n: number };
    expect(after.n).toBe(before.n + 1);
    const row = router.db
      .prepare("SELECT cost_usd, role, status, decision FROM requests" +
        " WHERE kind = 'decision' ORDER BY rowid DESC LIMIT 1")
      .get() as { cost_usd: number; role: string; status: string; decision: string } | undefined;
    expect(row).toBeTruthy();
    // 钱也要记上:决策不是免费的
    expect(row!.cost_usd).toBeGreaterThan(0);
    expect(row!.role).toBe('commander');
    expect(row!.status).toBe('ok');
    // 账本里存的那份决策记录带分工
    const saved = JSON.parse(row!.decision) as { workers?: unknown[]; workersReason?: string };
    expect(Array.isArray(saved.workers)).toBe(true);
    expect(saved.workers).toHaveLength(1);
  });

  it('超额 → 402', async () => {
    const poor = createAccount(router.db, { label: '没额度', quotaUsd: 0 }).token;
    const { status, error } = await orchestrate({ task: '超额也要问' }, poor);
    expect(status).toBe(402);
    expect(error).toContain('额度');
  });

  it('批量角色:载荷里没有 worker_candidates,也不产出分工', async () => {
    // 一次 batch 请求本身就是一个已定好的子任务调用 ——
    // 给它一份「再分几段活」的派活计划等于让批量档指挥批量档(自己派自己),
    // 而且一次没派任何活的批量调用,账本与元数据行不该写着「派了 1 个分工」。
    decisionReply = {
      difficulty: 'normal',
      preferred_model: 'minimax-m31-flash',
      // AI 不听话,照样给了分工
      workers: [{ job: '把表结构抄一遍', model: 'minimax-m31-flash', reason: 'r' }],
      reason: 'x',
      confidence: 0.9
    };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({
      role: 'batch',
      messages: [{ role: 'user', content: '把表结构抄一遍' }],
      apiKey: 'k'
    });
    // 服务端兜底:不信 AI 听话,非总指挥一律没有分工
    expect(out.record.workers).toEqual([]);
    expect(out.record.workersReason).toBe('');
    // 发给 AI 的请求体里根本没有 worker_candidates 这一块
    const payload = decisionPayload();
    expect(payload.worker_candidates).toBeUndefined();
  });

  it('总指挥角色:载荷里带 worker_candidates,并且能产出分工', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [{ job: '查三个库的表结构', model: 'minimax-m31-flash', reason: '量大但不难' }],
      reason: 'x',
      confidence: 0.9
    };
    const { decideModel } = await import('../../apps/router/src/decision.js');
    const out = await decideModel({
      role: 'commander',
      messages: [{ role: 'user', content: '把这套协议的三个接口都补上示例' }],
      apiKey: 'k'
    });
    const payload = decisionPayload();
    expect((payload.worker_candidates ?? []).length).toBeGreaterThan(0);
    expect(out.record.workers).toHaveLength(1);
    expect(out.record.workersReason).toBe('');
  });

  it('分工字段太长会被截断(元数据行每次响应都带,不能被撑爆)', async () => {
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [
        { job: 'x'.repeat(300), model: 'minimax-m31-flash', reason: 'y'.repeat(500) }
      ],
      reason: 'x',
      confidence: 0.9
    };
    const { data } = await orchestrate({ task: '超长的分工' });
    const workers = data['workers'] as Array<{ job: string; reason: string }>;
    expect(workers).toHaveLength(1);
    // 长度按**码点**量(与截断实现同一个口径 —— truncateText 用 Array.from 切):
    // 「80 字」说的是字,不是 UTF-16 码元。拿 .length 量的是码元,emoji 夹具下会红。
    expect(Array.from(workers[0]!.job).length).toBeLessThanOrEqual(80);
    expect(Array.from(workers[0]!.reason).length).toBeLessThanOrEqual(200);
    // 截掉了要看得出来,不能静悄悄地少一截
    expect(workers[0]!.job.endsWith('…')).toBe(true);
  });

  it('分工里有 emoji:按码点截断,不把代理对劈开', async () => {
    // 😀 是代理对(2 个 UTF-16 码元 = 1 个码点)。
    // 按码元切会把它劈成两半 —— JSON 里解码出来是一个替换字符(U+FFFD),
    // 元数据行里就会带一个看不见的坏字符。
    const emoji = '😀';
    decisionReply = {
      difficulty: 'hard',
      preferred_model: 'minimax-m3',
      workers: [
        { job: emoji.repeat(120), model: 'minimax-m31-flash', reason: '理由' + emoji.repeat(250) }
      ],
      reason: 'x',
      confidence: 0.9
    };
    const { data } = await orchestrate({ task: '带 emoji 的分工' });
    const workers = data['workers'] as Array<{ job: string; reason: string }>;
    expect(workers).toHaveLength(1);
    // 码点上限:79 个 emoji + 一个省略号 = 80 个码点
    const jobPoints = Array.from(workers[0]!.job);
    expect(jobPoints.length).toBe(80);
    expect(jobPoints[jobPoints.length - 1]).toBe('…');
    // reason 同样:199 个码点 + 一个省略号 = 200 个码点
    const reasonPoints = Array.from(workers[0]!.reason);
    expect(reasonPoints.length).toBe(200);
    expect(reasonPoints[reasonPoints.length - 1]).toBe('…');
    // 没有被劈开的代理对:JSON 往返一遍没有替换字符
    expect(workers[0]!.job).not.toContain('\uFFFD');
    expect(workers[0]!.reason).not.toContain('\uFFFD');
  });
});
