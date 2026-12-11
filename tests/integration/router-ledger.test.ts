import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createAccount, findAccountByToken, getAccount, recordRequest
} from '../../apps/router/src/ledger.js';
import { openRouterDb } from '../../apps/router/src/db.js';

describe('调度账本', () => {
  let dir = '';
  let db = openRouterDb(':memory:');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-ledger-'));
    db = openRouterDb(join(dir, 'router.db'));
  });

  afterEach(() => {
    try { db.close(); } catch { /* 已关就算了 */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('签发的令牌能用它换回账号', () => {
    const created = createAccount(db, { label: '测试', quotaUsd: 5 });
    expect(created.token.startsWith('yy_')).toBe(true);
    const found = findAccountByToken(db, created.token);
    expect(found?.id).toBe(created.account.id);
    expect(found?.quota_usd).toBe(5);
  });

  it('明文令牌不落库', () => {
    const created = createAccount(db, { label: '测试', quotaUsd: 1 });
    const rows = db.prepare('SELECT token_hash FROM accounts').all() as Array<{ token_hash: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(created.token);
  });

  it('找不到的令牌返回 null', () => {
    expect(findAccountByToken(db, 'yy_nonexistent')).toBeNull();
  });

  it('记一次请求会同时累加账号用量、写流水', () => {
    const created = createAccount(db, { label: '测试', quotaUsd: 5 });
    const id = recordRequest(db, created.account, {
      taskId: 'task-1',
      role: 'commander',
      tier: 'fast',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.001,
      latencyMs: 1200,
      status: 'ok',
      usageEstimated: false,
      kind: 'usage'
    });
    expect(id).not.toBe('');
    const acc = getAccount(db, created.account.id);
    expect(acc?.used_usd).toBeCloseTo(0.001, 6);
    const ledger = db
      .prepare('SELECT amount_usd, kind, request_id FROM ledger WHERE account_id = ?')
      .all(created.account.id) as Array<{ amount_usd: number; kind: string; request_id: string }>;
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.kind).toBe('usage');
    expect(ledger[0]!.request_id).toBe(id);
    expect(ledger[0]!.amount_usd).toBeCloseTo(0.001, 6);
  });

  it('失败的请求也要留痕,status 记为 error', () => {
    const created = createAccount(db, { label: '测试', quotaUsd: 5 });
    recordRequest(db, created.account, {
      taskId: 'task-2',
      role: 'commander',
      tier: 'fast',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      latencyMs: 300,
      status: 'error',
      usageEstimated: false,
      kind: 'usage',
      error: '上游 500'
    });
    const rows = db.prepare('SELECT status, error FROM requests').all() as Array<{ status: string; error: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('error');
    expect(rows[0]!.error).toBe('上游 500');
  });

  it('账号不存在时整笔账回滚,不留半截记录', () => {
    // 关掉外键,让 requests/ledger 两步先写成功 —— 只有这样才能验到
    // 「用量累加没生效 → 抛错 → 整笔回滚」这条路径
    db.exec('PRAGMA foreign_keys = OFF');
    expect(() =>
      recordRequest(db, { id: '不存在的账号', label: '', token_hash: '', quota_usd: 0, used_usd: 0, held_usd: 0, status: 'active' }, {
        taskId: 'task-3',
        role: 'commander',
        tier: 'fast',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.002,
        latencyMs: 50,
        status: 'ok',
        usageEstimated: false,
        kind: 'usage'
      })
    ).toThrow(/账号不存在/);
    const requests = db.prepare('SELECT COUNT(*) AS n FROM requests').all() as Array<{ n: number }>;
    const ledger = db.prepare('SELECT COUNT(*) AS n FROM ledger').all() as Array<{ n: number }>;
    expect(Number(requests[0]!.n)).toBe(0);
    expect(Number(ledger[0]!.n)).toBe(0);
  });
  it('决策调用单独记一行,并与执行行关联', () => {
    const account = createAccount(db, { label: 'x', quotaUsd: 5 }).account;
    const decisionId = recordRequest(db, account, {
      taskId: '',
      role: 'commander',
      tier: 'fast',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.000027,
      latencyMs: 120,
      status: 'ok',
      usageEstimated: false,
      kind: 'decision',
      decision: JSON.stringify({ difficulty: 'hard', source: 'ai', preferredModel: 'minimax-m3' })
    });
    recordRequest(db, account, {
      taskId: '',
      role: 'commander',
      tier: 'flagship',
      provider: 'minimax',
      model: 'MiniMax-M3',
      inputTokens: 12,
      outputTokens: 6,
      costUsd: 0.0000054,
      latencyMs: 900,
      status: 'ok',
      usageEstimated: false,
      kind: 'usage',
      parentRequestId: decisionId
    });

    const rows = db.prepare('SELECT kind, parent_request_id, decision FROM requests ORDER BY rowid').all() as
      Array<{ kind: string; parent_request_id: string; decision: string }>;
    expect(rows.length).toBe(2);
    expect(rows[0]!.kind).toBe('decision');
    expect(rows[1]!.kind).toBe('usage');
    expect(rows[1]!.parent_request_id).toBe(decisionId);
    expect(JSON.parse(rows[0]!.decision).difficulty).toBe('hard');

    const ledger = db.prepare('SELECT kind, amount_usd FROM ledger ORDER BY id').all() as
      Array<{ kind: string; amount_usd: number }>;
    expect(ledger.map((l) => l.kind)).toEqual(['decision', 'usage']);
    expect(ledger[0]!.amount_usd).toBeCloseTo(0.000027, 10);
  });

  it('老库缺列时会被补上', () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-migrate-'));
    const file = join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE requests (id TEXT PRIMARY KEY)');
    old.close();
    const migrated = openRouterDb(file);
    const cols = migrated.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toContain('kind');
    expect(names).toContain('parent_request_id');
    expect(names).toContain('decision');
    migrated.close();
    // 临时库用完就收走,别在 %TEMP% 里攒垃圾。
    rmSync(dir, { recursive: true, force: true });
  });
});
