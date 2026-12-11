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
 * 答案验收的端到端。
 *
 * 这个用例要证明三件事:
 * 1. 验收**真的调了一次上游**(不是本地编一个结论);
 * 2. 验收这一跳**进了账本**(它花 token、它花钱,账外开销不行);
 * 3. **「没验成」与「不合格」分得开** —— 上游挂了要说没验成,
 *    不能说成「不合格」。
 */

/** 假上游:验收那一跳回什么,由用例决定。 */
interface FakeUpstream {
  url: string;
  close: () => void;
  hits: () => number;
}

async function startFakeUpstream(
  reply: (body: string) => { status: number; content: string }
): Promise<FakeUpstream> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      const out = reply(body);
      res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        choices: [{ message: { content: out.content } }],
        usage: { prompt_tokens: 120, completion_tokens: 30 }
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: 'http://127.0.0.1:' + port + '/v1',
    close: () => server.close(),
    hits: () => hits
  };
}

describe('POST /v1/verify', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: FakeUpstream;
  let token = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-verify-'));
    // 验收用**验收档**的模型 —— 这里配 minimax 之外的一家,验证它挑的是验收档。
    upstream = await startFakeUpstream(() => ({
      status: 200,
      content: JSON.stringify({
        passed: false,
        issues: ['没按要求给三条方案'],
        summary: '差一条'
      })
    }));
    process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY_ZHIPU = 'k-zhipu';
    delete process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '验收', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU;
    delete process.env.YUEYA_UPSTREAM_KEY_ZHIPU;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  });

  beforeEach(() => {
    resetBreakers();
    resetDecisionCache();
  });

  const verify = async (requirement: string, answer: string): Promise<{
  status: number;
  data: Record<string, unknown>;
}> => {
  const res = await fetch(base + '/v1/verify', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ requirement, answer })
  });
  const body = (await res.json()) as { ok: boolean; data: Record<string, unknown> };
  return { status: res.status, data: body.data ?? {} };
};

  it('没带令牌就 401', async () => {
    const res = await fetch(base + '/v1/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requirement: '三条', answer: '一条' })
    });
    expect(res.status).toBe(401);
  });

  it('要求或答案缺一个就 400(没有尺子验不了)', async () => {
    const { status } = await verify('', '有一条回答');
    expect(status).toBe(400);
  });

  it('真的调了一次上游,并把没满足的每一条带回来', async () => {
    const before = upstream.hits();
    const { status, data } = await verify('给我三条方案', '我只给了一条');
    expect(status).toBe(200);
    expect(upstream.hits()).toBe(before + 1);
    expect(data['known']).toBe(true);
    expect(data['passed']).toBe(false);
    expect(data['issues']).toEqual(['没按要求给三条方案']);
    expect(data['summary']).toBe('差一条');
  });

  it('验收这一跳进账本(它花 token、它花钱)', async () => {
    const before = router.db
      .prepare("SELECT COUNT(*) AS n FROM requests WHERE kind = 'verification'")
      .get() as { n: number };
    await verify('三条方案', '一条');
    const after = router.db
      .prepare("SELECT COUNT(*) AS n FROM requests WHERE kind = 'verification'")
      .get() as { n: number };
    expect(after.n).toBe(before.n + 1);
    // 钱也要记上:验收不是免费的
    const row = router.db
      .prepare("SELECT cost_usd, role, status FROM requests WHERE kind = 'verification' ORDER BY rowid DESC LIMIT 1")
      .get() as { cost_usd: number; role: string; status: string } | undefined;
    expect(row).toBeTruthy();
    expect(row!.cost_usd).toBeGreaterThan(0);
    expect(row!.role).toBe('judge');
    expect(row!.status).toBe('ok');
  });

  it('上游挂了就说是「没验成」,不是「不合格」', async () => {
    const broken = await startFakeUpstream(() => ({ status: 500, content: '' }));
    const prev = process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU;
    process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU = broken.url;
    try {
      const { status, data } = await verify('三条方案', '一条');
      expect(status).toBe(200);
      expect(data['known']).toBe(false);
      expect(data['passed']).toBe(false);
      expect(String(data['reason'])).toContain('HTTP 500');
    } finally {
      process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU = prev ?? '';
      broken.close();
    }
  });

  it('上游回的不是 JSON → 没验成(不猜一个结论出来)', async () => {
    const chatty = await startFakeUpstream(() => ({ status: 200, content: '看起来没问题' }));
    const prev = process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU;
    process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU = chatty.url;
    try {
      const { data } = await verify('三条方案', '一条');
      expect(data['known']).toBe(false);
      expect(String(data['reason'])).toContain('不是 JSON');
    } finally {
      process.env.YUEYA_UPSTREAM_BASE_URL_ZHIPU = prev ?? '';
      chatty.close();
    }
  });
});