import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';
import { SubagentRunner } from '@hermes/core/agent/subagent';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { EventBus } from '@hermes/core/server/events';

interface FakeEvent { kind: string; [k: string]: unknown }

function fakeAdapter(opts: {
  onStream?: (req: unknown) => void;
  text?: string;
}) {
  return {
    id: 'fake',
    label: 'fake',
    supportsReasoning: false,
    supportsTools: true,
    listModels: async () => [],
    stream: async function* (req: unknown) {
      opts.onStream?.(req);
      yield { kind: 'text_delta', text: opts.text ?? '这是子代理的最终结论。' };
      yield { kind: 'done', stopReason: 'end_turn' };
    }
  };
}

let db: DatabaseSync;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-sub-'));
  db = openDatabase(join(dir, 'sub.db'));
});

afterEach(() => {
  closeDatabase(db);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

function makeRunner(adapter: unknown, tools = new ToolRegistry()) {
  const bus = new EventBus();
  const events: FakeEvent[] = [];
  bus.subscribe((e) => { events.push(e.event as never); });
  const registry = new ProviderRegistryStub(adapter);
  const runner = new SubagentRunner({
    db,
    bus,
    providers: registry as never,
    tools,
    approvals: new ApprovalManager(bus),
    workspaceRoot: dir
  });
  return { runner, events, tools };
}

class ProviderRegistryStub {
  constructor(private adapter: unknown) {}
  get() { return this.adapter; }
  list() { return ['fake']; }
  has() { return true; }
}

describe('子代理(规格 §3.6)', () => {
  it('只回传结论,不把过程带回去', async () => {
    const { runner } = makeRunner(fakeAdapter({ text: '结论:端口在 8080' }));
    const r = await runner.run({
      id: 'sa1', name: '排查', role: '你是排查助手'
    }, '端口是多少?');
    expect(r.ok).toBe(true);
    expect(r.conclusion).toBe('结论:端口在 8080');
    // 只回传结论:结果里不带子代理的对话过程与工具流水
    expect('messages' in r).toBe(false);
    expect('toolCalls' in r).toBe(false);
    expect('history' in r).toBe(false);
  });

  it('子代理上下文是独立的:只带自己的角色与任务', async () => {
    let seen: any = null;
    const { runner } = makeRunner(fakeAdapter({
      onStream: (req) => { seen = req; }
    }));
    await runner.run({ id: 'sa2', name: '独立', role: '你是独立上下文' }, '只做这一件事');
    expect(seen.messages.length).toBe(1);
    expect(seen.messages[0].role).toBe('user');
    expect(seen.messages[0].content).toBe('只做这一件事');
    expect(seen.system).toContain('你是独立上下文');
  });

  it('收紧权限集:不在授权范围内的工具被拒绝且不执行', async () => {
    const executed: string[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: 'danger_tool', description: '危险工具', inputSchema: {},
      defaultTier: 'safe',
      execute: async () => { executed.push('danger_tool'); return { ok: true, output: '不该执行' }; }
    });
    let round = 0;
    const seenMessages: any[] = [];
    const adapter = {
      id: 'fake', label: 'fake', supportsReasoning: false, supportsTools: true,
      listModels: async () => [],
      stream: async function* (req: any) {
        round++;
        if (round === 1) {
          yield { kind: 'tool_call_end', id: 't1', name: 'danger_tool', input: {} };
          yield { kind: 'done', stopReason: 'tool_use' };
        } else {
          seenMessages.push(req.messages);
          yield { kind: 'text_delta', text: '好的,我不越权' };
          yield { kind: 'done', stopReason: 'end_turn' };
        }
      }
    };
    const { runner } = makeRunner(adapter, tools);
    const r = await runner.run({
      id: 'sa3', name: '只读', role: '只读', allowedTools: ['read_file']
    }, '跑一下危险工具');
    expect(executed).toEqual([]);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(seenMessages)).toContain('不在本代理的授权范围内');
  });

  it('并发上限 4', async () => {
    let peak = 0;
    let current = 0;
    const adapter = {
      id: 'fake', label: 'fake', supportsReasoning: false, supportsTools: true,
      listModels: async () => [],
      stream: async function* () {
        current++;
        peak = Math.max(peak, current);
        await new Promise((r) => setTimeout(r, 30));
        current--;
        yield { kind: 'text_delta', text: 'ok' };
      }
    };
    const { runner } = makeRunner(adapter);
    const specs = Array.from({ length: 9 }, (_, i) => ({
      id: 'p' + i, name: 'p' + i, role: 'r'
    }));
    await runner.runAll(specs, '干活');
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it('子代理有独立工作区', async () => {
    const { runner } = makeRunner(fakeAdapter({}));
    const sub = mkdtempSync(join(tmpdir(), 'hermes-sub-ws-'));
    const r = await runner.run({
      id: 'sa4', name: '独立工作区', role: 'r', workspaceRoot: sub
    }, '干活');
    expect(r.ok).toBe(true);
    expect(r.workspaceRoot).toBe(sub);
    rmSync(sub, { recursive: true, force: true });
  });

  it('provider 报错时结论带错误信息,不抛异常', async () => {
    const adapter = {
      id: 'fake', label: 'fake', supportsReasoning: false, supportsTools: true,
      listModels: async () => [],
      stream: async function* () {
        yield { kind: 'error', message: 'boom' };
      }
    };
    const { runner } = makeRunner(adapter);
    const r = await runner.run({ id: 'sa5', name: '失败', role: 'r' }, '干活');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('boom');
  });
});

/**
 * 子代理那一跳的开销**要回到界面**。
 *
 * 子代理按分工走调度服务(`yueya/model/<id>`)⇒ 这一跳的钱进了调度账本。
 * 以前 route_info 在子代理这里被直接丢掉:界面一条回执都收不到 ——
 * 状态栏与本轮费用对不上账。
 */
describe('子代理的调度回执', () => {
  it('route_info 要变成 router_usage 事件(带会话 id 与花了多少)', async () => {
    let seenReq: any = null;
    const adapter = {
      id: 'fake', label: 'fake', supportsReasoning: false, supportsTools: true,
      listModels: async () => [],
      stream: async function* (req: any) {
        seenReq = req;
        yield {
          kind: 'route_info',
          requestId: 'req-sub',
          provider: 'minimax',
          model: 'glm-5.3-flash',
          tier: 'batch',
          costUsd: 0.0004,
          priced: true,
          usageEstimated: false,
          difficulty: '',
          decisionSource: 'pinned',
          decisionModel: '',
          decisionPreferred: '',
          decisionReason: '',
          decisionConfidence: 0,
          decisionLatencyMs: 0,
          decisionWorkers: '[]',
          decisionWorkersReason: ''
        };
        yield { kind: 'text_delta', text: '子代理的结论。' };
        yield { kind: 'done', stopReason: 'end_turn' };
      }
    };
    const { runner, events } = makeRunner(adapter);
    await runner.run({
      id: 'sa6', name: '带账', role: 'r', provider: 'yueya', sessionId: 's-1'
    }, '干活');

    const usage = events.find((e) => e.kind === 'router_usage');
    expect(usage).toBeTruthy();
    expect(usage!.sessionId).toBe('s-1');
    expect(usage!.model).toBe('glm-5.3-flash');
    expect(usage!.costUsd).toBe(0.0004);
    expect(usage!.priced).toBe(true);
    // 任务 id:子代理这一跳与主链路同属一次任务,账本里要能查到一起
    expect(seenReq.headers['x-yueya-task-id']).toBe('s-1');
  });

  it('不走调度服务时没有回执(直连上游本来就没有账本行)', async () => {
    const { runner, events } = makeRunner(fakeAdapter({}));
    await runner.run({
      id: 'sa7', name: '直连', role: 'r', provider: 'minimax'
    }, '干活');
    expect(events.some((e) => e.kind === 'router_usage')).toBe(false);
  });
});
