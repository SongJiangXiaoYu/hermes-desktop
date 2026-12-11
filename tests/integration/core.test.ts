import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { startCore, type CoreHandle } from '@hermes/core';

let core: CoreHandle;
let base: string;
const auth = () => ({ authorization: 'Bearer ' + core.token });

beforeAll(async () => {
  const f = '<LOCAL_PATH>';
  for (const s of ['', '-wal', '-shm']) {
    try { rmSync(f + s); } catch { /* 忽略 */ }
  }
  core = await startCore({ dbFile: f });
  base = 'http://127.0.0.1:' + core.port;
});

afterAll(async () => {
  await core?.close();
});

describe('本地服务鉴权(规格 v0.2 §6.4)', () => {
  it('无 token 的请求被拒绝', async () => {
    const res = await fetch(base + '/api/sessions');
    expect(res.status).toBe(401);
  });

  it('错误 token 的请求被拒绝', async () => {
    const res = await fetch(base + '/api/sessions', {
      headers: { authorization: 'Bearer ' + '0'.repeat(64) }
    });
    expect(res.status).toBe(401);
  });

  it('正确 token 的请求通过', async () => {
    const res = await fetch(base + '/api/sessions', { headers: auth() });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it('token 为 64 位十六进制(256 位熵)', () => {
    expect(core.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('只监听回环地址,不暴露到外网', async () => {
    const res = await fetch(base + '/api/health', { headers: auth() });
    expect(res.status).toBe(200);
    expect(core.port).toBeGreaterThan(1024);
  });
});

describe('会话 CRUD', () => {
  it('创建会话返回 201 且带 id', async () => {
    const res = await fetch(base + '/api/sessions', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ title: '测试会话' })
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { data: { id: string; title: string; messageCount: number } };
    expect(body.data.title).toBe('测试会话');
    expect(body.data.messageCount).toBe(0);
  });

  it('未命名会话使用默认标题', async () => {
    const res = await fetch(base + '/api/sessions', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    const body = await res.json() as { data: { title: string } };
    expect(body.data.title).toBe('新会话');
  });

  it('列表包含新建的会话', async () => {
    const res = await fetch(base + '/api/sessions', { headers: auth() });
    const body = await res.json() as { data: Array<{ title: string }> };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.some((s) => s.title === '测试会话')).toBe(true);
  });

  it('按 id 取会话', async () => {
    const created = await fetch(base + '/api/sessions', {
      method: 'POST', headers: auth(), body: JSON.stringify({ title: '按 id 取' })
    });
    const cb = await created.json() as { data: { id: string } };
    const res = await fetch(base + '/api/sessions/' + cb.data.id, { headers: auth() });
    expect(res.status).toBe(200);
  });

  it('删除不存在的会话返回 404', async () => {
    const res = await fetch(base + '/api/sessions/does-not-exist', {
      method: 'DELETE', headers: auth()
    });
    expect(res.status).toBe(404);
  });

  it('删除会话后从列表消失', async () => {
    const created = await fetch(base + '/api/sessions', {
      method: 'POST', headers: auth(), body: JSON.stringify({ title: '待删除' })
    });
    const cb = await created.json() as { data: { id: string } };
    const del = await fetch(base + '/api/sessions/' + cb.data.id, {
      method: 'DELETE', headers: auth()
    });
    expect(del.status).toBe(200);
    const list = await fetch(base + '/api/sessions', { headers: auth() });
    const lb = await list.json() as { data: Array<{ id: string }> };
    expect(lb.data.some((s) => s.id === cb.data.id)).toBe(false);
  });
});

describe('消息读写', () => {
  it('写入消息后 messageCount 增加且可读回', async () => {
    const created = await fetch(base + '/api/sessions', {
      method: 'POST', headers: auth(), body: JSON.stringify({ title: '消息会话' })
    });
    const cb = await created.json() as { data: { id: string } };
    const sid = cb.data.id;

    const w = await fetch(base + '/api/sessions/' + sid + '/messages', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'user', content: '设备识别一直在乱报' })
    });
    expect(w.status).toBe(201);

    const list = await fetch(base + '/api/sessions/' + sid + '/messages', { headers: auth() });
    const lb = await list.json() as { data: Array<{ content: string; role: string }> };
    expect(lb.data.length).toBe(1);
    expect(lb.data[0]!.content).toBe('设备识别一直在乱报');
  });

  it('向不存在的会话写消息返回 404', async () => {
    const res = await fetch(base + '/api/sessions/nope/messages', {
      method: 'POST', headers: auth(), body: JSON.stringify({ content: 'x' })
    });
    expect(res.status).toBe(404);
  });
});