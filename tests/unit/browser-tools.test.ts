import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserSession, createBrowserTools } from '@hermes/core/tools/builtin/browser';

describe('浏览器工具(Playwright 真浏览器)', () => {
  // 测试用的是本机假服务器,需要放开内网访问(产品默认是禁止的)
  beforeAll(() => { process.env.HERMES_ALLOW_LOCAL_NETWORK = '1'; });

  let server: http.Server;
  let base: string;
  let ws: string;
  const session = new BrowserSession();
  const tools = createBrowserTools(session);
  const get = (n: string) => tools.find((t) => t.name === n)!;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end([
        '<html><head><title>测试页</title></head><body>',
        '<h1>你好世界</h1>',
        '<input id="q" />',
        '<button id="go" onclick="document.title=\'点过了\'">点我</button>',
        '</body></html>'
      ].join(''));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    base = 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0);
    ws = mkdtempSync(join(tmpdir(), 'hermes-br-'));
  });

  afterAll(async () => {
    await session.close();
    server.close();
    try { rmSync(ws, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('browser_navigate 打开页面', async () => {
    const r = await get('browser_navigate').execute({ url: base }, { workspaceRoot: ws, outputLimit: 65536 });
    expect(r.ok).toBe(true);
    expect(r.output).toContain('测试页');
  });

  it('browser_read 能读到页面文本', async () => {
    await get('browser_navigate').execute({ url: base }, { workspaceRoot: ws, outputLimit: 65536 });
    const r = await get('browser_read').execute({}, { workspaceRoot: ws, outputLimit: 65536 });
    expect(r.ok).toBe(true);
    expect(r.output).toContain('你好世界');
  });

  it('browser_fill 填输入框', async () => {
    await get('browser_navigate').execute({ url: base }, { workspaceRoot: ws, outputLimit: 65536 });
    const r = await get('browser_fill').execute(
      { selector: '#q', text: '填进去的内容' }, { workspaceRoot: ws, outputLimit: 65536 }
    );
    expect(r.ok).toBe(true);
    const read = await get('browser_read').execute({}, { workspaceRoot: ws, outputLimit: 65536 });
    expect(read.output).toContain('填进去的内容');
  });

  it('browser_click 点按钮', async () => {
    await get('browser_navigate').execute({ url: base }, { workspaceRoot: ws, outputLimit: 65536 });
    const r = await get('browser_click').execute(
      { selector: '#go' }, { workspaceRoot: ws, outputLimit: 65536 }
    );
    expect(r.ok).toBe(true);
  });

  it('browser_screenshot 真的产出 PNG 文件', async () => {
    await get('browser_navigate').execute({ url: base }, { workspaceRoot: ws, outputLimit: 65536 });
    const r = await get('browser_screenshot').execute({}, { workspaceRoot: ws, outputLimit: 65536 });
    expect(r.ok).toBe(true);
    const file = String(r.output).split('\n')[0]!.replace(/^已保存:\s*/, '').trim();
    expect(existsSync(file)).toBe(true);
    const buf = readFileSync(file);
    expect(buf.subarray(1, 4).toString()).toBe('PNG');
  });

  it('浏览器不可用时给出可读错误而不是崩溃', async () => {
    const broken = new BrowserSession({
      launchOptions: { executablePath: '/no/such/chrome-binary-xyz' }
    });
    const t = createBrowserTools(broken).find((x) => x.name === 'browser_navigate')!;
    const r = await t.execute({ url: base }, { workspaceRoot: ws, outputLimit: 65536 });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    await broken.close();
  });
});
