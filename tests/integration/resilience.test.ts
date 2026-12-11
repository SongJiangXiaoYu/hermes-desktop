import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';
import { SubagentRunner } from '@hermes/core/agent/subagent';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { EventBus } from '@hermes/core/server/events';
import { FileCredentialStore } from '@hermes/core/credentials/store';

class ProviderRegistryStub {
  constructor(private adapter: unknown) {}
  get() { return this.adapter; }
  list() { return ['fake']; }
  has() { return true; }
}

describe('畸形 URL 不会挂死 Core', () => {
  let core: { port: number; token: string; close: () => Promise<void> };
  let base: string;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-url-'));
    const { startCore } = await import('@hermes/core');
    core = await startCore({
      dbFile: join(dir, 'it-url.db'),
      credentialsDir: join(dir, 'creds')
    }) as never;
    base = 'http://127.0.0.1:' + core.port;
  });

  afterAll(async () => { await core?.close(); });

  it('路径里的畸形百分号返回 404,而不是把请求挂死', async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(base + '/api/sessions/%zz', {
        headers: { authorization: 'Bearer ' + core.token },
        signal: ctrl.signal
      });
      expect(res.status).toBe(404);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('子代理的危险工具也要过审批闸门', () => {
  let db: DatabaseSync;
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-sa-guard-'));
    db = openDatabase(join(dir, 'sa.db'));
  });

  afterAll(() => {
    closeDatabase(db);
  });

  it('模型要求执行 shell 时会弹审批,被拒绝后不执行', async () => {
    const executed: string[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: 'shell', description: '执行命令', inputSchema: {},
      defaultTier: 'ask',
      execute: async () => { executed.push('shell'); return { ok: true, output: '执行了' }; }
    });

    let round = 0;
    const adapter = {
      id: 'fake', label: 'fake', supportsReasoning: false, supportsTools: true,
      listModels: async () => [],
      stream: async function* () {
        round++;
        if (round === 1) {
          yield { kind: 'tool_call_end', id: 'c1', name: 'shell', input: { command: 'rm -rf build' } };
          yield { kind: 'done', stopReason: 'tool_use' };
        } else {
          yield { kind: 'text_delta', text: '好的' };
          yield { kind: 'done', stopReason: 'end_turn' };
        }
      }
    };

    const bus = new EventBus();
    const events: Array<{ kind: string }> = [];
    const approvals = new ApprovalManager(bus);
    bus.subscribe((e) => {
      const ev = e.event as { kind: string; approvalId?: string };
      events.push(ev);
      // 模拟用户拒绝
      if (ev.kind === 'approval_request' && ev.approvalId) {
        void approvals.resolve(ev.approvalId, { decision: 'reject', reason: '测试拒绝' });
      }
    });

    const runner = new SubagentRunner({
      db,
      bus,
      providers: new ProviderRegistryStub(adapter) as never,
      tools,
      approvals,
      workspaceRoot: dir
    });

    await runner.run({ id: 'sa-guard', name: '执行者', role: '你是执行者' }, '删掉 build');

    // 审批事件必须发出来
    expect(events.some((e) => e.kind === 'approval_request')).toBe(true);
    // 被拒绝了就不能执行
    expect(executed).toEqual([]);
  });
});

describe('凭据文件读不出来时不会被覆盖抹除', () => {
  it('文件损坏时 set() 报错并保留原文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-cred-'));
    const file = join(dir, 'credentials.enc');
    // 模拟被写坏的文件
    writeFileSync(file, '{ this is not valid json', 'utf8');

    const store = new FileCredentialStore(dir);
    expect(store.get('minimax')).toBeUndefined();
    expect(() => store.set('minimax', 'sk-new')).toThrow();
    // 原文件还在,内容没被动过
    expect(readFileSync(file, 'utf8')).toContain('not valid json');
  });

  it('正常时能写入并读回', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-cred2-'));
    const store = new FileCredentialStore(dir);
    store.setMany({ a: '1', b: '2' });
    expect(store.get('a')).toBe('1');
    expect(store.get('b')).toBe('2');
  });
});
