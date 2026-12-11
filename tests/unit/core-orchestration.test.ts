import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { createYueyaAdapter } from '@hermes/core/providers/yueya';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import {
  OrchestrationStore,
  formatPlanBlock,
  type OrchestrationPlan
} from '@hermes/core/agent/orchestration';
import { orchestrateViaRouter } from '@hermes/core/agent/orchestrate';
import type { FileCredentialStore } from '@hermes/core/credentials/store';

/**
 * 编排(客户端这一侧)的单测。
 *
 * 四件要紧的事:
 *   ① 分工表写进系统提示时,要写明「分工是可选的」——
 *      强制总指挥全派出去,会让简单任务也烧掉一串子代理调用;
 *   ② 编排按会话存 —— 多个会话同时跑不能串;
 *   ③ 拿到编排之后**主请求钉住总指挥**:一轮只发一次决策调用;
 *   ④ 拿不到编排 / 钉住失败,都要**如实说出来** ——
 *      静默降级就是把故障咽下去。
 */

/** 内存里的凭据仓库(测试用:不碰用户真实数据目录,也不落盘)。 */
function memCredentials(entries: Record<string, string>): FileCredentialStore {
  const map = new Map(Object.entries(entries));
  return {
    get: (id: string) => map.get(id),
    set: (id: string, key: string) => { map.set(id, key); },
    setMany: (e: Record<string, string>) => {
      for (const [k, v] of Object.entries(e)) map.set(k, v);
    },
    removeMany: (ids: string[]) => { for (const id of ids) map.delete(id); },
    remove: (id: string) => { map.delete(id); },
    isEncrypted: () => false
  } as unknown as FileCredentialStore;
}

/** 一份现成的编排(总指挥 + 两个分工)。 */
const PLAN: OrchestrationPlan = {
  commander: 'minimax-m31-flash',
  workers: [
    { job: '查资料', model: 'glm-5.3-flash', reason: '量大但不难' },
    { job: '写代码', model: 'glm-5.3-flash', reason: '' }
  ],
  reason: '任务可以拆开做',
  difficulty: 'hard',
  source: 'ai',
  workersReason: '',
  fallbackReason: '',
  paramsReason: '',
  decisionCostUsd: 0,
  decisionPriced: false,
  decisionCostUnknown: false,
  decisionUsageEstimated: false
};

/** 建一个会话行(消息表有外键指向它)。 */
function seedSession(db: { prepare(sql: string): { run(...a: unknown[]): unknown } }, id: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run(id, '测试会话', now, now);
}

describe('给总指挥的分工文本块', () => {
  it('写明总指挥是谁、每段活是谁干,并说清分工是可选的', () => {
    const block = formatPlanBlock(PLAN);
    expect(block).toContain('minimax-m31-flash');
    expect(block).toContain('查资料');
    expect(block).toContain('写代码');
    expect(block).toContain('glm-5.3-flash');
    // 这句是硬要求:强制全派出去会让简单任务也烧掉一串子代理调用
    expect(block).toContain('分工是可选的');
    // job 要能原样填回 spawn_subagent 的 job 参数
    expect(block).toContain('job 参数');
  });

  it('没有分工时也说清「分工是可选的」(没有活可派不等于必须派)', () => {
    const block = formatPlanBlock({ ...PLAN, workers: [] });
    expect(block).toContain('minimax-m31-flash');
    expect(block).toContain('分工是可选的');
  });
});

describe('编排仓库(每会话一份)', () => {
  it('A 会话的编排不影响 B 会话', () => {
    const store = new OrchestrationStore();
    store.set('a', PLAN);
    expect(store.get('b')).toBeNull();
    expect(store.get('a')).toEqual(PLAN);
  });

  it('clear 之后取不到(这一轮跑完就没了)', () => {
    const store = new OrchestrationStore();
    store.set('a', PLAN);
    store.clear('a');
    expect(store.get('a')).toBeNull();
  });
});

describe('向调度服务要一份编排', () => {
  it('没配调度服务时 known=false 且不抛错(编排是加分项)', async () => {
    const res = await orchestrateViaRouter(memCredentials({}), {
      messages: [{ role: 'user', content: '你好' }],
      taskId: 't1'
    });
    expect(res.known).toBe(false);
    expect(res.plan).toBeNull();
    expect(res.reason).toContain('没有配置调度服务');
  });

  it('连不上也不抛错', async () => {
    // 端口 1 上没人监听:连不上是常态,不该把用户的这一轮搞挂
    const res = await orchestrateViaRouter(
      memCredentials({ yueya: 'token', 'yueya:baseUrl': 'http://127.0.0.1:1/v1' }),
      { messages: [{ role: 'user', content: '你好' }], taskId: 't1' }
    );
    expect(res.known).toBe(false);
    expect(res.plan).toBeNull();
    expect(res.reason).not.toBe('');
  });
});

/**
 * 假调度服务。
 *
 * /v1/orchestrate → 回编排;
 * /v1/chat/completions → 钉住的那一跳可以安排成**确定性失败**(400/503),
 * 其余时候回一段 SSE。
 */
async function serveFakeRouter(opts: {
  commander: string;
  /** 编排响应里的 data(整个替换) */
  orchestration?: Record<string, unknown>;
  /** 钉住那一跳怎么失败(null = 正常) */
  pinnedFailure?: { status: number; error: string };
  /** 执行那一跳的回答 */
  answer?: string;
}): Promise<{
  url: string;
  close: () => void;
  orchestrateCalls: () => number;
  chatCalls: Array<{ model: string }>;
}> {
  let orchestrateHits = 0;
  const chatCalls: Array<{ model: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      if (req.url?.startsWith('/v1/orchestrate')) {
        orchestrateHits++;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: opts.orchestration ?? {
            known: true,
            difficulty: 'hard',
            commander: opts.commander,
            workers: [{ job: '查资料', model: 'glm-5.3-flash', reason: '量大但不难' }],
            reason: '任务可以拆开做',
            confidence: 0.8,
            source: 'ai',
            fallbackReason: '',
            workersReason: '',
            latencyMs: 12,
            decisionModel: 'glm-5.3-flash'
          }
        }));
        return;
      }
      if (req.url?.startsWith('/v1/chat/completions')) {
        let model = '';
        try { model = String((JSON.parse(body) as { model?: string }).model ?? ''); } catch { /* 忽略 */ }
        chatCalls.push({ model });
        if (opts.pinnedFailure && model === 'yueya/model/' + opts.commander) {
          res.writeHead(opts.pinnedFailure.status, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: opts.pinnedFailure.error }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { content: opts.answer ?? '这一轮的回答。' } }]
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  return {
    // 凭据里存的是带 /v1 的基址(与真实配置一致),客户端要自己剥掉尾部
    url: 'http://127.0.0.1:' + port + '/v1',
    close: () => { server.close(); },
    orchestrateCalls: () => orchestrateHits,
    chatCalls
  };
}

/**
 * 真的走调度服务的适配器(外面套一层,记下每一跳的 model 与 system)。
 *
 * 用真的适配器而不是假的:钉住那一跳的 400/503 是**调度服务**回的,
 * 走真适配器才能验到「错误怎么被透出来」。
 */
function recordingYueya(seen: Array<{ model: string; system: string }>, baseUrl: string) {
  return (cfg: { apiKey: string; baseUrl?: string }) => {
    const inner = createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      // 端点从凭据里来(与 startCore 里注册 provider 的做法一致):
      // 运行时给的 cfg 里只有 id/apiKey/model,没有 baseUrl。
      baseUrl: cfg.baseUrl ?? baseUrl
    });
    return {
      id: inner.id,
      label: inner.label,
      supportsReasoning: inner.supportsReasoning,
      supportsTools: inner.supportsTools,
      listModels: () => inner.listModels(),
      async *stream(req: Parameters<typeof inner.stream>[0]) {
        seen.push({ model: req.model, system: req.system ?? '' });
        yield* inner.stream(req);
      }
    };
  };
}

/**
 * 一条够长的用户消息(≥ LONG_TASK_CHARS):长任务要编排。
 * 不含代码、不含多步序列词 —— 本地算出来的难度是 normal(不是 hard),
 * 免得与调度服务给的难度混在一起,分不清是谁给的。
 */
const LONG_TASK = '请帮我把这份材料整理成一份报告,说明每一部分的结论与依据。'.repeat(30);

describe('主请求钉住总指挥(一轮只发一次决策调用)', () => {
  it('编排到手后主请求用 yueya/model/<总指挥>,并把分工表拼进系统提示', async () => {
    const events: Array<Record<string, unknown>> = [];
    const router = await serveFakeRouter({ commander: 'minimax-m31-flash' });
    const seen: Array<{ model: string; system: string }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'hermes-orch-'));
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', recordingYueya(seen, router.url) as never);
    const orchestration = new OrchestrationStore();
    const runner = new AgentRunner({
      db, bus, providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url }),
      orchestration
    });

    const sessionId = 's-orch';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    // ① 主请求钉住总指挥 —— 执行跳不再触发决策跳
    expect(seen[0]!.model).toBe('yueya/model/minimax-m31-flash');
    // ② 分工表进了系统提示,并写明「分工是可选的」
    expect(seen[0]!.system).toContain('查资料');
    expect(seen[0]!.system).toContain('分工是可选的');
    // ③ 编排事件带着**调度服务给的**难度(权威值)
    const orch = events.find((e) => e['kind'] === 'orchestration');
    expect(orch).toBeTruthy();
    expect(orch!['known']).toBe(true);
    expect(orch!['difficulty']).toBe('hard');
    expect(orch!['commander']).toBe('minimax-m31-flash');
    // ④ 编排只问了一次(这一轮只发一次决策调用)
    expect(router.orchestrateCalls()).toBe(1);
    // ⑤ 这一轮跑完编排清掉;runner 手里留着难度(验收门控要用)
    expect(orchestration.get(sessionId)).toBeNull();
    expect(runner.lastOrchestration(sessionId)?.difficulty).toBe('hard');

    closeDatabase(db);
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('拿不到编排时:事件带 known=false 与原因,主请求照常发 yueya/auto', async () => {
    const events: Array<Record<string, unknown>> = [];
    const router = await serveFakeRouter({
      commander: 'minimax-m31-flash',
      orchestration: {
        known: false,
        difficulty: '',
        commander: '',
        workers: [],
        reason: '没选出总指挥',
        source: 'rule_fallback',
        fallbackReason: 'no_decision_model',
        workersReason: ''
      }
    });
    const seen: Array<{ model: string; system: string }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'hermes-orch2-'));
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', recordingYueya(seen, router.url) as never);
    const runner = new AgentRunner({
      db, bus, providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url })
    });

    const sessionId = 's-orch2';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    // 没编排 → 主请求照今天的样子发 yueya/auto,系统提示里也没有分工表
    expect(seen[0]!.model).toBe('yueya/auto');
    expect(seen[0]!.system).not.toContain('分工是可选的');
    expect(runner.lastOrchestration(sessionId)).toBeNull();
    // **但原因必须说出来**:静默降级等于把「调度服务配错」咽下去
    const orch = events.find((e) => e['kind'] === 'orchestration');
    expect(orch).toBeTruthy();
    expect(orch!['known']).toBe(false);
    expect(orch!['reason']).toBe('no_decision_model');

    closeDatabase(db);
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('每一轮都有编排事件(状态栏不许显示过期一轮的编排)', () => {
  it('门控没命中(简单短问答)时:发 known=false、needed=false 的事件', async () => {
    const events: Array<Record<string, unknown>> = [];
    const router = await serveFakeRouter({ commander: 'minimax-m31-flash' });
    const seen: Array<{ model: string; system: string }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'hermes-orch6-'));
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', recordingYueya(seen, router.url) as never);
    const runner = new AgentRunner({
      db, bus, providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url })
    });

    const sessionId = 's-orch6';
    seedSession(db, sessionId);
    // 简单的一问一答:门控不命中(难度 easy、也不长)
    appendMessage(db, { sessionId, role: 'user', content: '你好' });

    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    // 事件照样发:界面据此把上一轮的编排清掉
    const orch = events.find((e) => e['kind'] === 'orchestration');
    expect(orch).toBeTruthy();
    expect(orch!['known']).toBe(false);
    expect(orch!['needed']).toBe(false);
    expect(String(orch!['reason'])).toContain('不需要编排');
    // 这一轮压根没问调度服务
    expect(router.orchestrateCalls()).toBe(0);

    closeDatabase(db);
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('钉住那一跳本轮内不会变好:不重试 → 说清楚 → 换一条路', () => {
  it('503(没配密钥)时:有 warning、退回 auto 后出了答案、warning 先于答案', async () => {
    const events: Array<Record<string, unknown>> = [];
    const router = await serveFakeRouter({
      commander: 'minimax-m31-flash',
      pinnedFailure: {
        status: 503,
        error: '钉住的模型 minimax-m31-flash 所在的厂商(minimax)没配密钥'
      },
      answer: '自动选型给出的回答。'
    });
    const seen: Array<{ model: string; system: string }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'hermes-orch3-'));
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', recordingYueya(seen, router.url) as never);
    const runner = new AgentRunner({
      db, bus, providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url })
    });

    const sessionId = 's-orch3';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    // ① 钉住那一跳**没有重试**(确定性失败):一共只发了两跳 —— 钉住 + 退回
    expect(seen.length).toBe(2);
    expect(seen[0]!.model).toBe('yueya/model/minimax-m31-flash');
    expect(seen[1]!.model).toBe('yueya/auto');
    // ② 有一条人话 warning:模型 id + 具体原因 + 「本轮改用自动选型」
    const warning = events.find((e) =>
      e['kind'] === 'warning' && String(e['message']).includes('本轮改用自动选型'));
    expect(warning).toBeTruthy();
    expect(String(warning!['message'])).toContain('minimax-m31-flash');
    expect(String(warning!['message'])).toContain('没配密钥');
    // ③ 退回之后这一轮**出了答案**
    const answer = events.find((e) =>
      e['kind'] === 'text_delta' && String(e['delta']).includes('自动选型给出的回答'));
    expect(answer).toBeTruthy();
    // ④ **warning 必须先于答案** —— 不许静默换模型
    const warnIdx = events.indexOf(warning!);
    const ansIdx = events.indexOf(answer!);
    expect(warnIdx).toBeGreaterThanOrEqual(0);
    expect(ansIdx).toBeGreaterThan(warnIdx);
    // ⑤ 退回时系统提示里那句「总指挥:用 <模型 id> 统筹全局」必须改成如实的话
    expect(seen[1]!.system).toContain('本轮总指挥由自动选型决定');
    expect(seen[1]!.system).not.toContain('总指挥:用 minimax-m31-flash 统筹全局');
    // 分工表还在(分工的模型是各自独立的,总指挥不可用不代表它们都不可用)
    expect(seen[1]!.system).toContain('查资料');

    closeDatabase(db);
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('配了别的备用上游时:说「备用模型」而不是「自动选型」,答案确实来自那个备用', async () => {
    const events: Array<Record<string, unknown>> = [];
    const router = await serveFakeRouter({
      commander: 'minimax-m31-flash',
      pinnedFailure: {
        status: 503,
        error: '钉住的模型 minimax-m31-flash 所在的厂商(minimax)没配密钥'
      },
      answer: '自动选型给出的回答。'
    });
    const seenYueya: Array<{ model: string; system: string }> = [];
    const seenFallback: Array<{ model: string; system: string }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'hermes-orch5-'));
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', recordingYueya(seenYueya, router.url) as never);
    // 用户配的备用模型服务(不是调度服务)
    providers.register('minimax', () => ({
      id: 'minimax',
      label: 'MiniMax',
      supportsReasoning: false,
      supportsTools: true,
      listModels: async () => [],
      stream: async function* (req: { model: string; system?: string }) {
        seenFallback.push({ model: req.model, system: req.system ?? '' });
        yield { kind: 'text_delta', text: '备用的回答。' };
        yield { kind: 'done', stopReason: 'end_turn' };
      }
    }) as never);
    const runner = new AgentRunner({
      db, bus, providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url })
    });

    const sessionId = 's-orch5';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' },
      fallback: { id: 'minimax', apiKey: 'k2', model: 'MiniMax-M3' }
    });

    // ① 下一跳是**用户配的备用**,不是自动选型
    expect(seenFallback.length).toBe(1);
    expect(seenFallback[0]!.model).toBe('MiniMax-M3');
    // auto 没有跑(备用成功了就不该再动它)
    expect(events.some((e) =>
      e['kind'] === 'text_delta' && String(e['delta']).includes('自动选型给出的回答'))).toBe(false);
    // ② warning 说「备用模型」,**不是**「自动选型」
    const warning = events.find((e) =>
      e['kind'] === 'warning' && String(e['message']).includes('改用'));
    expect(warning).toBeTruthy();
    expect(String(warning!['message'])).toContain('本轮改用备用模型 MiniMax-M3');
    expect(String(warning!['message'])).not.toContain('自动选型');
    // ③ 系统提示与之一致(不能一个说备用、另一个说自动选型)
    expect(seenFallback[0]!.system).toContain('本轮总指挥用备用模型 MiniMax-M3');
    expect(seenFallback[0]!.system).not.toContain('本轮总指挥由自动选型决定');
    // ④ 答案确实来自那个备用模型
    const answer = events.find((e) =>
      e['kind'] === 'text_delta' && String(e['delta']).includes('备用的回答'));
    expect(answer).toBeTruthy();

    closeDatabase(db);
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('400(模型已停用)时同样退回,并说清楚是哪个模型', async () => {
    const events: Array<Record<string, unknown>> = [];
    const router = await serveFakeRouter({
      commander: 'minimax-m31-flash',
      pinnedFailure: {
        status: 400,
        error: '钉住的模型不存在或已停用:minimax-m31-flash'
      },
      answer: '退回之后的回答。'
    });
    const seen: Array<{ model: string; system: string }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'hermes-orch4-'));
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', recordingYueya(seen, router.url) as never);
    const runner = new AgentRunner({
      db, bus, providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url })
    });

    const sessionId = 's-orch4';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    expect(seen.length).toBe(2);
    expect(seen[1]!.model).toBe('yueya/auto');
    const warning = events.find((e) =>
      e['kind'] === 'warning' && String(e['message']).includes('本轮改用自动选型'));
    expect(warning).toBeTruthy();
    expect(String(warning!['message'])).toContain('钉住的模型不存在或已停用');
    expect(String(warning!['message'])).toContain('minimax-m31-flash');
    const answer = events.find((e) =>
      e['kind'] === 'text_delta' && String(e['delta']).includes('退回之后的回答'));
    expect(answer).toBeTruthy();

    closeDatabase(db);
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
