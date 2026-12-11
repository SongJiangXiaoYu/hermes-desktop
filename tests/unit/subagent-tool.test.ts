import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { SubagentRunner } from '@hermes/core/agent/subagent';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { createSubagentTool } from '@hermes/core/tools/builtin/subagent';

describe('spawn_subagent 工具(M5 子代理入口)', () => {
  it('派活后只把结论带回来', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-satool-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const tools = new ToolRegistry();
    const adapter = {
      id: 'fake', label: 'fake', supportsReasoning: false, supportsTools: true,
      listModels: async () => [],
      stream: async function* () {
        yield { kind: 'text_delta', text: '子代理的结论:端口在 8080' };
        yield { kind: 'done', stopReason: 'end_turn' };
      }
    };
    const subagents = new SubagentRunner({
      db, bus, providers: { get: () => adapter, list: () => ['fake'], has: () => true } as never,
      tools, approvals: new ApprovalManager(bus), workspaceRoot: dir
    });
    const tool = createSubagentTool({ subagents });
    expect(tool.name).toBe('spawn_subagent');

    const r = await tool.execute(
      { name: '排查', role: '你是排查助手', task: '端口是多少?' },
      { workspaceRoot: dir, outputLimit: 65536 }
    );
    expect(r.ok).toBe(true);
    expect(r.output).toContain('端口在 8080');
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('参数不全时给出可读错误', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-satool2-'));
    const db: DatabaseSync = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const tool = createSubagentTool({
      subagents: new SubagentRunner({
        db, bus, providers: { get: () => ({}), list: () => [], has: () => false } as never,
        tools: new ToolRegistry(), approvals: new ApprovalManager(bus), workspaceRoot: dir
      })
    });
    const r = await tool.execute({ name: 'x' }, { workspaceRoot: dir, outputLimit: 1000 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('role');
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });
});
