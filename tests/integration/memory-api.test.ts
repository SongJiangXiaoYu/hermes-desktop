import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, type CoreHandle } from '@hermes/core';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';

describe('记忆 HTTP 接口(M3)', () => {
  let core: CoreHandle;
  let base: string;
  let dir: string;
  const auth = () => ({ authorization: 'Bearer ' + core.token });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-memapi-'));
    core = await startCore({
      dbFile: join(dir, 'api.db'),
      credentialsDir: join(dir, 'creds'),
      workspaceRoot: dir
    });
    base = 'http://127.0.0.1:' + core.port;
  });

  afterAll(async () => {
    await core?.close();
  });

  it('新增记忆后能按关键词检索到,并带归一化百分制分数', async () => {
    const created = await fetch(base + '/api/memory/facts', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ body: '用户偏好浅色通透的界面', kind: 'preference' })
    });
    expect(created.status).toBe(201);
    const cb = await created.json() as { data: { id: number } };

    const res = await fetch(base + '/api/memory/facts?q=' + encodeURIComponent('浅色界面'), {
      headers: auth()
    });
    const body = await res.json() as {
      ok: boolean;
      data: Array<{ id: number; body: string; percent: number }>;
    };
    expect(body.ok).toBe(true);
    expect(body.data.length).toBe(1);
    expect(body.data[0]!.id).toBe(cb.data.id);
    expect(body.data[0]!.body).toContain('浅色通透');
    expect(body.data[0]!.percent).toBeGreaterThan(0);
    expect(body.data[0]!.percent).toBeLessThanOrEqual(100);
  });

  it('空内容被拒(400)', async () => {
    const res = await fetch(base + '/api/memory/facts', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ body: '   ' })
    });
    expect(res.status).toBe(400);
  });

  it('删除记忆后检索不到', async () => {
    const created = await fetch(base + '/api/memory/facts', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ body: '临时记忆条目' })
    });
    const cb = await created.json() as { data: { id: number } };
    const del = await fetch(base + '/api/memory/facts/' + cb.data.id, {
      method: 'DELETE', headers: auth()
    });
    expect(del.status).toBe(200);
    const list = await fetch(base + '/api/memory/facts?q=' + encodeURIComponent('临时记忆'), {
      headers: auth()
    });
    const lb = await list.json() as { data: unknown[] };
    expect(lb.data.length).toBe(0);
  });

  it('长期笔记能读能写', async () => {
    const put = await fetch(base + '/api/memory/notes/MEMORY', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ content: '项目代号月牙,数据目录固定在 HermesCore' })
    });
    expect(put.status).toBe(200);

    const res = await fetch(base + '/api/memory/notes', { headers: auth() });
    const body = await res.json() as {
      ok: boolean;
      data: Array<{ kind: string; content: string }>;
    };
    expect(body.ok).toBe(true);
    const mem = body.data.find((n) => n.kind === 'MEMORY');
    expect(mem?.content).toContain('月牙');
  });

  it('非法笔记类型被拒(400)', async () => {
    const res = await fetch(base + '/api/memory/notes/NOPE', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'x' })
    });
    expect(res.status).toBe(400);
  });

  it('跨会话检索:另一个会话里也能命中同一条记忆', async () => {
    const s1 = await fetch(base + '/api/sessions', {
      method: 'POST', headers: auth(), body: JSON.stringify({ title: '会话A' })
    });
    const s2 = await fetch(base + '/api/sessions', {
      method: 'POST', headers: auth(), body: JSON.stringify({ title: '会话B' })
    });
    const a = await s1.json() as { data: { id: string } };
    const b = await s2.json() as { data: { id: string } };
    expect(a.data.id).not.toBe(b.data.id);

    await fetch(base + '/api/memory/facts', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ body: '跨会话共享的事实:发布形态是 Windows 安装包' })
    });

    const res = await fetch(base + '/api/memory/facts?q=' + encodeURIComponent('发布形态'), {
      headers: auth()
    });
    const body = await res.json() as { data: Array<{ body: string }> };
    expect(body.data.some((f) => f.body.includes('跨会话共享的事实'))).toBe(true);
  });
});

describe('库损坏自动恢复(M3)', () => {
  it('数据库文件损坏时自动备份并重建,旧文件留下可查', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-corrupt-'));
    const f = join(dir, 'broken.db');
    writeFileSync(f, 'this is definitely not a sqlite database', 'utf8');

    const db = openDatabase(f);
    expect(() => db.prepare('SELECT count(*) AS c FROM sessions').get()).not.toThrow();
    db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run('s1', '重建后可用', Date.now(), Date.now());
    closeDatabase(db);

    const backups = readdirSync(dir).filter((n) => n.includes('.corrupt-'));
    expect(backups.length).toBe(1);
    expect(existsSync(join(dir, backups[0]!))).toBe(true);
  });

  it('正常库不会被误判为损坏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-ok-'));
    const f = join(dir, 'ok.db');
    const db = openDatabase(f);
    closeDatabase(db);
    const backups = readdirSync(dir).filter((n) => n.includes('.corrupt-'));
    expect(backups.length).toBe(0);
  });
});
