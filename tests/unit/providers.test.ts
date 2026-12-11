import { describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '@hermes/core/providers/anthropic';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { createMiniMaxAdapter, MINIMAX_MODELS } from '@hermes/core/providers/minimax';
import type { ProviderEvent } from '@hermes/core/providers/types';

const NL = String.fromCharCode(10);

function sse(...lines: string[]): string {
  return lines.map((l) => l + NL + NL).join('');
}

function mockFetch(body: string, status = 200): typeof fetch {
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); }
  });
  return (async () => new Response(stream, { status })) as unknown as typeof fetch;
}

async function collect(gen: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe('Anthropic 协议适配器', () => {
  it('解析 text_delta 为文本事件', async () => {
    globalThis.fetch = mockFetch(sse(
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}'
    ));
    const a = new AnthropicAdapter('anthropic', 'Anthropic', { baseUrl: 'https://x.test', apiKey: 'k' });
    const evs = await collect(a.stream({ model: 'm', messages: [], maxTokens: 100 }));
    expect(evs.some((e) => e.kind === 'text_delta' && e.text === '你好')).toBe(true);
    expect(evs.some((e) => e.kind === 'done' && e.stopReason === 'end_turn')).toBe(true);
    expect(evs.some((e) => e.kind === 'usage' && e.outputTokens === 12)).toBe(true);
  });

  it('解析 thinking_delta 为推理事件', async () => {
    globalThis.fetch = mockFetch(sse(
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"让我想想"}}'
    ));
    const a = new AnthropicAdapter('anthropic', 'Anthropic', { baseUrl: 'https://x.test', apiKey: 'k' });
    const evs = await collect(a.stream({ model: 'm', messages: [], maxTokens: 100 }));
    expect(evs.some((e) => e.kind === 'reasoning_delta' && e.text === '让我想想')).toBe(true);
  });

  it('累积 input_json_delta 并在 block_stop 时解析出工具输入', async () => {
    globalThis.fetch = mockFetch(sse(
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.txt\\"}"}}',
      'data: {"type":"content_block_stop","index":1}'
    ));
    const a = new AnthropicAdapter('anthropic', 'Anthropic', { baseUrl: 'https://x.test', apiKey: 'k' });
    const evs = await collect(a.stream({ model: 'm', messages: [], maxTokens: 100 }));
    const start = evs.find((e) => e.kind === 'tool_call_start');
    expect(start && start.kind === 'tool_call_start' && start.name === 'read_file').toBe(true);
    const end = evs.find((e) => e.kind === 'tool_call_end');
    expect(end && end.kind === 'tool_call_end' && end.name === 'read_file').toBe(true);
    expect(end && end.kind === 'tool_call_end' && (end.input as { path: string }).path).toBe('a.txt');
  });

  it('HTTP 错误转成 error 事件而不是抛异常', async () => {
    globalThis.fetch = mockFetch('{"error":"bad key"}', 401);
    const a = new AnthropicAdapter('anthropic', 'Anthropic', { baseUrl: 'https://x.test', apiKey: 'k' });
    const evs = await collect(a.stream({ model: 'm', messages: [], maxTokens: 100 }));
    const err = evs.find((e) => e.kind === 'error');
    expect(err && err.kind === 'error' && err.status === 401).toBe(true);
  });

  it('忽略未知事件类型(前向兼容)', async () => {
    globalThis.fetch = mockFetch(sse(
      'data: {"type":"ping"}',
      'data: {"type":"some_future_event","x":1}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}'
    ));
    const a = new AnthropicAdapter('anthropic', 'Anthropic', { baseUrl: 'https://x.test', apiKey: 'k' });
    const evs = await collect(a.stream({ model: 'm', messages: [], maxTokens: 100 }));
    expect(evs.some((e) => e.kind === 'text_delta')).toBe(true);
  });
});

describe('MiniMax 适配器', () => {
  it('使用 Anthropic 兼容端点且支持推理与工具', () => {
    const a = createMiniMaxAdapter({ id: 'minimax', apiKey: 'k' });
    expect(a.id).toBe('minimax');
    expect(a.supportsReasoning).toBe(true);
    expect(a.supportsTools).toBe(true);
  });

  it('M3.1-Flash 始终思考:用 output_config.effort 而非 thinking.disabled', async () => {
    let captured = '';
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
      captured = init?.body ?? '';
      const s = new ReadableStream({ start(c) { c.close(); } });
      return new Response(s, { status: 200 });
    }) as unknown as typeof fetch;
    const a = createMiniMaxAdapter({ id: 'minimax', apiKey: 'k' });
    await collect(a.stream({ model: 'MiniMax-M3.1-Flash', messages: [], maxTokens: 100, effort: 'low' }));
    expect(captured).toContain('output_config');
    expect(captured).toContain('"effort":"low"');
    expect(captured).not.toContain('"type":"disabled"');
  });

  it('Anthropic 原生适配器用 thinking.enabled', async () => {
    let captured = '';
    globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
      captured = init?.body ?? '';
      const s = new ReadableStream({ start(c) { c.close(); } });
      return new Response(s, { status: 200 });
    }) as unknown as typeof fetch;
    const a = new AnthropicAdapter('anthropic', 'Anthropic', { baseUrl: 'https://x.test', apiKey: 'k' });
    await collect(a.stream({ model: 'claude', messages: [], maxTokens: 100 }));
    expect(captured).toContain('"thinking"');
    expect(captured).not.toContain('output_config');
  });
});

describe('MiniMax 模型清单(自带 Key 路径)', () => {
  it('官方确认不存在的两个不列:列出来用户点了必然 404', () => {
    // M3.1-Pro —— 官方宣布过但从未发布(无日期、无规格、无价格);
    // 裸的 M3.1 —— 官网上的名字是 M3.1-Flash,没有这个模型。
    expect(MINIMAX_MODELS).not.toContain('MiniMax-M3.1-Pro');
    expect(MINIMAX_MODELS).not.toContain('MiniMax-M3.1');
  });

  it('当前在售的两个型号在清单里', () => {
    expect(MINIMAX_MODELS).toContain('MiniMax-M3.1-Flash');
    expect(MINIMAX_MODELS).toContain('MiniMax-M3');
  });

  it('发布过的旧型号仍在清单里:下架是上游的事,不替用户砍产品目录', () => {
    // 「不在当前价目页上」不等于「不存在」—— 价目页只列当前在售的型号,
    // 这些都真实发布过,可能仍然可调用。
    for (const m of [
      'MiniMax-M2.5',
      'MiniMax-M2.1',
      'MiniMax-M1',
      'MiniMax-Text-01',
      'abab6.5s-chat',
      'abab6.5-chat',
      'abab5.5-chat'
    ]) {
      expect(MINIMAX_MODELS).toContain(m);
    }
  });
});

describe('ProviderRegistry', () => {
  it('注册后可按 id 取到适配器', () => {
    const reg = new ProviderRegistry();
    reg.register('minimax', createMiniMaxAdapter);
    expect(reg.has('minimax')).toBe(true);
    expect(reg.get('minimax', { id: 'minimax', apiKey: 'k' }).id).toBe('minimax');
  });

  it('未注册的 provider 抛错', () => {
    const reg = new ProviderRegistry();
    expect(() => reg.get('nope', { id: 'nope', apiKey: 'k' })).toThrow();
  });

  it('相同配置返回同一实例', () => {
    const reg = new ProviderRegistry();
    reg.register('minimax', createMiniMaxAdapter);
    const a = reg.get('minimax', { id: 'minimax', apiKey: 'k' });
    const b = reg.get('minimax', { id: 'minimax', apiKey: 'k' });
    expect(a).toBe(b);
  });
});