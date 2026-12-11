import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import {
  createWebFetchTool, createWebSearchTool, createDuckDuckGoBackend, SearchRegistry
} from '@hermes/core/tools/builtin/web';

describe('web 工具', () => {
  // 测试用的是本机假服务器,需要放开内网访问(产品默认是禁止的)
  beforeAll(() => { process.env.HERMES_ALLOW_LOCAL_NETWORK = '1'; });

  let server: http.Server;
  let base: string;
  let hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push((req.url ?? '') + ' | ' + (req.method ?? ''));
      if (req.url?.startsWith('/page')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>页面正文内容</body></html>');
        return;
      }
      if (req.url?.startsWith('/search') || req.url?.startsWith('/html')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end([
          '<div class="result">',
          '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdoc&rut=x">示例文档</a>',
          '<a class="result__snippet">这是一个示例片段</a>',
          '</div>'
        ].join('\n'));
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    base = 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0);
  });

  afterAll(() => server.close());

  it('web_fetch 抓取网页内容', async () => {
    const t = createWebFetchTool();
    const r = await t.execute({ url: base + '/page' }, { workspaceRoot: '.', outputLimit: 65536 });
    expect(r.ok).toBe(true);
    expect(r.output).toContain('页面正文内容');
  });

  it('web_fetch 只允许 GET/HEAD,写操作被拒', async () => {
    const t = createWebFetchTool();
    const r = await t.execute({ url: base + '/page', method: 'POST' }, { workspaceRoot: '.', outputLimit: 65536 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('GET');
  });

  it('web_fetch 输出超限会截断并标记', async () => {
    const t = createWebFetchTool();
    const r = await t.execute({ url: base + '/page' }, { workspaceRoot: '.', outputLimit: 5 });
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.output.length).toBeLessThan(200);
  });

  it('web_search 走可插拔后端,解析标题/链接/摘要', async () => {
    const reg = new SearchRegistry();
    reg.register(createDuckDuckGoBackend({ baseUrl: base }));
    const t = createWebSearchTool(reg);
    const r = await t.execute({ query: '示例' }, { workspaceRoot: '.', outputLimit: 65536 });
    expect(r.ok).toBe(true);
    expect(r.output).toContain('示例文档');
    expect(r.output).toContain('https://example.com/doc');
  });

  it('后端按注册顺序取第一个可用的', async () => {
    const reg = new SearchRegistry();
    reg.register({
      id: 'none', label: '不可用', available: () => false,
      search: async () => []
    });
    reg.register(createDuckDuckGoBackend({ baseUrl: base }));
    const t = createWebSearchTool(reg);
    const r = await t.execute({ query: '示例' }, { workspaceRoot: '.', outputLimit: 65536 });
    expect(r.ok).toBe(true);
    expect(r.output).toContain('示例文档');
  });

  it('没有可用后端时给出可读错误', async () => {
    const reg = new SearchRegistry();
    const t = createWebSearchTool(reg);
    const r = await t.execute({ query: 'x' }, { workspaceRoot: '.', outputLimit: 65536 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('搜索');
  });
});
