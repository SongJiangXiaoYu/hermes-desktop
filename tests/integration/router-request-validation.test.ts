/**
 * 输入审核 · 参数校验 —— **接线**那一层(纯函数在 tests/unit/router-request-validation.test.ts)。
 *
 * 验三件事:
 *   ① 路由器在**额度闸门之前**就把参数不对的请求挡下来,回 400 + 明细;
 *   ② 客户端(Core)在**发请求之前**先过一遍:不合格就压根不发,
 *      并把「哪几个字段不对」说成用户能懂的话;
 *   ③ 合法的请求不会被这一层误伤。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { UPSTREAM_BASE_URL_ENV, UPSTREAM_KEY_ENV } from '../../apps/router/src/constants.js';
import { openDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { createYueyaAdapter } from '@hermes/core/providers/yueya';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import type { FileCredentialStore } from '@hermes/core/credentials/store';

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

/** 决策那一跳的结论(严格 JSON,字段名按提示词里那套 snake_case)。 */
const DECISION = {
  difficulty: 'easy',
  preferred_model: 'minimax-m31-flash',
  reason: '任务简单',
  confidence: 0.9
};

describe('路由器:输入审核 · 参数校验', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: http.Server;
  let upstreamHits = 0;
  let token = '';
  /** 额度用光的账号:用来证明「请求级错优先于资源级错」。 */
  let brokeToken = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-reqvalidation-'));
    upstreamHits = 0;
    upstream = http.createServer((req, res) => {
      upstreamHits++;
      let raw = '';
      req.on('data', (c) => { raw += String(c); });
      req.on('end', () => {
        let parsed: { stream?: boolean } = {};
        try { parsed = JSON.parse(raw); } catch { /* 不是 JSON 就当没有字段 */ }
        if (parsed.stream === false) {
          // 决策那一跳:非流式,回一段严格 JSON
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(DECISION) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
          }));
          return;
        }
        // 执行那一跳:流式
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { content: '好' } }]
        }) + '\n\n');
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => { upstream.listen(0, '127.0.0.1', () => resolve()); });
    const upPort = (upstream.address() as { port: number }).port;

    process.env[UPSTREAM_BASE_URL_ENV] = 'http://127.0.0.1:' + upPort + '/v1';
    process.env[UPSTREAM_KEY_ENV] = 'fake-key';

    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '参数校验', quotaUsd: 5 }).token;
    // 额度 0:额度闸门一定会拒(402)。用它证明**校验在额度闸门之前**。
    brokeToken = createAccount(router.db, { label: '额度用光', quotaUsd: 0 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env[UPSTREAM_BASE_URL_ENV];
    delete process.env[UPSTREAM_KEY_ENV];
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  /** 发一次聊天请求,拿状态码与正文。 */
  async function post(body: unknown, auth = token): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const json = await res.json() as Record<string, unknown>;
    return { status: res.status, json };
  }

  it('参数不对 → 400,正文带着逐条明细', async () => {
    const before = upstreamHits;
    const r = await post({
      model: 'yueya/auto',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: -1,
      temperature: 9
    });
    expect(r.status).toBe(400);
    expect(r.json['ok']).toBe(false);
    expect(r.json['error']).toBe('请求参数有问题');
    const errors = r.json['errors'] as Array<{ field: string; code: string; message: string }>;
    expect(Array.isArray(errors)).toBe(true);
    // 一次报全两个问题(不是遇到第一个就停)
    expect(errors.map((e) => e.code).sort()).toEqual(['max_tokens_invalid', 'temperature_invalid']);
    expect(errors.map((e) => e.field).sort()).toEqual(['max_tokens', 'temperature']);
    // 一次上游调用都不该发
    expect(upstreamHits).toBe(before);
  });

  it('模型名不对 → 400,明细里指明是 model', async () => {
    const r = await post({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(r.status).toBe(400);
    const errors = r.json['errors'] as Array<{ field: string; code: string }>;
    expect(errors[0]!.field).toBe('model');
    expect(errors[0]!.code).toBe('model_invalid');
  });

  it('请求级错优先于资源级错:额度用光时,参数不对仍然是 400(不是 402)', async () => {
    const r = await post({
      model: 'yueya/auto',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: 0
    }, brokeToken);
    expect(r.status).toBe(400);
    expect(r.json['error']).toBe('请求参数有问题');
  });

  it('合法的请求不会被这一层误伤', async () => {
    // 这一跳是流式的:正文是 SSE,不是 JSON —— 只看状态码与正文开头。
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/auto',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('请求参数有问题');
    expect(text).toContain('data:');
  });
});

describe('Core 本地预检(发请求之前先过一遍)', () => {
  it('参数不合格 → 压根不发请求,并把哪几个字段不对说清楚', async () => {
    let hits = 0;
    const upstream = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => { upstream.listen(0, '127.0.0.1', () => resolve()); });
    const upPort = (upstream.address() as { port: number }).port;

    const dir = mkdtempSync(join(tmpdir(), 'hermes-precheck-'));
    const db = openDatabase(join(dir, 'core.db'));
    const bus = new EventBus();
    const events: Array<Record<string, unknown>> = [];
    bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
    const providers = new ProviderRegistry();
    providers.register('yueya', ((cfg: { apiKey: string }) => createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: 'http://127.0.0.1:' + upPort + '/v1'
    })) as never);

    const runner = new AgentRunner({
      db,
      bus,
      providers,
      tools: new ToolRegistry(),
      approvals: new ApprovalManager(bus),
      workspaceRoot: dir,
      notesDir: dir,
      skillsDir: dir,
      credentials: memCredentials({})
    });

    const now = Date.now();
    db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run('s-precheck', '预检', now, now);
    appendMessage(db, { sessionId: 's-precheck', role: 'user', content: '你好' });

    // 模型名不是角色形式 —— 调度服务只认角色形式与钉住形式。
    await runner.run({
      sessionId: 's-precheck',
      primary: { id: 'yueya', apiKey: 'token', model: 'MiniMax-M3.1-Flash' }
    });

    // ① 一次请求都没发出去
    expect(hits).toBe(0);
    // ② 用户看得懂:说了哪儿不对、还有「没有发出去」
    const err = events.find((e) => e['kind'] === 'error');
    expect(err).toBeTruthy();
    const message = String(err!['message']);
    expect(message).toContain('请求参数有问题');
    expect(message).toContain('没有发出去');
    expect(message).toContain('model');

    await new Promise<void>((resolve) => { upstream.close(() => resolve()); });
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });
});
