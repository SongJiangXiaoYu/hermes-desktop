import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, type CoreHandle } from '@hermes/core';
import { dataDir } from '@hermes/core/config/paths';

let core: CoreHandle;
let base: string;
let credDir: string;
const auth = () => ({ authorization: 'Bearer ' + core.token });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-it-cred-'));
  credDir = join(dir, 'creds');
  core = await startCore({
    dbFile: join(dir, 'it-credentials.db'),
    credentialsDir: credDir
  });
  base = 'http://127.0.0.1:' + core.port;
});

afterAll(async () => {
  await core?.close();
});

describe('凭据管理 API', () => {
  it('列出可用 provider 及配置状态', async () => {
    const res = await fetch(base + '/api/providers', { headers: auth() });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: Array<{ id: string; configured: boolean; encrypted: boolean }>;
    };
    expect(body.ok).toBe(true);
    const ids = body.data.map((p) => p.id);
    expect(ids).toContain('minimax');
    expect(ids).toContain('anthropic');
  });

  it('保存 API Key 后该 provider 变为已配置', async () => {
    const res = await fetch(base + '/api/credentials/minimax', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-it-key-0123456789' })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { encrypted: boolean } };
    expect(body.ok).toBe(true);
    expect(body.data.encrypted).toBe(true);

    const list = await fetch(base + '/api/providers', { headers: auth() });
    const lb = await list.json() as { data: Array<{ id: string; configured: boolean }> };
    const p = lb.data.find((x) => x.id === 'minimax');
    expect(p?.configured).toBe(true);
  });

  it('空 Key 被拒绝(400)', async () => {
    const res = await fetch(base + '/api/credentials/minimax', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: '   ' })
    });
    expect(res.status).toBe(400);
  });

  it('未知 provider 被拒绝(404)', async () => {
    const res = await fetch(base + '/api/credentials/nope', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-x' })
    });
    expect(res.status).toBe(404);
  });

  it('删除后该 provider 变为未配置', async () => {
    const del = await fetch(base + '/api/credentials/minimax', { method: 'DELETE', headers: auth() });
    expect(del.status).toBe(200);
    const list = await fetch(base + '/api/providers', { headers: auth() });
    const lb = await list.json() as { data: Array<{ id: string; configured: boolean }> };
    const p = lb.data.find((x) => x.id === 'minimax');
    expect(p?.configured).toBe(false);
  });
});

describe('未配置 Key 时的对话保护', () => {
  it('无 Key 发起对话返回 401 并提示去设置', async () => {
    const created = await fetch(base + '/api/sessions', {
      method: 'POST', headers: auth(), body: JSON.stringify({ title: '无 key' })
    });
    const cb = await created.json() as { data: { id: string } };
    const res = await fetch(base + '/api/sessions/' + cb.data.id + '/chat', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你好' })
    });
    expect(res.status).toBe(401);
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('设置');
  });
});

describe('凭据目录隔离', () => {
  it('凭据只落在注入的隔离目录,不污染真实数据目录', async () => {
    const f = join(credDir, 'credentials.enc');
    expect(existsSync(f)).toBe(true);
    expect(readFileSync(f, 'utf8')).not.toContain('sk-it-key-0123456789');
    const real = join(dataDir(), 'credentials.enc');
    if (existsSync(real)) {
      expect(readFileSync(real, 'utf8')).not.toContain('sk-it-key-0123456789');
    }
  });
});
