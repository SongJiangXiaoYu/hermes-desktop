import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, type CoreHandle } from '@hermes/core';

describe('工作区文件浏览(供 @ 引用选择器)', () => {
  let core: CoreHandle;
  let ws: string;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-fs-'));
    ws = join(dir, 'ws');
    mkdirSync(join(ws, '子目录'), { recursive: true });
    writeFileSync(join(ws, '说明.txt'), '内容', 'utf8');
    writeFileSync(join(ws, '.hidden'), 'x', 'utf8');
    core = await startCore({
      dbFile: join(dir, 'fs.db'),
      credentialsDir: join(dir, 'creds'),
      workspaceRoot: ws
    });
  });

  afterAll(async () => { await core?.close(); });

  it('列出工作区里的文件与目录', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/fs/list', {
      headers: { authorization: 'Bearer ' + core.token }
    });
    const body = await res.json() as { ok: boolean; data?: { entries: Array<{ name: string; type: string }> } };
    expect(body.ok).toBe(true);
    const names = (body.data?.entries ?? []).map((e) => e.name);
    expect(names).toContain('说明.txt');
    expect(names).toContain('子目录');
    expect(names).not.toContain('.hidden');
  });

  it('路径越界被拒', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/fs/list?path=../../..', {
      headers: { authorization: 'Bearer ' + core.token }
    });
    expect(res.status).toBe(400);
  });
});