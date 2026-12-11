import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { WebSocket } from 'ws';
import { startCore, type CoreHandle } from '@hermes/core';

let core: CoreHandle;

beforeAll(async () => {
  const f = '<LOCAL_PATH>';
  for (const s of ['', '-wal', '-shm']) {
    try { rmSync(f + s); } catch { /* 忽略 */ }
  }
  core = await startCore({ dbFile: f });
});

afterAll(async () => {
  await core?.close();
});

const ORIGIN = 'app://hermes';

describe('WebSocket 事件流', () => {
  it('缺少 token 的握手被拒绝', async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + core.port + '/');
    const err = await new Promise<Error | null>((resolve) => {
      ws.on('error', (e) => resolve(e as Error));
      ws.on('open', () => resolve(null));
    });
    expect(err).not.toBeNull();
  });

  it('恶意 Origin 的握手被拒绝', async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + core.port + '/?token=' + core.token, {
      headers: { origin: 'https://evil.example.com' }
    });
    const err = await new Promise<Error | null>((resolve) => {
      ws.on('error', (e) => resolve(e as Error));
      ws.on('open', () => resolve(null));
    });
    expect(err).not.toBeNull();
  });

  it('合法 token + 合法 Origin 可连接并收到事件', async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + core.port + '/?token=' + core.token, {
      headers: { origin: ORIGIN }
    });
    const msg = await new Promise<string>((resolve, reject) => {
      ws.on('message', (d) => resolve(d.toString()));
      ws.on('error', reject);
      setTimeout(() => reject(new Error('等待事件超时')), 8000);
    });
    expect(JSON.parse(msg).event.kind).toBe('core.ready');
    ws.close();
  });

  it('新连接默认补发缓冲区内的全部事件(含 core.ready)', async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + core.port + '/?token=' + core.token, {
      headers: { origin: ORIGIN }
    });
    const got = await new Promise<string | null>((resolve) => {
      ws.on('message', (d) => resolve(d.toString()));
      setTimeout(() => resolve(null), 3000);
    });
    expect(got).not.toBeNull();
    expect(JSON.parse(got!).event.kind).toBe('core.ready');
    ws.close();
  });

  it('?since=<seq> 只补发该序号之后的事件', async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + core.port + '/?token=' + core.token + '&since=999', {
      headers: { origin: ORIGIN }
    });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    const got = await new Promise<string | null>((resolve) => {
      ws.on('message', (d) => resolve(d.toString()));
      setTimeout(() => resolve(null), 800);
    });
    expect(got).toBeNull();
    ws.close();
  });
});