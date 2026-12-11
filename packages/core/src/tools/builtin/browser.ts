import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Tool } from '../types.js';
import { resolveInWorkspace } from '../../sandbox/paths.js';
import { assertPublicUrl } from '../../sandbox/net.js';

type ChromiumType = {
  launch(opts: Record<string, unknown>): Promise<{
    newPage(): Promise<PageLike>;
    close(): Promise<void>;
  }>;
};

interface PageLike {
  // Playwright 的 Response.status 是方法,不是数字;两种都兼容
  goto(url: string, opts?: Record<string, unknown>): Promise<{ status?: number | (() => number) }>;
  title(): Promise<string>;
  content(): Promise<string>;
  click(selector: string): Promise<void>;
  fill(selector: string, text: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  screenshot(opts: { path: string }): Promise<Buffer>;
  evaluate<T>(fn: () => T): Promise<T>;
  isClosed(): boolean;
  close(): Promise<void>;
  /** 请求拦截(用于重定向逐跳复检) */
  route(
    pattern: string,
    handler: (route: {
      request(): { url(): string; resourceType(): string };
      abort(): Promise<void>;
      continue(): Promise<void>;
    }) => Promise<void> | void
  ): Promise<void>;
}

async function loadChromium(): Promise<ChromiumType> {
  try {
    const mod = await import('playwright-core');
    return (mod as unknown as { chromium: ChromiumType }).chromium;
  } catch (err) {
    throw new Error(
      '浏览器自动化不可用(未安装 playwright-core):' +
      (err instanceof Error ? err.message : String(err))
    );
  }
}

/** 浏览器会话:懒启动 chromium,所有 browser_* 工具共用一个页面 */
export class BrowserSession {
  private browser: { newPage(): Promise<PageLike>; close(): Promise<void> } | null = null;
  private current: PageLike | null = null;

  constructor(private readonly opts: { launchOptions?: Record<string, unknown> } = {}) {}

  async page(): Promise<PageLike> {
    if (this.current && !this.current.isClosed()) return this.current;
    const chromium = await loadChromium();
    try {
      this.browser = await chromium.launch({
        headless: true,
        ...(this.opts.launchOptions ?? {})
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 干净机器上最常见的是"没装浏览器内核",给一句能照着做的话
      if (/Executable doesn't exist|browserType\.launch|ENOENT/i.test(msg)) {
        throw new Error(
          '浏览器内核没装:找不到 Chromium 可执行文件。' +
          '在终端执行 npx playwright install chromium 装一次(约 150 MB),' +
          '之后 browser_* 工具就能用了。原始错误:' + msg.slice(0, 160)
        );
      }
      throw err;
    }
    this.current = await this.browser.newPage();
    // 每个请求(含重定向后的每一跳)都重新校验目标地址。
    // 顶层导航一旦 302 到内网 / 云元数据,playwright 会自动跟过去 —— 不拦就等于
    // 给了 safe 档的 browser_navigate 一把读内网的钥匙。只拦 document,子资源不动。
    await this.current.route('**/*', async (route) => {
      try {
        const req = route.request();
        if (req.resourceType() === 'document') {
          await assertPublicUrl(req.url());
        }
        await route.continue();
      } catch {
        await route.abort();
      }
    });
    return this.current;
  }

  async close(): Promise<void> {
    // 关闭必须有时限:页面卡住(比如还有 pending 导航)时 close() 会一直挂着。
    // Core 关停会 await 这里,挂住就等于整个内核退不出去。
    const withTimeout = async (p: Promise<unknown> | undefined): Promise<void> => {
      if (!p) return;
      await Promise.race([
        p.catch(() => { /* 忽略 */ }),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3000);
          if (typeof t.unref === 'function') t.unref();
        })
      ]);
    };
    await withTimeout(this.current?.close());
    await withTimeout(this.browser?.close());
    this.current = null;
    this.browser = null;
  }
}

function textOf(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createBrowserTools(session: BrowserSession): Tool[] {
  const navigate: Tool = {
    name: 'browser_navigate',
    description: '在浏览器里打开一个网址',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '要打开的网址' } },
      required: ['url']
    },
    async execute(args) {
      const url = String(args['url'] ?? '').trim();
      if (!url) return { ok: false, output: '', error: 'url 不能为空' };
      try {
        // 内网地址不能导航:同样是 safe 档
        await assertPublicUrl(url);
        const page = await session.page();
        const resp = await page.goto(url, { waitUntil: 'domcontentloaded' });
        const title = await page.title();
        // resp.status 在 Playwright 里是方法,不是数字
        const status = typeof resp?.status === 'function' ? resp.status() : (resp?.status ?? '?');
        return {
          ok: true,
          output: '已打开 ' + url + '(状态 ' + status + ')\n标题:' + title
        };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const read: Tool = {
    name: 'browser_read',
    description: '读取当前页面的可见文本',
    defaultTier: 'safe',
    inputSchema: { type: 'object', properties: {} },
    async execute(args, ctx) {
      try {
        const page = await session.page();
        const html = await page.content();
        const text = textOf(html);
        // 输入框的当前值不在 HTML 里,单独读出来。
        // 密码框/信用卡等敏感字段只给掩码,绝不把当前值明文带进模型上下文 ——
        // 否则 browser_read 会把用户输入的密码抄走并落库。
        const fields = await page.evaluate(() => {
          // 这段代码在浏览器上下文里跑,Core 侧没有 DOM 类型,所以用 any
          const doc = (globalThis as unknown as { document?: any }).document;
          const out: string[] = [];
          if (!doc) return out;
          const list = doc.querySelectorAll('input, textarea, select');
          const sensitiveType = new Set(['password', 'email', 'tel', 'number', 'url']);
          const sensitiveAc = /cc-|card|password|email|tel|one-time|otp/i;
          for (const el of Array.from(list as ArrayLike<any>)) {
            const id = el.getAttribute('id') || el.getAttribute('name') ||
              String(el.tagName ?? '').toLowerCase();
            const type = String(el.getAttribute('type') ?? '').toLowerCase();
            const ac = String(el.getAttribute('autocomplete') ?? '');
            const value = el.value ? String(el.value) : '';
            if (!value) continue;
            const sensitive =
              type === 'password' ||
              (sensitiveType.has(type) && sensitiveAc.test(ac)) ||
              sensitiveAc.test(ac);
            out.push(id + '=' + (sensitive ? '******' : value));
          }
          return out;
        });
        const full = fields.length > 0 ? text + '\n[输入框] ' + fields.join('  ') : text;
        const clipped = full.slice(0, ctx.outputLimit);
        return { ok: true, output: clipped, truncated: clipped.length < full.length };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const click: Tool = {
    name: 'browser_click',
    description: '点击当前页面的某个元素(CSS 选择器)',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: { selector: { type: 'string', description: 'CSS 选择器' } },
      required: ['selector']
    },
    async execute(args) {
      const selector = String(args['selector'] ?? '').trim();
      if (!selector) return { ok: false, output: '', error: 'selector 不能为空' };
      try {
        const page = await session.page();
        await page.click(selector);
        return { ok: true, output: '已点击 ' + selector };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const fill: Tool = {
    name: 'browser_fill',
    description: '清空并填写某个输入框(CSS 选择器)',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS 选择器' },
        text: { type: 'string', description: '要填入的文本' }
      },
      required: ['selector', 'text']
    },
    async execute(args) {
      const selector = String(args['selector'] ?? '').trim();
      const text = String(args['text'] ?? '');
      if (!selector) return { ok: false, output: '', error: 'selector 不能为空' };
      try {
        const page = await session.page();
        await page.fill(selector, text);
        return { ok: true, output: '已填写 ' + selector };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const typeTool: Tool = {
    name: 'browser_type',
    description: '在某个输入框里逐字输入',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS 选择器' },
        text: { type: 'string', description: '要输入的文本' }
      },
      required: ['selector', 'text']
    },
    async execute(args) {
      const selector = String(args['selector'] ?? '').trim();
      const text = String(args['text'] ?? '');
      if (!selector) return { ok: false, output: '', error: 'selector 不能为空' };
      try {
        const page = await session.page();
        await page.type(selector, text);
        return { ok: true, output: '已输入 ' + selector };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const screenshot: Tool = {
    name: 'browser_screenshot',
    description: '给当前页面截图,存成 PNG 文件',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '保存路径(相对工作区)' } }
    },
    async execute(args, ctx) {
      try {
        const page = await session.page();
        const rel = String(args['path'] ?? '').trim() ||
          join('screenshots', 'shot-' + Date.now() + '.png');
        // 截图路径必须过沙箱:它是 safe 档,不校验等于给了模型任意路径写文件
        const target = resolveInWorkspace(ctx.workspaceRoot, rel);
        if (!target.ok) return { ok: false, output: '', error: target.error };
        const abs = target.path!;
        mkdirSync(join(abs, '..'), { recursive: true });
        await page.screenshot({ path: abs });
        return { ok: true, output: '已保存:' + abs };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };

  const closeTool: Tool = {
    name: 'browser_close',
    description: '关闭浏览器',
    defaultTier: 'safe',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      await session.close();
      return { ok: true, output: '浏览器已关闭' };
    }
  };

  return [navigate, read, click, fill, typeTool, screenshot, closeTool];
}
