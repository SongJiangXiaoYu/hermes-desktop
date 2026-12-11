import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { ROUTER_MODELS } from '../../apps/router/src/models.js';
import {
  ANTHROPIC_VERSION,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  toAnthropicCall,
  translateAnthropicEvent
} from '../../apps/router/src/anthropic.js';

/**
 * Anthropic 原生那一档:请求要翻译、事件要翻译回来。
 *
 * 客户端只认 OpenAI 兼容 —— 它不知道上游是谁。
 * 所以这一档要验证两件事:
 * 1. 发出去的请求是 Anthropic 的形状(system 单独、max_tokens 必填、x-api-key 头);
 * 2. 回来的 Anthropic 事件,到客户端那里是 OpenAI 的形状。
 */

describe('Anthropic 请求翻译', () => {
  it('system 消息单独放进 system 字段(Anthropic 没有 system 消息)', () => {
    const call = toAnthropicCall({
      model: 'claude-sonnet-4-20250514',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.com/v1',
      body: {
        messages: [
          { role: 'system', content: '你是助手' },
          { role: 'user', content: '你好' },
          { role: 'assistant', content: '在' },
          { role: 'user', content: '继续' }
        ]
      }
    });
    expect(call.url).toBe('https://api.anthropic.com/v1/messages');
    expect(call.headers['x-api-key']).toBe('k');
    expect(call.headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
    expect(call.headers['authorization']).toBeUndefined();
    const body = call.body as { system?: string; messages: Array<{ role: string }> };
    expect(body.system).toBe('你是助手');
    expect(body.messages.length).toBe(3);
    expect(body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('max_tokens 是 Anthropic 的必填项 —— 客户端没给就补上', () => {
    const call = toAnthropicCall({
      model: 'm',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.com/v1',
      body: { messages: [{ role: 'user', content: 'hi' }] }
    });
    expect((call.body as { max_tokens: number }).max_tokens).toBe(DEFAULT_ANTHROPIC_MAX_TOKENS);
  });

  it('客户端给了 max_tokens 就用它的', () => {
    const call = toAnthropicCall({
      model: 'm',
      apiKey: 'k',
      baseUrl: 'https://api.anthropic.com/v1',
      body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 128 }
    });
    expect((call.body as { max_tokens: number }).max_tokens).toBe(128);
  });
});


describe('Anthropic 那一档走端到端', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: http.Server;
  let upstreamPort = 0;
  let token = '';
  let base = '';
  /** 假上游收到的请求(路径、头、body) */
  let seen: { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> } | null = null;

  /**
   * 临时打开一个 Anthropic 型号。
   *
   * 这个用例测的是**适配层**(请求形状 + 事件翻译),不是「某个型号还活着」。
   * claude-sonnet-4 官方已退役(2026-04-14 退役、2026-06-15 停用),
   * 模型表里是停用的 —— 在第一方 API 上调它会直接报错,所以不进候选池。
   *
   * 这里把它打开,是为了让适配层仍然有端到端覆盖:
   * 将来换上在售的型号,这条用例照样成立。
   */
  const sonnet = ROUTER_MODELS.find((m) => m.id === 'claude-sonnet-4');
  const sonnetWasEnabled = sonnet?.enabled ?? false;

  beforeAll(async () => {
    expect(sonnet, '模型表里要有 claude-sonnet-4 这一条').toBeTruthy();
    sonnet!.enabled = true;
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-anthropic-'));
    upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += String(c); });
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* 记下来就行 */ }
        seen = { path: req.url ?? '', headers: req.headers, body: parsed };
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const ev = (name: string, data: unknown): string =>
          'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n';
        res.write(ev('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 12, cache_read_input_tokens: 0 } }
        }));
        res.write(ev('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '你好' }
        }));
        res.write(ev('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { input_tokens: 12, output_tokens: 6 }
        }));
        res.write(ev('message_stop', { type: 'message_stop' }));
        res.end();
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    upstreamPort = (upstream.address() as { port: number }).port;
    // 只配 Anthropic 一家:escalate 角色只允许旗舰档 → 选中的就是 Anthropic 那一档。
    process.env.YUEYA_UPSTREAM_KEY_ANTHROPIC = 'fake-anthropic-key';
    process.env.YUEYA_UPSTREAM_BASE_URL_ANTHROPIC =
      'http://127.0.0.1:' + upstreamPort + '/v1';
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    token = createAccount(router.db, { label: '测试', quotaUsd: 5 }).token;
  });

  afterAll(async () => {
    sonnet!.enabled = sonnetWasEnabled;
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_KEY_ANTHROPIC;
    delete process.env.YUEYA_UPSTREAM_BASE_URL_ANTHROPIC;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('发出去的是 Anthropic 的请求(路径、鉴权头、system 分开)', async () => {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/escalate',
        messages: [
          { role: 'system', content: '你是助手' },
          { role: 'user', content: '你好' }
        ],
        stream: true
      })
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(seen).toBeTruthy();
    expect(seen!.path).toBe('/v1/messages');
    expect(seen!.headers['x-api-key']).toBe('fake-anthropic-key');
    expect(seen!.headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
    expect((seen!.body as { system?: string }).system).toBe('你是助手');
    expect((seen!.body as { max_tokens: number }).max_tokens).toBeGreaterThan(0);
  });

  it('客户端收到的是 OpenAI 形状的流(它不知道上游是谁)', async () => {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'yueya/escalate',
        messages: [{ role: 'user', content: '你好' }],
        stream: true
      })
    });
    const text = await res.text();
    expect(text).toContain('"delta":{"content":"你好"}');
    expect(text).toContain('"finish_reason":"end_turn"');
    // Anthropic 的事件行不该出现在给客户端的流里
    expect(text).not.toContain('event: content_block_delta');
    // 路由器自己的元数据行照旧在末尾
    expect(text).toContain('xueya');
  });
});
describe('Anthropic 事件翻译', () => {
  it('正文增量 → OpenAI 的 delta.content', () => {
    const t = translateAnthropicEvent(JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: '你好' }
    }));
    expect(t.chunks.length).toBe(1);
    const chunk = t.chunks[0] as { choices: Array<{ delta: { content: string } }> };
    expect(chunk.choices[0]!.delta.content).toBe('你好');
  });

  it('结束事件带出结束原因与用量', () => {
    const t = translateAnthropicEvent(JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { input_tokens: 25, output_tokens: 15 }
    }));
    const chunk = t.chunks[0] as {
      choices: Array<{ finish_reason: string }>;
      usage: { prompt_tokens: number; completion_tokens: number }
    };
    expect(chunk.choices[0]!.finish_reason).toBe('end_turn');
    expect(chunk.usage.prompt_tokens).toBe(25);
    expect(chunk.usage.completion_tokens).toBe(15);
    expect(t.usage?.inputTokens).toBe(25);
  });

  it('缓存命中的输入也要报出来(否则按标准输入价记,多收用户的钱)', () => {
    const t = translateAnthropicEvent(JSON.stringify({
      type: 'message_start',
      message: { usage: { input_tokens: 100, cache_read_input_tokens: 80 } }
    }));
    expect(t.usage?.inputTokens).toBe(100);
    expect(t.usage?.cacheReadTokens).toBe(80);
  });

  it('转不出来的(ping、思考增量)不产出块', () => {
    expect(translateAnthropicEvent(JSON.stringify({ type: 'ping' })).chunks.length).toBe(0);
    expect(translateAnthropicEvent('not json').chunks.length).toBe(0);
    expect(translateAnthropicEvent(JSON.stringify({
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: '…' }
    })).chunks.length).toBe(0);
  });
});
