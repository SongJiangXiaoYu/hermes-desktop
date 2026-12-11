import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';

/**
 * 路由设置(规格 `4.6 路由组「超时与重试策略」)。
 *
 * 上游是本地可控的假服务器:数它被调用了几次,就知道重试次数有没有按设置来。
 */
describe('路由设置', () => {
  let core: CoreHandle;
  let fake: { url: string; close: () => void; hits: () => number; hang: boolean };
  const NL = String.fromCharCode(10);

  beforeAll(async () => {
    let hits = 0;
    let hang = false;
    const server = http.createServer((req, res) => {
      hits++;
      if (hang) { return; }   // 永远不回:用来验超时
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '上游炸了' } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    fake = {
      url: 'http://127.0.0.1:' + port,
      close: () => server.close(),
      hits: () => hits,
      get hang() { return hang; },
      set hang(v: boolean) { hang = v; }
    } as never;

    const f = '<LOCAL_PATH>';
    for (const s of ['', '-wal', '-shm']) {
      try { rmSync(f + s); } catch { /* 忽略 */ }
    }
    core = await startCore({ dbFile: f });
    core.credentials.set('minimax', 'test-key');
    core.credentials.set('minimax:baseUrl', fake.url);
  });

  afterAll(async () => {
    fake?.close();
    await core?.close();
  });

  const mkSession = async (): Promise<string> => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '路由设置' })
    });
    const body = await res.json() as { data: { id: string } };
    return body.data.id;
  };

  const chat = async (sid: string): Promise<void> => {
    await fetch('http://127.0.0.1:' + core.port + '/api/sessions/' + sid + '/chat', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你好', provider: 'minimax', model: 'MiniMax-M3.1-Flash' })
    });
  };

  const setSettings = async (patch: Record<string, unknown>): Promise<void> => {
    await fetch('http://127.0.0.1:' + core.port + '/api/settings', {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify(patch)
    });
  };

  it('重试次数按设置来(设为 1 → 一共打 2 次)', async () => {
    await setSettings({ modelRetryCount: 1 });
    const before = fake.hits();
    const sid = await mkSession();
    await chat(sid);
    await new Promise((r) => setTimeout(r, 4000));
    expect(fake.hits() - before).toBe(2);
  });

  it('留 0 用默认值(默认重试 3 次 → 一共打 4 次)', async () => {
    await setSettings({ modelRetryCount: 0 });
    const before = fake.hits();
    const sid = await mkSession();
    await chat(sid);
    await new Promise((r) => setTimeout(r, 8000));
    expect(fake.hits() - before).toBe(4);
  });
});