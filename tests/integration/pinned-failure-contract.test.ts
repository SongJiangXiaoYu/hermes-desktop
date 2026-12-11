import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import {
  BREAKER_SCOPE_EXECUTION,
  UPSTREAM_BASE_URL_ENV,
  UPSTREAM_KEY_ENV
} from '../../apps/router/src/constants.js';
import { breakers, resetBreakers } from '../../apps/router/src/breaker.js';
import { PINNED_FAILURE_STATUS, pinnedFailureMessage } from '@hermes/router-core';
import { isPinnedFailureStuckThisRound } from '@hermes/core/agent/pinned-failure';

/**
 * 钉住失败的文案:**服务端发的**与**客户端认的**必须是同一批。
 *
 * 两边各写一遍的话,服务端一改文案,客户端的匹配就**静默失效** ——
 * 退化成多退避重试,不报错、不报警,谁也看不出来。
 *
 * 这一条不测「客户端自己」:它真的起一个调度服务,真的发一次钉住请求,
 * 拿**服务端发回来的那段话**去问客户端的判据。
 */
describe('钉住失败的文案(服务端 ↔ 客户端)', () => {
  let dir = '';
  let router: RouterServer;
  let token = '';
  let base = '';
  const upstream = http.createServer((_req, res) => {
    // 钉住失败根本走不到上游 —— 这里的响应只是兜底,免得请求悬着。
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('data: [DONE]\n\n');
    res.end();
  });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-pinned-contract-'));
    await new Promise<void>((resolve) => { upstream.listen(0, '127.0.0.1', () => resolve()); });
    const upPort = (upstream.address() as { port: number }).port;
    // 全局那把 key 只给主厂商(minimax)—— deepseek 故意不给,
    // 好让「没配密钥」那条真能触发。
    process.env[UPSTREAM_BASE_URL_ENV] = 'http://127.0.0.1:' + upPort + '/v1';
    process.env[UPSTREAM_KEY_ENV] = 'fake-key';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '契约测试', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env[UPSTREAM_BASE_URL_ENV];
    delete process.env[UPSTREAM_KEY_ENV];
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  beforeEach(() => { resetBreakers(); });

  /** 发一次钉住请求,拿服务端回的那句错误。 */
  async function pinnedError(modelId: string): Promise<{ status: number; error: string }> {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/model/' + modelId,
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    const body = await res.json() as { ok: boolean; error?: string };
    return { status: res.status, error: typeof body.error === 'string' ? body.error : '' };
  }

  it('模型不存在/已停用:服务端发的那句,客户端的判据认得', async () => {
    const r = await pinnedError('no-such-model');
    expect(r.status).toBe(PINNED_FAILURE_STATUS.model_not_found);
    // 服务端发出来的就是共享常量拼的那句
    expect(r.error).toBe(pinnedFailureMessage('model_not_found', 'no-such-model', ''));
    // 客户端的判据认得它(状态码 + 文案都要对)
    expect(isPinnedFailureStuckThisRound(r.status, r.error)).toBe(true);
  });

  it('那家没配密钥:服务端发的那句,客户端的判据认得', async () => {
    const r = await pinnedError('deepseek-flash');
    expect(r.status).toBe(PINNED_FAILURE_STATUS.no_key);
    expect(r.error).toBe(pinnedFailureMessage('no_key', 'deepseek-flash', 'deepseek'));
    expect(isPinnedFailureStuckThisRound(r.status, r.error)).toBe(true);
  });

  it('那家在冷却:服务端发的那句,客户端的判据认得', async () => {
    // 把主厂商的执行跳熔断打开
    breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    const r = await pinnedError('minimax-m3');
    expect(r.status).toBe(PINNED_FAILURE_STATUS.cooling);
    expect(r.error).toBe(pinnedFailureMessage('cooling', 'minimax-m3', 'minimax'));
    expect(isPinnedFailureStuckThisRound(r.status, r.error)).toBe(true);
  });

  it('状态码不对就不算「本轮内不会变好」(500 里出现「没配密钥」也不行)', () => {
    expect(isPinnedFailureStuckThisRound(500, 'HTTP 500: 没配密钥')).toBe(false);
    expect(isPinnedFailureStuckThisRound(undefined, '没配密钥')).toBe(false);
    // 状态码对、正文不对 → 也不算
    expect(isPinnedFailureStuckThisRound(503, 'HTTP 503: {"ok":false,"error":"上游挂了"}')).toBe(false);
    // 三种钉住失败的状态码都要认
    for (const status of Object.values(PINNED_FAILURE_STATUS)) {
      expect(isPinnedFailureStuckThisRound(status, '钉住的模型 x 所在的厂商(y)没配密钥')).toBe(true);
    }
  });
});
