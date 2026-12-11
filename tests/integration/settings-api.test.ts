import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, type CoreHandle } from '@hermes/core';

let core: CoreHandle;
let base: string;
const auth = () => ({ authorization: 'Bearer ' + core.token });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-it-settings-'));
  core = await startCore({
    dbFile: join(dir, 'it-settings.db'),
    credentialsDir: join(dir, 'creds')
  });
  base = 'http://127.0.0.1:' + core.port;
});

afterAll(async () => {
  await core?.close();
});

describe('应用设置 API', () => {
  it('读到的默认设置是安全的(默认安全模式、默认 provider)', async () => {
    const res = await fetch(base + '/api/settings', { headers: auth() });
    const body = await res.json() as {
      ok: boolean;
      data: { defaultProvider: string; safeMode: boolean; fontScale: number; theme: string };
    };
    expect(body.ok).toBe(true);
    expect(body.data.defaultProvider).toBe('minimax');
    expect(body.data.safeMode).toBe(true);
    expect(body.data.fontScale).toBe(1);
  });

  it('局部更新只改指定的字段', async () => {
    const res = await fetch(base + '/api/settings', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ defaultModel: 'MiniMax-M2.5' })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      data: { defaultModel: string; defaultProvider: string; safeMode: boolean };
    };
    expect(body.data.defaultModel).toBe('MiniMax-M2.5');
    expect(body.data.defaultProvider).toBe('minimax');
    expect(body.data.safeMode).toBe(true);
  });

  it('非法值被收进合法范围', async () => {
    const res = await fetch(base + '/api/settings', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ fontScale: 99, theme: '荧光' })
    });
    const body = await res.json() as { data: { fontScale: number; theme: string } };
    expect(body.data.fontScale).toBeLessThanOrEqual(1.3);
    expect(['dark', 'light', 'system']).toContain(body.data.theme);
  });
});

describe('模型清单 API', () => {
  it('列出全部 provider,MiniMax 带模型清单', async () => {
    const res = await fetch(base + '/api/models', { headers: auth() });
    const body = await res.json() as {
      ok: boolean; data: Array<{ id: string; models: string[] }>;
    };
    expect(body.ok).toBe(true);
    const ids = body.data.map((m) => m.id);
    expect(ids).toContain('minimax');
    expect(ids).toContain('openai');
    const minimax = body.data.find((m) => m.id === 'minimax')!;
    expect(minimax.models.length).toBeGreaterThan(0);
    expect(minimax.models).toContain('MiniMax-M3.1-Flash');
  });

  it('兼容通道现在也带常用模型清单(DeepSeek / Kimi / 智谱 / 通义)', async () => {
    const res = await fetch(base + '/api/models', { headers: auth() });
    const body = await res.json() as { data: Array<{ id: string; models: string[] }> };
    const compatible = body.data.find((m) => m.id === 'compatible');
    expect(compatible?.models ?? []).toContain('deepseek-chat');
    expect(compatible?.models ?? []).toContain('kimi-k2-0711-preview');
  });
});

describe('工具启停 API', () => {
  it('列出工具与档位', async () => {
    const res = await fetch(base + '/api/tools', { headers: auth() });
    const body = await res.json() as {
      ok: boolean;
      data: Array<{ name: string; tier: string; enabled: boolean }>;
    };
    expect(body.ok).toBe(true);
    expect(body.data.length).toBeGreaterThan(5);
    const shell = body.data.find((t) => t.name === 'shell')!;
    // shell 的声明档位是 ask:危险命令由参数级规则再升档(tiers.ts 唯一真源)
    expect(shell.tier).toBe('ask');
    expect(shell.enabled).toBe(true);
  });

  it('关掉工具后不再出现在工具声明里', async () => {
    const res = await fetch(base + '/api/tools/read_file', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { enabled: boolean; disabledTools: string[] } };
    expect(body.data.enabled).toBe(false);
    expect(body.data.disabledTools).toContain('read_file');

    const list = await fetch(base + '/api/tools', { headers: auth() });
    const lb = await list.json() as { data: Array<{ name: string; enabled: boolean }> };
    expect(lb.data.find((t) => t.name === 'read_file')?.enabled).toBe(false);

    // 关掉的工具不进给模型的声明
    const specs = core.tools.specs().map((s) => s.name);
    expect(specs).not.toContain('read_file');
    expect(specs).toContain('write_file');
  });

  it('未知工具返回 404', async () => {
    const res = await fetch(base + '/api/tools/nope', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    expect(res.status).toBe(404);
  });

  it('重新打开后恢复', async () => {
    await fetch(base + '/api/tools/read_file', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    const list = await fetch(base + '/api/tools', { headers: auth() });
    const lb = await list.json() as { data: Array<{ name: string; enabled: boolean }> };
    expect(lb.data.find((t) => t.name === 'read_file')?.enabled).toBe(true);
    expect(core.tools.specs().map((s) => s.name)).toContain('read_file');
  });
});

describe('数据目录 API', () => {
  it('给出数据目录位置', async () => {
    const res = await fetch(base + '/api/app/paths', { headers: auth() });
    const body = await res.json() as { ok: boolean; data: { dataDir: string } };
    expect(body.ok).toBe(true);
    expect(body.data.dataDir).toContain('HermesCore');
  });
});

describe('权限角色 API', () => {
  it('安全优先角色会关掉浏览器自动化工具并开启安全模式', async () => {
    const res = await fetch(base + '/api/permissions', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'careful' })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { role: string; safeMode: boolean; disabledTools: string[] } };
    expect(body.ok).toBe(true);
    expect(body.data.role).toBe('careful');
    expect(body.data.safeMode).toBe(true);
    expect(body.data.disabledTools).toContain('browser_navigate');
    // 浏览器工具不再出现在模型声明里
    const specs = core.tools.specs().map((s) => s.name);
    expect(specs).not.toContain('browser_navigate');
  });

  it('开发者角色关闭安全模式、恢复工具可见性', async () => {
    const res = await fetch(base + '/api/permissions', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'developer' })
    });
    const body = await res.json() as { ok: boolean; data: { safeMode: boolean; disabledTools: string[] } };
    expect(body.data.safeMode).toBe(false);
    expect(body.data.disabledTools).not.toContain('browser_navigate');
    expect(core.tools.specs().map((s) => s.name)).toContain('browser_navigate');
  });
});
