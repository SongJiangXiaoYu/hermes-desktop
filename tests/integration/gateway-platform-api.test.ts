import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, type CoreHandle } from '@hermes/core';

let core: CoreHandle;
let base: string;
const auth = () => ({ authorization: 'Bearer ' + core.token });

/**
 * 本地假网关 —— 所有 HTTP 类网关平台(Slack / Discord / 飞书 / 企业微信)都打到它。
 *
 * 为什么必须有这个东西:
 *   HTTP 类平台的**默认基址是生产端点**(packages/core/src/gateway/http.ts 里
 *   Slack 默认 https://slack.com/api、Discord 默认 https://discord.com/api/v10 …)。
 *   这个文件里存了平台凭据 → 适配器被注册 → 网关每 2 秒轮询一次 →
 *   **每次跑测试都真的去问 Slack 要消息**(而且用的是一个假 token,注定 401)。
 *   日常跑测试不该发到任何生产端点 —— 跟 real-model 那组一个病。
 *
 * 所以:基址一律钉到本机的假服务(见下面 beforeAll 里的 HERMES_GATEWAY_BASE_URL),
 * 并且把每一次 fetch 的目标地址都记下来,最后断言「没有一条离开本机」。
 */
const stubHits: Array<{ method: string; url: string; host: string | undefined }> = [];
let stubServer: http.Server | null = null;

/** 每一次 fetch 的目标地址 —— 用来断言「没有请求离开本机」 */
const observedFetchUrls: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (
  ...args: Parameters<typeof globalThis.fetch>
): Promise<Awaited<ReturnType<typeof globalThis.fetch>>> => {
  try {
    const input = args[0];
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : String((input as { url?: string }).url ?? '');
    observedFetchUrls.push(url);
  } catch {
    // 记不下来也不能挡住请求
  }
  return originalFetch(...args);
}) as typeof globalThis.fetch;

/** 只算本机地址 */
function isLoopback(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url);
}

interface PlatformRow {
  id: string;
  label: string;
  configured: boolean;
  filled: string[];
  fields: Array<{ key: string; secret: boolean; required: boolean }>;
}

const listPlatforms = async (): Promise<PlatformRow[]> => {
  const res = await fetch(base + '/api/gateway/platforms', { headers: auth() });
  const body = await res.json() as { ok: boolean; data: PlatformRow[] };
  expect(body.ok).toBe(true);
  return body.data;
};

beforeAll(async () => {
  // 假网关:Slack/Discord 的轮询都会落到这里
  stubServer = http.createServer((req, res) => {
    stubHits.push({ method: req.method ?? '', url: req.url ?? '', host: req.headers.host });
    res.writeHead(200, { 'content-type': 'application/json' });
    // Slack 与 Discord 的解析都吃这个形状:ok:true + 空消息列表
    res.end(JSON.stringify({ ok: true, messages: [] }));
  });
  await new Promise<void>((r) => stubServer!.listen(0, '127.0.0.1', () => r()));
  const addr = stubServer.address();
  const stubPort = typeof addr === 'object' && addr ? addr.port : 0;
  // 关键:把 HTTP 类网关平台的基址钉到本机 —— core 注册适配器时读的就是它
  // (packages/core/src/index.ts:syncGatewayAdapters)。
  process.env.HERMES_GATEWAY_BASE_URL = 'http://127.0.0.1:' + stubPort;
});

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-it-gwcfg-'));
  core = await startCore({
    dbFile: join(dir, 'it-gwcfg.db'),
    credentialsDir: join(dir, 'creds')
  });
  base = 'http://127.0.0.1:' + core.port;
});

afterAll(async () => {
  await core?.close();
  await new Promise<void>((r) => {
    if (!stubServer) { r(); return; }
    stubServer.close(() => r());
  });
  globalThis.fetch = originalFetch;
  delete process.env.HERMES_GATEWAY_BASE_URL;
});

describe('网关平台配置 API', () => {
  it('列出全部 7 个平台及其字段', async () => {
    const rows = await listPlatforms();
    expect(rows.map((r) => r.id)).toEqual([
      'telegram', 'discord', 'slack', 'feishu', 'wecom', 'email', 'ws'
    ]);
    const discord = rows.find((r) => r.id === 'discord')!;
    expect(discord.fields.map((f) => f.key)).toEqual(['token', 'chatId']);
    expect(discord.configured).toBe(false);
  });

  it('平台清单不回显任何密钥值', async () => {
    await fetch(base + '/api/gateway/platforms/slack', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { token: 'xoxb-secret-value', chatId: 'C1' } })
    });
    const res = await fetch(base + '/api/gateway/platforms', { headers: auth() });
    const text = await res.text();
    expect(text).not.toContain('xoxb-secret-value');
    const rows = await listPlatforms();
    expect(rows.find((r) => r.id === 'slack')?.filled).toEqual(['token', 'chatId']);
  });

  it('网关轮询只打本机:不会发往 slack.com', async () => {
    // 网关每 2 秒轮询一次;等它把 Slack 的轮询打到**本地假服务**上。
    // 轮询路径真的跑过了(不是被跳过、不是被藏起来)——
    // 断言的是「它打到了本机」,不是「它没跑」。
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (stubHits.some((h) => h.url.startsWith('/conversations.history'))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const slackPoll = stubHits.find((h) => h.url.startsWith('/conversations.history'));
    expect(
      slackPoll,
      '网关没有把 Slack 轮询打到本地假服务 —— 这条路径要么没跑,要么跑去了生产端点'
    ).toBeTruthy();
    expect(slackPoll!.host).toContain('127.0.0.1');

    // 这个文件跑到现在为止,每一次 fetch 都只该发往本机
    const external = observedFetchUrls.filter((u) => !isLoopback(u));
    expect(external, '有请求离开了本机:' + external.join(' , ')).toEqual([]);
  });

  it('保存后平台变为已配置,适配器被注册', async () => {
    const res = await fetch(base + '/api/gateway/platforms/discord', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { token: 'bot-token', chatId: 'chan-1' } })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { configured: boolean; saved: string[] } };
    expect(body.ok).toBe(true);
    expect(body.data.configured).toBe(true);
    expect(body.data.saved.sort()).toEqual(['chatId', 'token']);

    const rows = await listPlatforms();
    expect(rows.find((r) => r.id === 'discord')?.configured).toBe(true);

    const gw = await fetch(base + '/api/gateway', { headers: auth() });
    const gb = await gw.json() as { data: { adapters: Array<{ id: string }>; platforms: PlatformRow[] } };
    expect(gb.data.adapters.map((a) => a.id)).toContain('discord');
    expect(gb.data.platforms.length).toBe(7);
  });

  it('空值不覆盖已存的字段(改端口不会把密码清掉)', async () => {
    await fetch(base + '/api/gateway/platforms/email', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({
        // 主机写回环地址:写 smtp.test.local 的话,适配器会去解析这个域名 ——
        // 那是一次真 outbound 的 DNS 查询。测试不该往本机外发任何东西。
        fields: { host: '127.0.0.1', from: 'bot@test.local', to: 'me@test.local', password: 'keep-me' }
      })
    });
    const res = await fetch(base + '/api/gateway/platforms/email', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { port: '2525', password: '' } })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { saved: string[] } };
    expect(body.data.saved).toEqual(['port']);

    const rows = await listPlatforms();
    const email = rows.find((r) => r.id === 'email')!;
    expect(email.filled).toContain('password');
    expect(email.filled).toContain('port');
    expect(email.configured).toBe(true);
  });

  it('clear 列表能单独清掉某一项', async () => {
    const res = await fetch(base + '/api/gateway/platforms/email', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ clear: ['password'] })
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { cleared: string[] } };
    expect(body.data.cleared).toEqual(['password']);
    const rows = await listPlatforms();
    expect(rows.find((r) => r.id === 'email')?.filled).not.toContain('password');
  });

  it('删掉平台全部配置后适配器被注销', async () => {
    const del = await fetch(base + '/api/gateway/platforms/discord', {
      method: 'DELETE', headers: auth()
    });
    expect(del.status).toBe(200);
    const rows = await listPlatforms();
    expect(rows.find((r) => r.id === 'discord')?.configured).toBe(false);
    const gw = await fetch(base + '/api/gateway', { headers: auth() });
    const gb = await gw.json() as { data: { adapters: Array<{ id: string }> } };
    expect(gb.data.adapters.map((a) => a.id)).not.toContain('discord');
  });

  it('未知平台返回 404', async () => {
    const res = await fetch(base + '/api/gateway/platforms/nope', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { token: 'x' } })
    });
    expect(res.status).toBe(404);
  });

  it('规格外的字段被忽略(不会写进凭据文件)', async () => {
    const res = await fetch(base + '/api/gateway/platforms/discord', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { token: 't', evil: 'boom' } })
    });
    const body = await res.json() as { data: { saved: string[] } };
    expect(body.data.saved).toEqual(['token']);
  });
});

describe('更新检查 API', () => {
  it('返回版本与更新源', async () => {
    const res = await fetch(base + '/api/app/version', { headers: auth() });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { version: string; updateManifestUrl: string } };
    expect(body.ok).toBe(true);
    expect(body.data.version).toBeTruthy();
    expect(body.data.updateManifestUrl).toBe('');
  });

  it('没配更新源时如实返回"没配"', async () => {
    const res = await fetch(base + '/api/app/update-check', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { ok: boolean; error: string } };
    expect(body.ok).toBe(true);
    expect(body.data.ok).toBe(false);
    expect(body.data.error).toContain('更新源');
  });

  it('配上更新源后能查出有新版,并把源记住', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '99.0.0', notes: '大版本' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    const port = typeof a === 'object' && a ? a.port : 0;

    try {
      // 更新源现在只能通过独立的 update-source 接口显式设置 ——
      // 不再允许 update-check 的请求体顺手改写(那是个安全漏洞)。
      const src = await fetch(base + '/api/app/update-source', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ manifestUrl: 'http://127.0.0.1:' + port + '/latest.json' })
      });
      expect((await src.json() as { ok: boolean }).ok).toBe(true);

      const res = await fetch(base + '/api/app/update-check', {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: '{}'
      });
      const body = await res.json() as { data: { ok: boolean; hasUpdate: boolean; latest: string } };
      expect(body.data.ok).toBe(true);
      expect(body.data.hasUpdate).toBe(true);
      expect(body.data.latest).toBe('99.0.0');

      // 更新源被记住,下次不带参数也能查
      const v = await fetch(base + '/api/app/version', { headers: auth() });
      const vb = await v.json() as { data: { updateManifestUrl: string } };
      expect(vb.data.updateManifestUrl).toContain('127.0.0.1');
    } finally {
      server.close();
    }
  });
});
