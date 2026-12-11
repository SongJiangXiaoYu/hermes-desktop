import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';

describe('调度服务 HTTP 骨架', () => {
  let dir = '';
  let router: RouterServer;
  let token = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-server-'));
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '测试', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('健康检查不需要鉴权', async () => {
    const res = await fetch(base + '/v1/health');
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; service: string; version: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe('yueya-router');
    expect(body.version).toBe('0.1.2');
  });

  it('额度查询缺鉴权返回 401', async () => {
    const res = await fetch(base + '/v1/balance');
    expect(res.status).toBe(401);
  });

  it('额度查询带令牌能拿到剩余额度', async () => {
    const res = await fetch(base + '/v1/balance', {
      headers: { authorization: 'Bearer ' + token }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { quota_usd: number; used_usd: number; remaining_usd: number } };
    expect(body.ok).toBe(true);
    expect(body.data.quota_usd).toBe(5);
    expect(body.data.used_usd).toBe(0);
    expect(body.data.remaining_usd).toBe(5);
  });

  it('未知路径返回 404', async () => {
    const res = await fetch(base + '/v1/nope');
    expect(res.status).toBe(404);
  });
});
