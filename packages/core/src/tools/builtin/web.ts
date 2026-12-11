import { join } from 'node:path';
import type { Tool } from '../types.js';
import { assertPublicUrl } from '../../sandbox/net.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}

/** 搜索后端(可插拔):默认零配置的 DuckDuckGo,也可接 Serper / Brave / MCP */
export interface SearchBackend {
  id: string;
  label: string;
  available(): boolean;
  search(query: string, limit: number): Promise<SearchResult[]>;
}

export class SearchRegistry {
  private readonly backends: SearchBackend[] = [];

  register(backend: SearchBackend): void {
    this.backends.push(backend);
  }

  list(): SearchBackend[] {
    return [...this.backends];
  }

  /** 按注册顺序取第一个可用的后端 */
  firstAvailable(): SearchBackend | undefined {
    return this.backends.find((b) => b.available());
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** DuckDuckGo 的链接是 /l/?uddg=<编码后的真实地址> */
function unwrapDuckUrl(href: string): string {
  const m = /[?&]uddg=([^&]+)/.exec(href);
  if (!m) return href;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return href;
  }
}

export function createDuckDuckGoBackend(opts: { baseUrl?: string } = {}): SearchBackend {
  const base = (opts.baseUrl ?? 'https://html.duckduckgo.com').replace(/\/$/, '');
  return {
    id: 'duckduckgo',
    label: 'DuckDuckGo',
    available: () => true,
    async search(query, limit) {
      const res = await fetch(base + '/html/?q=' + encodeURIComponent(query), {
        headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const html = await res.text();

      const out: SearchResult[] = [];
      const linkRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
      const snippetRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
      const snippets: string[] = [];
      let sm: RegExpExecArray | null;
      while ((sm = snippetRe.exec(html)) !== null) snippets.push(stripTags(sm[1]!));

      let m: RegExpExecArray | null;
      let i = 0;
      while ((m = linkRe.exec(html)) !== null) {
        if (out.length >= limit) break;
        out.push({
          title: stripTags(m[2]!),
          url: unwrapDuckUrl(m[1]!),
          snippet: snippets[i]
        });
        i++;
      }
      return out;
    }
  };
}

/** Serper.dev(需要 key,质量更好) */
export function createSerperBackend(opts: { apiKey: string; baseUrl?: string }): SearchBackend {
  const base = (opts.baseUrl ?? 'https://google.serper.dev').replace(/\/$/, '');
  return {
    id: 'serper',
    label: 'Serper',
    available: () => Boolean(opts.apiKey),
    async search(query, limit) {
      const res = await fetch(base + '/search', {
        method: 'POST',
        headers: { 'X-API-KEY': opts.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ q: query, num: limit })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json() as { organic?: Array<{ title?: string; link?: string; snippet?: string }> };
      return (data.organic ?? []).slice(0, limit).map((o) => ({
        title: o.title ?? '',
        url: o.link ?? '',
        snippet: o.snippet
      }));
    }
  };
}

/** web_fetch:只允许 GET/HEAD(写操作走 http_request,ask 档) */
export function createWebFetchTool(): Tool {
  return {
    name: 'web_fetch',
    description: '抓取一个网页的内容(只支持 GET / HEAD)',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的网址' },
        method: { type: 'string', description: 'HTTP 方法,默认 GET' },
        maxChars: { type: 'number', description: '最多取多少字符' }
      },
      required: ['url']
    },
    async execute(args, ctx) {
      const url = String(args['url'] ?? '').trim();
      if (!url) return { ok: false, output: '', error: 'url 不能为空' };
      const method = String(args['method'] ?? 'GET').trim().toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        return { ok: false, output: '', error: 'web_fetch 只支持 GET / HEAD' };
      }
      try {
        // 内网地址不能抓:web_fetch 是 safe 档,不挡等于让模型读本机服务
        await assertPublicUrl(url);
        const limit = Number(args['maxChars']) || ctx.outputLimit;
        // 超时必须有:遇到"连上但不返回"的地址会永远挂着
        const timeout = AbortSignal.timeout(20_000);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
        // 逐跳跟随重定向,且每一跳都重新校验 ——
        // redirect:'follow' 会一路跟到任何地方:公网 302 跳到 169.254.169.254
        // 就能把云凭据原文读回来。每跳 assertPublicUrl 才能堵住这条链。
        const MAX_REDIRECTS = 5;
        let current = url;
        let res: Response | undefined;
        for (let i = 0; i <= MAX_REDIRECTS; i++) {
          const hop = await assertPublicUrl(current);
          res = await fetch(hop.toString(), {
            method,
            redirect: 'manual',
            signal,
            headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }
          });
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location');
            if (!loc) throw new Error('重定向缺少 Location');
            current = new URL(loc, hop.toString()).toString();
            continue;
          }
          break;
        }
        if (!res) throw new Error('重定向次数过多');
        if (!res.ok) {
          return { ok: false, output: '', error: 'HTTP ' + res.status + ' ' + res.statusText };
        }
        // 边读边截:整包读进内存再裁剪,20MB 的响应就能把常驻进程顶爆
        let text = '';
        let truncated = false;
        const reader = res.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            if (text.length > limit) { text = text.slice(0, limit); truncated = true; break; }
          }
          if (!truncated) text += decoder.decode();
        } else {
          text = (await res.text()).slice(0, limit);
        }
        return { ok: true, output: text.slice(0, limit), truncated };
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
    }
  };
}

/** web_search:走可插拔后端 */
export function createWebSearchTool(registry: SearchRegistry): Tool {
  return {
    name: 'web_search',
    description: '联网搜索,返回标题/链接/摘要',
    defaultTier: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'number', description: '返回条数,默认 5' }
      },
      required: ['query']
    },
    async execute(args) {
      const query = String(args['query'] ?? '').trim();
      if (!query) return { ok: false, output: '', error: 'query 不能为空' };
      const backend = registry.firstAvailable();
      if (!backend) {
        return { ok: false, output: '', error: '没有可用的搜索后端,请在设置里配置' };
      }
      const limit = Number(args['limit']) || 5;
      try {
        const results = await backend.search(query, limit);
        if (results.length === 0) {
          return { ok: true, output: '(没有搜索到结果)', backend: backend.label };
        }
        const lines = results.map(
          (r, i) => (i + 1) + '. ' + r.title + '\n   ' + r.url + (r.snippet ? '\n   ' + r.snippet : '')
        );
        return { ok: true, output: lines.join('\n'), backend: backend.label };
      } catch (err) {
        return {
          ok: false,
          output: '',
          error: '搜索失败(' + backend.label + '):' + (err instanceof Error ? err.message : String(err))
        };
      }
    }
  };
}

/** 搜索结果落文件(便于 Agent 后续引用) */
export function searchResultsPath(workspaceRoot: string, query: string): string {
  const safe = query.replace(/[^\w一-鿿]+/g, '-').slice(0, 40) || 'search';
  return join(workspaceRoot, 'search-' + safe + '.md');
}
