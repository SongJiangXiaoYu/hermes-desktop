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
import type { FileCredentialStore } from '@hermes/core/credentials/store';

/**
 * R2 最终修复波:整分支复核挑出来的五条 Important。
 *
 * 这里盯的是**整条链路**上的口径 —— 每条都能单独测,但合起来才看得出来:
 *   ① 技能自生成那一跳**不再发决策跳**,也不再挡住收尾;
 *   ② 钉住失败(不管是哪一类)都按**实际落点**继续,文案不许说假话;
 *   ③ 子代理那一跳的开销**回到界面**(钱进了账本,界面得看得见);
 *   ④ 难度口径三处一致(门控用本地难度,界面显示编排那一轮的难度);
 *   ⑤ 执行跳与验收跳**带同一个任务 id**(同一轮的钱要能按任务查到一起)。
 *
 * 测试**不写进用户真实数据目录**:每个用例都用 mkdtempSync 的隔离目录。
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

/** 建一个会话行(消息表有外键指向它)。 */
function seedSession(db: { prepare(sql: string): { run(...a: unknown[]): unknown } }, id: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run(id, '测试会话', now, now);
}

/** 一条够长的用户消息(≥ LONG_TASK_CHARS):长任务要编排、也要验收。 */
const LONG_TASK = '请帮我把这份材料整理成一份报告,说明每一部分的结论与依据。'.repeat(30);

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** SSE 一段 */
function sse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * 假调度服务。
 *
 * 记下**每一个请求**(路径 / 请求头 / 请求体)—— 任务 id 有没有带上、
 * 那一跳用的哪个模型,全靠它验。
 */
async function serveFakeRouter(opts: {
  commander?: string;
  /** 钉住的那一跳怎么失败(null = 正常) */
  pinnedFailure?: { status: number; error: string };
  /** 前 N 次执行请求返回工具调用 */
  toolRounds?: number;
  /** 元数据行里的模型(与总指挥故意不同 → 看得出走的是哪条路) */
  metaModel?: string;
  /** 技能自生成那一跳挂住不返回(用来验「不挡收尾」) */
  hangSkillDraft?: boolean;
}): Promise<{
  url: string;
  requests: Recorded[];
  /** 把挂住的那一跳放行(收尾用) */
  release: () => void;
  close: () => void;
}> {
  const commander = opts.commander ?? 'minimax-m31-flash';
  const requests: Recorded[] = [];
  const pending: http.ServerResponse[] = [];
  let chatHits = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') h[k] = v;
      }
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* 忽略 */ }
      requests.push({ url: req.url ?? '', headers: h, body: parsed });

      if (req.url?.startsWith('/v1/orchestrate')) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            known: true,
            difficulty: 'hard',
            commander,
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

      if (req.url?.startsWith('/v1/verify')) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            known: true,
            passed: true,
            issues: [],
            summary: '都满足了',
            reason: '',
            model: 'glm-5.3-flash',
            costUsd: 0.00002,
            priced: true
          }
        }));
        return;
      }

      if (req.url?.startsWith('/v1/chat/completions')) {
        const model = String(parsed['model'] ?? '');
        // 技能自生成那一跳:没有工具声明,消息是「你刚完成了一次多步任务」
        const isSkillDraft = JSON.stringify(parsed['messages'] ?? '').includes('你刚完成了一次多步任务');
        if (isSkillDraft) {
          if (opts.hangSkillDraft) {
            pending.push(res);
            return; // 挂住:这一跳永远不回来
          }
          sse(res, [{
            choices: [{ index: 0, delta: { content: '---\nname: 生成的技能\ndescription: 测试\n---\n正文' } }]
          }]);
          return;
        }
        if (opts.pinnedFailure && model === 'yueya/model/' + commander) {
          res.writeHead(opts.pinnedFailure.status, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: opts.pinnedFailure.error }));
          return;
        }
        chatHits++;
        if (opts.toolRounds && chatHits <= opts.toolRounds) {
          const tool = chatHits % 2 === 1 ? 'demo_a' : 'demo_b';
          sse(res, [
            {
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: 'call-' + chatHits,
                    function: { name: tool, arguments: '{}' }
                  }]
                }
              }]
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
          ]);
          return;
        }
        // 最后一跳:回答 + 调度元数据行
        sse(res, [{
          choices: [{ index: 0, delta: { content: '这一轮的回答。' }, finish_reason: 'stop' }],
          xueya: {
            request_id: 'req-main',
            provider: 'minimax',
            model: opts.metaModel ?? 'glm-5.3-flash',
            tier: 'commander',
            cost_usd: 0.00002,
            priced: true,
            usage_estimated: false,
            difficulty: 'hard',
            decision_source: 'pinned',
            decision_model: '',
            decision_preferred: '',
            decision_reason: '',
            decision_confidence: 0,
            decision_latency_ms: 0,
            decision_workers: '[]',
            decision_workers_reason: '',
            decision_params_reason: ''
          }
        }]);
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  return {
    url: 'http://127.0.0.1:' + port + '/v1',
    requests,
    release: () => {
      for (const res of pending.splice(0)) {
        try { res.end(); } catch { /* 已经断了 */ }
      }
    },
    close: () => { server.close(); }
  };
}

/**
 * 建一个跑起来的 runner。
 *
 * 真的走调度服务的适配器(外面套一层,记下每一跳的 model)。
 * 用真适配器才验得到「错误怎么被透出来」「元数据行怎么变成 route_info」。
 */
function makeRunner(routerUrl: string, opts?: { tools?: ToolRegistry }) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-r2fix-'));
  const db = openDatabase(join(dir, 'a.db'));
  const events: Array<Record<string, unknown>> = [];
  const bus = new EventBus();
  bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
  const seen: Array<{ model: string; headers?: Record<string, string> }> = [];
  const providers = new ProviderRegistry();
  providers.register('yueya', (cfg: { apiKey: string; baseUrl?: string }) => {
    const inner = createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? routerUrl
    });
    return {
      id: inner.id,
      label: inner.label,
      supportsReasoning: inner.supportsReasoning,
      supportsTools: inner.supportsTools,
      listModels: () => inner.listModels(),
      async *stream(req: Parameters<typeof inner.stream>[0]) {
        seen.push({ model: req.model, headers: req.headers });
        yield* inner.stream(req);
      }
    };
  });
  const runner = new AgentRunner({
    db,
    bus,
    providers,
    tools: opts?.tools ?? new ToolRegistry(),
    approvals: new ApprovalManager(bus),
    workspaceRoot: dir,
    notesDir: dir,
    skillsDir: dir,
    credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': routerUrl })
  });
  return {
    runner,
    events,
    seen,
    dir,
    db,
    cleanup: () => {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 两个「安全档」的工具:技能自生成的触发条件要 ≥3 次调用、≥2 种类型。 */
function demoTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    name: 'demo_a',
    description: '演示工具 A',
    inputSchema: {},
    defaultTier: 'safe',
    execute: async () => ({ ok: true, output: 'A 干完了' })
  });
  tools.register({
    name: 'demo_b',
    description: '演示工具 B',
    inputSchema: {},
    defaultTier: 'safe',
    execute: async () => ({ ok: true, output: 'B 干完了' })
  });
  return tools;
}

describe('任务 id:同一轮的钱要能按任务查到一起', () => {
  it('编排跳、执行跳、验收跳带的是同一个 task id', async () => {
    const router = await serveFakeRouter({ commander: 'minimax-m31-flash' });
    const h = makeRunner(router.url);
    const sessionId = 's-taskid';
    seedSession(h.db, sessionId);
    appendMessage(h.db, { sessionId, role: 'user', content: LONG_TASK });

    await h.runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    const taskIds = router.requests.map((r) => r.headers['x-yueya-task-id']);
    // 三种请求都要带,而且带的是同一个 id
    expect(taskIds.length).toBeGreaterThanOrEqual(3);
    expect(new Set(taskIds).size).toBe(1);
    expect(taskIds[0]).toBe(sessionId);
    // 编排跳 / 执行跳 / 验收跳都真的发了
    expect(router.requests.some((r) => r.url.includes('/v1/orchestrate'))).toBe(true);
    expect(router.requests.some((r) => r.url.includes('/v1/chat/completions'))).toBe(true);
    expect(router.requests.some((r) => r.url.includes('/v1/verify'))).toBe(true);

    router.release();
    router.close();
    h.cleanup();
  });
});

describe('钉住那一跳失败:两类失败同一套策略,文案不许说假话', () => {
  it('401(非确定性失败)也退回自动选型,并说清改用哪一个', async () => {
    const router = await serveFakeRouter({
      commander: 'minimax-m31-flash',
      pinnedFailure: { status: 401, error: '令牌不对' }
    });
    const h = makeRunner(router.url);
    const sessionId = 's-401';
    seedSession(h.db, sessionId);
    appendMessage(h.db, { sessionId, role: 'user', content: LONG_TASK });

    await h.runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    // ① 说清了改用哪一个:「本轮改用自动选型」
    const warning = h.events.find((e) =>
      e['kind'] === 'warning' && String(e['message']).includes('本轮改用'));
    expect(warning).toBeTruthy();
    expect(String(warning!['message'])).toContain('minimax-m31-flash');
    expect(String(warning!['message'])).toContain('令牌不对');
    // ② **不许出现那句假话** —— 用户其实配了备用路径
    expect(h.events.some((e) =>
      e['kind'] === 'warning' && String(e['message']).includes('本轮没有可用的下一跳'))).toBe(false);
    // ③ 这一轮**继续跑完了**:退回自动选型那一跳真的发了
    expect(h.seen.some((s) => s.model === 'yueya/auto')).toBe(true);
    const answer = h.events.find((e) =>
      e['kind'] === 'text_delta' && String(e['delta']).includes('这一轮的回答'));
    expect(answer).toBeTruthy();

    router.release();
    router.close();
    h.cleanup();
  });
});

describe('技能自生成:不再发决策跳,也不再挡住收尾', () => {
  it('用钉住形式(不发决策跳),并且那一跳挂住时这一轮照样收尾', async () => {
    const router = await serveFakeRouter({
      commander: 'minimax-m31-flash',
      toolRounds: 3,
      // 元数据里的模型与总指挥不同 → 看得出走的是「这一轮真正用的那个模型」那条路
      metaModel: 'glm-5.3-flash',
      hangSkillDraft: true
    });
    const h = makeRunner(router.url, { tools: demoTools() });
    const sessionId = 's-skill';
    seedSession(h.db, sessionId);
    appendMessage(h.db, { sessionId, role: 'user', content: LONG_TASK });

    // 技能那一跳挂住了 —— 这一轮**照样要收尾**
    await h.runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
    });

    // ① 这一轮发完了(done 事件到了)
    expect(h.events.some((e) => e['kind'] === 'done')).toBe(true);
    expect(h.events.some((e) => e['kind'] === 'verification')).toBe(true);

    // ② 技能自生成那一跳确实发出去了(等它到服务器)
    await new Promise((r) => setTimeout(r, 80));
    const skillReq = router.requests.find((r) =>
      JSON.stringify(r.body).includes('你刚完成了一次多步任务'));
    expect(skillReq).toBeTruthy();

    // ③ **绝不能用角色形式** —— 那是又一次决策跳
    expect(String(skillReq!.body['model'])).not.toBe('yueya/auto');
    // ④ 用的是「这一轮真正用的那个模型」的钉住形式
    expect(String(skillReq!.body['model'])).toBe('yueya/model/glm-5.3-flash');
    // ⑤ 整轮里没有任何一次请求用了角色形式
    expect(h.seen.some((s) => s.model === 'yueya/auto')).toBe(false);

    router.release();
    router.close();
    h.cleanup();
  });
});
