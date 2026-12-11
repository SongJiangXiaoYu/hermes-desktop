import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { SubagentRunner } from '@hermes/core/agent/subagent';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { createSubagentTool } from '@hermes/core/tools/builtin/subagent';
import {
  OrchestrationStore,
  type OrchestrationPlan
} from '@hermes/core/agent/orchestration';
import type { FileCredentialStore } from '@hermes/core/credentials/store';

/**
 * 子代理按编排的分工选模型。
 *
 * 最要紧的两条:
 *   ① 命中分工 → 用分工里的模型,而且**走调度服务**(花费进账本、也受熔断管);
 *   ② 没命中 → 按默认模型执行,并且**在输出里说清楚降级了**。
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

const PLAN: OrchestrationPlan = {
  commander: 'minimax-m31-flash',
  workers: [{ job: '查资料', model: 'glm-5.3-flash', reason: '量大但不难' }],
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

/**
 * 串行的一份编排:第二步的输入来自第一步的结论。
 *
 * dependsOn 指的是**上游那一步的 job 原文**。
 */
const SERIAL_PLAN: OrchestrationPlan = {
  commander: 'minimax-m31-flash',
  workers: [
    { job: '查资料', model: 'glm-5.3-flash', reason: '量大但不难' },
    { job: '写代码', model: 'glm-5.3-flash', reason: '', dependsOn: '查资料' }
  ],
  reason: '先查后写',
  difficulty: 'hard',
  source: 'ai',
  workersReason: '',
  fallbackReason: '',
  paramsReason: '',
  decisionCostUsd: 0,
  decisionPriced: false,
  decisionCostUnknown: false,
  decisionUsageEstimated: false,
  mode: 'serial'
};

/**
 * 同一份分工,但**不是串行**(没写 mode → 按分工数推成并行)。
 *
 * 依赖还在,但并行时它不成立 —— 工具输出里不该出现那句依赖。
 */
const PARALLEL_PLAN: OrchestrationPlan = {
  commander: 'minimax-m31-flash',
  workers: [
    { job: '查资料', model: 'glm-5.3-flash', reason: '量大但不难' },
    { job: '写代码', model: 'glm-5.3-flash', reason: '', dependsOn: '查资料' }
  ],
  reason: '两件活互不相关',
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

/** 记下每一次取适配器的 provider id 与参数。 */
class RegistryStub {
  readonly calls: Array<{ id: string; model?: string }> = [];
  constructor(
    private readonly adapter: unknown,
    /** 注册表里**注册过**的 provider id。没注册过的 get() 会像真注册表那样报错。 */
    private readonly registered: string[] = []
  ) {}
  get(id: string, cfg: { id: string; apiKey: string; model?: string }): unknown {
    this.calls.push({ id, model: cfg.model });
    if (!this.registered.includes(id)) {
      throw new Error('未注册的 provider: ' + id);
    }
    return this.adapter;
  }
  list(): string[] { return [...this.registered]; }
  has(id: string): boolean { return this.registered.includes(id); }
}

/** 假适配器:记下这一跳用的模型。 */
function fakeAdapter(seen: { model: string }) {
  return {
    id: 'fake',
    label: 'fake',
    supportsReasoning: false,
    supportsTools: true,
    listModels: async () => [],
    stream: async function* (req: { model: string }) {
      seen.model = req.model;
      yield { kind: 'text_delta', text: '子代理的结论:端口在 8080' };
      yield { kind: 'done', stopReason: 'end_turn' };
    }
  };
}

describe('spawn_subagent 按编排的分工选模型', () => {
  it('命中 job 时用编排里的模型,并且走调度服务(provider=yueya)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-subplan-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const seen = { model: '' };
    const registry = new RegistryStub(fakeAdapter(seen), ['yueya']);

    const orchestration = new OrchestrationStore();
    orchestration.set('s1', PLAN);

    const subagents = new SubagentRunner({
      db, bus,
      providers: registry as never,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents, orchestration });

    const r = await tool.execute(
      { name: '查资料的', role: '你是调研助手', task: '查一下端口', job: '查资料' },
      { workspaceRoot: dir, outputLimit: 65536, sessionId: 's1' }
    );

    expect(r.ok).toBe(true);
    expect(r.output).toContain('端口在 8080');
    // 走调度服务,模型是钉住的分工模型
    expect(registry.calls[0]!.id).toBe('yueya');
    expect(registry.calls[0]!.model).toBe('yueya/model/glm-5.3-flash');
    expect(seen.model).toBe('yueya/model/glm-5.3-flash');
    // 命中了分工就不用说降级的话
    expect(r.output).not.toContain('按默认模型执行');

    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('没传 job 时按默认模型执行,并在输出里说清楚降级了', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-subplan2-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const seen = { model: '' };
    const registry = new RegistryStub(fakeAdapter(seen), ['minimax']);

    const orchestration = new OrchestrationStore();
    orchestration.set('s1', PLAN);

    const subagents = new SubagentRunner({
      db, bus,
      providers: registry as never,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents, orchestration });

    const r = await tool.execute(
      { name: '随便派一个', role: '你是助手', task: '干点活' },
      { workspaceRoot: dir, outputLimit: 65536, sessionId: 's1' }
    );

    expect(r.ok).toBe(true);
    // 默认行为:provider minimax、model MiniMax-M3.1-Flash
    expect(registry.calls[0]!.id).toBe('minimax');
    expect(seen.model).toBe('MiniMax-M3.1-Flash');
    // 降级要如实告知
    expect(r.output).toContain('按默认模型执行');

    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('job 对不上分工时也按默认模型执行(不猜、不硬塞)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-subplan3-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const seen = { model: '' };
    const registry = new RegistryStub(fakeAdapter(seen), ['minimax']);

    const orchestration = new OrchestrationStore();
    orchestration.set('s1', PLAN);

    const subagents = new SubagentRunner({
      db, bus,
      providers: registry as never,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents, orchestration });

    const r = await tool.execute(
      { name: '对不上', role: '你是助手', task: '干点活', job: '不存在的分工' },
      { workspaceRoot: dir, outputLimit: 65536, sessionId: 's1' }
    );

    expect(r.ok).toBe(true);
    expect(seen.model).toBe('MiniMax-M3.1-Flash');
    expect(r.output).toContain('按默认模型执行');

    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('串行编排:工具输出里带出「这一步的输入来自哪一步」', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-subplan5-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const seen = { model: '' };
    const registry = new RegistryStub(fakeAdapter(seen), ['yueya']);

    const orchestration = new OrchestrationStore();
    orchestration.set('s1', SERIAL_PLAN);

    const subagents = new SubagentRunner({
      db, bus,
      providers: registry as never,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents, orchestration });

    const r = await tool.execute(
      { name: '写代码的', role: '你是工程师', task: '写代码', job: '写代码' },
      { workspaceRoot: dir, outputLimit: 65536, sessionId: 's1' }
    );

    expect(r.ok).toBe(true);
    // 串行的依赖要**说在工具输出里**(裁定:这一步的输入来自上游那一步的结论)
    expect(r.output).toContain('这一步的输入来自 查资料 的结论');
    // 结论本身照常带回来
    expect(r.output).toContain('端口在 8080');

    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('并行编排不说依赖(说了就是编的)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-subplan6-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const seen = { model: '' };
    const registry = new RegistryStub(fakeAdapter(seen), ['yueya']);

    const orchestration = new OrchestrationStore();
    orchestration.set('s1', PARALLEL_PLAN);

    const subagents = new SubagentRunner({
      db, bus,
      providers: registry as never,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents, orchestration });

    const r = await tool.execute(
      { name: '写代码的', role: '你是工程师', task: '写代码', job: '写代码' },
      { workspaceRoot: dir, outputLimit: 65536, sessionId: 's1' }
    );

    expect(r.ok).toBe(true);
    expect(r.output).not.toContain('这一步的输入来自');

    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('调度服务没注册过时现造一个适配器 —— 子代理照样走调度服务', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-subplan4-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();

    // 假调度服务:收 /chat/completions
    const got: Array<{ model: string; auth: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += String(c); });
      req.on('end', () => {
        let model = '';
        try { model = String((JSON.parse(body) as { model?: string }).model ?? ''); } catch { /* 忽略 */ }
        got.push({ model, auth: String(req.headers.authorization ?? '') });
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { content: '调度服务那边的结论' } }]
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
    const port = (server.address() as { port: number }).port;

    // 注册表里**没有** yueya:get() 会像真注册表那样报错
    const registry = new RegistryStub(fakeAdapter({ model: '' }), []);

    const orchestration = new OrchestrationStore();
    orchestration.set('s1', PLAN);

    const subagents = new SubagentRunner({
      db, bus,
      providers: registry as never,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      credentials: memCredentials({
        yueya: 'tok-123',
        'yueya:baseUrl': 'http://127.0.0.1:' + port + '/v1'
      }),
      workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents, orchestration });

    const r = await tool.execute(
      { name: '查资料的', role: '你是调研助手', task: '查一下端口', job: '查资料' },
      { workspaceRoot: dir, outputLimit: 65536, sessionId: 's1' }
    );

    expect(r.ok).toBe(true);
    expect(r.output).toContain('调度服务那边的结论');
    // 这一跳真的打到了调度服务,而且用的是钉住的分工模型
    expect(got.length).toBe(1);
    expect(got[0]!.model).toBe('yueya/model/glm-5.3-flash');
    expect(got[0]!.auth).toBe('Bearer tok-123');

    closeDatabase(db);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
