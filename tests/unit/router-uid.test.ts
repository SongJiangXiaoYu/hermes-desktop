/**
 * UID 贯穿:生成 → 携带 → 网关解析 → 记账。
 *
 * 流程图主链路的第 ④ 步「携带 UID + 参数」:UID 是平台侧按用户对账的唯一凭据。
 * 没有它,账本只能按账户聚合 —— 一个账号服务多个用户时,「谁花了多少」算不出来。
 *
 * 这里盯的是**整条链路**上的口径,每一截都能单独测:
 *   ① 纯函数:生成、归一化(非法一律当空串 —— 不猜、不修补);
 *   ② Core:设置里没有就生成一个并存回设置(只生成一次,之后一直复用);
 *   ③ Core:每一跳(编排跳、执行跳、验收跳)带的是**同一个** UID;
 *   ④ 网关:请求头里的 UID 被解析后写进账本行;
 *   ⑤ 账本与 usage / balance 响应都带着 UID。
 *
 * 测试**不写进用户真实数据目录**:每个存储用例都用 mkdtempSync 的隔离目录。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { UID_HEADER, newUid, normalizeUid } from '@hermes/router-core';
import { openRouterDb } from '../../apps/router/src/db.js';
import { createAccount, recordRequest } from '../../apps/router/src/ledger.js';
import { LEDGER_KIND_USAGE } from '../../apps/router/src/constants.js';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { resolveUid, SettingsStore } from '@hermes/core/config/settings';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { createYueyaAdapter } from '@hermes/core/providers/yueya';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import { SubagentRunner } from '@hermes/core/agent/subagent';
import type { FileCredentialStore } from '@hermes/core/credentials/store';

/** 一个一次性的隔离目录 —— 绝不写进用户真实数据目录。 */
function tempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), 'hermes-uid-' + tag + '-'));
}

// ───────────────────────────── ① 纯函数 ─────────────────────────────

describe('UID:纯函数', () => {
  it('生成的 UID 带 uid_ 前缀,后面是 32 位十六进制', () => {
    const uid = newUid();
    expect(uid.startsWith('uid_')).toBe(true);
    expect(uid).toMatch(/^uid_[0-9a-f]{32}$/);
    expect(uid.length).toBe('uid_'.length + 32);
  });

  it('两次生成的不一样', () => {
    expect(newUid()).not.toBe(newUid());
  });

  it('非法的一律当空串(不猜、不修补)', () => {
    // 不是字符串
    expect(normalizeUid(123)).toBe('');
    expect(normalizeUid(null)).toBe('');
    expect(normalizeUid(undefined)).toBe('');
    expect(normalizeUid({ uid: 'uid_x' })).toBe('');
    expect(normalizeUid(['uid_x'])).toBe('');
    // 超长:截断出来的不是用户给的那一个 → 当空串
    expect(normalizeUid('a'.repeat(65))).toBe('');
    // 含控制字符:替换出来的也不是用户给的那一个 → 当空串
    expect(normalizeUid('uid_a\u0000b')).toBe('');
    expect(normalizeUid('uid_a\nb')).toBe('');
  });

  it('普通字符串去空白后原样返回', () => {
    expect(normalizeUid('uid_abc')).toBe('uid_abc');
    expect(normalizeUid('  uid_abc  ')).toBe('uid_abc');
    expect(normalizeUid('\t uid_abc \n')).toBe('uid_abc');
  });

  it('长度正好 64 的还合法,65 的不合法', () => {
    expect(normalizeUid('a'.repeat(64))).toBe('a'.repeat(64));
    expect(normalizeUid('a'.repeat(65))).toBe('');
  });

  it('空串就是空串(没有 UID,不是「UID 是空的」)', () => {
    expect(normalizeUid('')).toBe('');
    expect(normalizeUid('   ')).toBe('');
  });
});

// ─────────────────── ② Core 生成并持久化 ───────────────────

describe('UID:Core 生成并持久化', () => {
  it('设置里没有就生成一个,存回设置,之后一直复用', () => {
    const dir = tempDir('gen');
    try {
      const store = new SettingsStore(dir);
      const first = resolveUid(store);
      expect(first.startsWith('uid_')).toBe(true);
      expect(store.get().uid).toBe(first);
      // 换一个 store 读同一个目录 —— 还是同一个(存住了,不是每次现生成)
      expect(resolveUid(new SettingsStore(dir))).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('用户填了就用填的(用户端可以覆盖)', () => {
    const dir = tempDir('override');
    try {
      const store = new SettingsStore(dir);
      store.update({ uid: 'uid_from_user' });
      expect(resolveUid(store)).toBe('uid_from_user');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('填了非法的会被替换成本机自动生成的那个,并存回设置', () => {
    const dir = tempDir('invalid');
    try {
      const store = new SettingsStore(dir);
      store.update({ uid: 'x'.repeat(65) });
      const uid = resolveUid(store);
      // 用的不是用户填的那个(那个不合法),是本机生成的那一个
      expect(uid.startsWith('uid_')).toBe(true);
      expect(uid).not.toBe('x'.repeat(65));
      // 存回设置了 —— 下一跳还是同一个(不能每跳换一个)
      expect(store.get().uid).toBe(uid);
      expect(resolveUid(new SettingsStore(dir))).toBe(uid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没有设置对象就是空串(那一跳不带 UID 头)', () => {
    expect(resolveUid()).toBe('');
  });
});

// ───────────────── ③ 账本行带上了 uid(纯存储) ─────────────────

describe('UID:账本行带上了 uid', () => {
  it('recordRequest 把 uid 写进 requests.uid', () => {
    const dir = tempDir('ledger');
    const db = openRouterDb(join(dir, 'router.db'));
    try {
      const { account } = createAccount(db, { label: '测试', quotaUsd: 5 });
      recordRequest(db, account, {
        taskId: 't-uid',
        uid: 'uid_ledger_row',
        role: 'commander',
        tier: 'flagship',
        provider: 'minimax',
        model: 'MiniMax-M3',
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.001,
        latencyMs: 12,
        status: 'ok',
        usageEstimated: false,
        kind: LEDGER_KIND_USAGE
      });
      const row = db.prepare('SELECT uid FROM requests').get() as { uid: string };
      expect(row.uid).toBe('uid_ledger_row');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没带 uid 的那一行是空串(没有就是没有)', () => {
    const dir = tempDir('ledger-empty');
    const db = openRouterDb(join(dir, 'router.db'));
    try {
      const { account } = createAccount(db, { label: '测试', quotaUsd: 5 });
      recordRequest(db, account, {
        taskId: '',
        role: 'commander',
        tier: 'fast',
        provider: 'minimax',
        model: 'MiniMax-M3.1-Flash',
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        latencyMs: 1,
        status: 'ok',
        usageEstimated: false,
        kind: LEDGER_KIND_USAGE
      });
      const row = db.prepare('SELECT uid FROM requests').get() as { uid: string };
      expect(row.uid).toBe('');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('老库补上 uid 列(迁移)', () => {
    const dir = tempDir('migrate');
    const file = join(dir, 'router.db');
    try {
      // 先造一个「没有 uid 列」的老库
      const old = new DatabaseSync(file);
      old.exec('CREATE TABLE requests (id TEXT PRIMARY KEY)');
      old.close();
      // 再按正常路径打开 —— 迁移把 uid 补上
      const db = openRouterDb(file);
      const cols = db.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'uid')).toBe(true);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ───────────────── ④ 网关解析并落账(HTTP) ─────────────────

/**
 * 假上游:同时扮演决策模型与执行模型(靠请求体里的 stream 字段分派)。
 */
async function startFakeUpstream(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let parsed: { stream?: boolean } = {};
      try { parsed = JSON.parse(body) as { stream?: boolean }; } catch { /* 忽略 */ }
      if (parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            difficulty: 'easy',
            preferred_model: 'minimax-m31-flash',
            reason: '任务简单',
            confidence: 0.9
          }) } }],
          usage: { prompt_tokens: 8, completion_tokens: 4 }
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }]
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7 }
      }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  return { url: 'http://127.0.0.1:' + port + '/v1', close: () => server.close() };
}

describe('UID:网关解析并落账', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: { url: string; close: () => void };
  let token = '';
  let base = '';
  const savedBase = process.env.YUEYA_UPSTREAM_BASE_URL;
  const savedKey = process.env.YUEYA_UPSTREAM_KEY;

  beforeAll(async () => {
    dir = tempDir('gw');
    upstream = await startFakeUpstream();
    process.env.YUEYA_UPSTREAM_BASE_URL = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '测试', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    if (savedBase === undefined) delete process.env.YUEYA_UPSTREAM_BASE_URL;
    else process.env.YUEYA_UPSTREAM_BASE_URL = savedBase;
    if (savedKey === undefined) delete process.env.YUEYA_UPSTREAM_KEY;
    else process.env.YUEYA_UPSTREAM_KEY = savedKey;
    rmSync(dir, { recursive: true, force: true });
  });

  /** 发一次带 uid 头的调用。 */
  async function chat(uid?: string): Promise<void> {
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    };
    if (uid !== undefined) headers[UID_HEADER] = uid;
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    await res.text();
  }

  it('请求头里的 uid 被解析并落库', async () => {
    await chat('uid_from_client');
    const rows = router.db.prepare('SELECT uid FROM requests ORDER BY rowid').all() as Array<{ uid: string }>;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    // 每一行都带着同一个 uid(这一请求的每一跳)
    expect(rows.every((r) => r.uid === 'uid_from_client')).toBe(true);
  });

  it('非法 uid 当空串(不猜、不修补)', async () => {
    await chat('a'.repeat(65));
    const rows = router.db.prepare('SELECT uid FROM requests ORDER BY rowid DESC LIMIT 1').all() as Array<{ uid: string }>;
    expect(rows[0]!.uid).toBe('');
  });

  it('/v1/usage 的响应带 uid', async () => {
    const res = await fetch(base + '/v1/usage', { headers: { authorization: 'Bearer ' + token } });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: { requests: Array<{ kind: string; uid: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.data.requests.length).toBeGreaterThanOrEqual(1);
    expect(body.data.requests.every((r) => typeof r.uid === 'string')).toBe(true);
    // 前面那一跳带的是 uid_from_client
    expect(body.data.requests.some((r) => r.uid === 'uid_from_client')).toBe(true);
  });

  it('/v1/balance 的响应带 uid(余额仍按账户聚合)', async () => {
    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + token, [UID_HEADER]: 'uid_from_client' }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: { uid: string; uids: string[]; used_usd: number };
    };
    expect(body.ok).toBe(true);
    // 回显本次请求带来的 uid
    expect(body.data.uid).toBe('uid_from_client');
    // 这个账号账本里出现过的 uid(去重)
    expect(body.data.uids).toContain('uid_from_client');
  });
});

// ───────────── ③(续)Core 每一跳都带上 UID ─────────────

/** 内存里的凭据仓库(测试用:不碰用户真实数据目录,也不落盘)。 */
function memCredentials(entries: Record<string, string>): FileCredentialStore {
  const map = new Map(Object.entries(entries));
  return {
    get: (id: string) => map.get(id),
    set: (id: string, key: string) => { map.set(id, key); },
    setMany: (e: Record<string, string>) => { for (const [k, v] of Object.entries(e)) map.set(k, v); },
    removeMany: (ids: string[]) => { for (const id of ids) map.delete(id); },
    remove: (id: string) => { map.delete(id); },
    isEncrypted: () => false
  } as unknown as FileCredentialStore;
}

/** 建一个会话行(消息表有外键指向它)。 */
function seedSession(db: DatabaseSync, id: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?,?,?,?)')
    .run(id, '测试会话', now, now);
}

/** 一条够长的用户消息(≥ LONG_TASK_CHARS):长任务要编排、也要验收。 */
const LONG_TASK = '请帮我把这份材料整理成一份报告,说明每一部分的结论与依据。'.repeat(30);

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** SSE 一段。 */
function sse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * 假调度服务:记下每一跳的请求头(UID 有没有带上、全是不是同一个)与请求体。
 *
 * toolRounds:前 N 次执行请求返回工具调用 —— 用来触发技能自生成那一跳。
 */
async function serveFakeRouter(opts?: { toolRounds?: number }): Promise<{
  url: string;
  requests: Recorded[];
  close: () => void;
}> {
  const requests: Recorded[] = [];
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
            commander: 'minimax-m31-flash',
            workers: [],
            reason: '任务可以拆开做',
            confidence: 0.8,
            source: 'ai',
            fallbackReason: '',
            workersReason: '',
            latencyMs: 12,
            decisionModel: 'minimax-m31-flash'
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
            model: 'minimax-m31-flash',
            costUsd: 0.00002,
            priced: true
          }
        }));
        return;
      }
      // 技能自生成那一跳:提示词里带着产品代码同款的那句标记
      const isSkillDraft = JSON.stringify(parsed['messages'] ?? '')
        .includes('你刚完成了一次多步任务');
      if (isSkillDraft) {
        sse(res, [{
          choices: [{ index: 0, delta: { content: '这一轮的回答。' }, finish_reason: 'stop' }]
        }]);
        return;
      }
      chatHits++;
      // 前 N 次返回工具调用:凑够「≥3 次调用、≥2 种类型」→ 触发技能自生成
      if (opts?.toolRounds && chatHits <= opts.toolRounds) {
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
              },
              finish_reason: null
            }]
          },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
        ]);
        return;
      }
      sse(res, [{
        choices: [{ index: 0, delta: { content: '这一轮的回答。' }, finish_reason: 'stop' }],
        xueya: {
          request_id: 'req-uid',
          provider: 'minimax',
          model: 'minimax-m31-flash',
          tier: 'fast',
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
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  return { url: 'http://127.0.0.1:' + port + '/v1', requests, close: () => server.close() };
}

describe('UID:Core 每一跳都带上 UID', () => {
  it('编排跳、执行跳、验收跳带的是同一个 UID', async () => {
    const router = await serveFakeRouter();
    const dir = tempDir('core');
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const providers = new ProviderRegistry();
    providers.register('yueya', (cfg) => createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? router.url
    }));
    // 设置放在隔离目录里 —— 绝不写进用户真实数据目录
    const settings = new SettingsStore(dir);
    const runner = new AgentRunner({
      db,
      bus,
      providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url }),
      settings
    });
    const sessionId = 's-uid';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    try {
      await runner.run({
        sessionId,
        primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' },
        // 技能自生成与自动记忆是后台的活,这里不要(它们会再发一跳,干扰断言)
        autoSkills: false,
        autoMemory: false
      });

      const uids = router.requests.map((r) => r.headers[UID_HEADER]);
      // 编排跳 / 执行跳 / 验收跳都真的发了
      expect(router.requests.some((r) => r.url.includes('/v1/orchestrate'))).toBe(true);
      expect(router.requests.some((r) => r.url.includes('/v1/chat/completions'))).toBe(true);
      expect(router.requests.some((r) => r.url.includes('/v1/verify'))).toBe(true);
      // 三种请求都带 UID,而且带的是**同一个**
      expect(uids.length).toBeGreaterThanOrEqual(3);
      expect(uids.every((u) => typeof u === 'string' && u.startsWith('uid_'))).toBe(true);
      expect(new Set(uids).size).toBe(1);
      // 那个 UID 就是存进设置里的那一个
      expect(settings.get().uid).toBe(uids[0]);
    } finally {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
      router.close();
    }
  });
});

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

/** 等某个条件成立(技能自生成那一跳是后台发的,不能靠固定时长)。 */
async function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

describe('UID:技能自生成那一跳也带 UID 与任务 id', () => {
  it('写技能那一跳带的是同一个 uid 与同一个 task id', async () => {
    // 这一跳**会走调度服务、会在路由器落一行账** ——
    // 不带 uid 与 task-id 就是「花用户的钱却查不到用户」。
    const router = await serveFakeRouter({ toolRounds: 3 });
    const dir = tempDir('skill');
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const providers = new ProviderRegistry();
    providers.register('yueya', (cfg) => createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? router.url
    }));
    const settings = new SettingsStore(dir);
    const runner = new AgentRunner({
      db,
      bus,
      providers,
      tools: demoTools(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url }),
      settings
    });
    const sessionId = 's-skill-uid';
    seedSession(db, sessionId);
    appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });

    try {
      await runner.run({
        sessionId,
        primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' },
        autoMemory: false
      });

      // 技能自生成那一跳是后台发的 —— 等它真的发出去
      const sent = await waitUntil(() =>
        router.requests.some((x) => JSON.stringify(x.body).includes('你刚完成了一次多步任务')));
      expect(sent).toBe(true);
      const skillReq = router.requests.find((x) =>
        JSON.stringify(x.body).includes('你刚完成了一次多步任务'))!;
      // 同一个 uid、同一个 task id
      expect(skillReq.headers[UID_HEADER]).toBe(settings.get().uid);
      expect(skillReq.headers['x-yueya-task-id']).toBe(sessionId);
    } finally {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
      router.close();
    }
  });
});

describe('UID:子代理跳也带 UID 与任务 id', () => {
  it('派出去的子代理那一跳带的是同一个 uid 与同一个 task id', async () => {
    const router = await serveFakeRouter();
    const dir = tempDir('sub');
    const db = openDatabase(join(dir, 'a.db'));
    const bus = new EventBus();
    const providers = new ProviderRegistry();
    providers.register('yueya', (cfg) => createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: router.url
    }));
    const settings = new SettingsStore(dir);
    const subagents = new SubagentRunner({
      db,
      bus,
      providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url }),
      workspaceRoot: dir,
      settings
    });

    try {
      const r = await subagents.run({
        id: 'sa-uid',
        name: '查资料的',
        role: '你是调研助手',
        provider: 'yueya',
        model: 'yueya/model/minimax-m31-flash',
        sessionId: 's-sub-uid'
      }, '查一下端口');
      expect(r.ok).toBe(true);

      const req = router.requests.find((x) => x.url.includes('/v1/chat/completions'));
      expect(req).toBeTruthy();
      // 同一个 uid、同一个 task id —— 子代理这一跳的钱也要归得到用户头上
      expect(req!.headers[UID_HEADER]).toBe(settings.get().uid);
      expect(req!.headers['x-yueya-task-id']).toBe('s-sub-uid');
    } finally {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
      router.close();
    }
  });
});
