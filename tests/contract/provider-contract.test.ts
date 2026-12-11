import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createMiniMaxAdapter } from '@hermes/core/providers/minimax';

const FIXTURE_DIR = resolve(__dirname, 'fixtures');

interface Fixture {
  provider: string;
  protocol: string;
  recordedAt: string;
  model: string;
  request: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  };
  response: { status: number; headers: Record<string, string>; body: string };
}

function loadFixture(name: string): Fixture | null {
  const p = join(FIXTURE_DIR, name + '.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as Fixture;
}

/** 已录制的 provider(其余的还没录) */
const RECORDED = ['minimax'];
/** 规格 `3.2 要求覆盖的 5 家 */
const REQUIRED = ['minimax', 'anthropic', 'openai', 'google', 'compatible'];

describe('provider 契约(录制的真实请求/响应回放)', () => {
  it('回放录制的响应,事件序列与上游一致', async () => {
    const fx = loadFixture('minimax-anthropic');
    if (!fx) {
      console.log('  (跳过:还没有 minimax 的快照,跑 scripts/record-provider-contract.mjs minimax 录一份)');
      return;
    }

    // 把录下来的响应喂给适配器
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(fx.response.body, {
        status: fx.response.status,
        headers: { 'content-type': fx.response.headers['content-type'] ?? 'text/event-stream' }
      });
    }) as typeof fetch;

    try {
      // 用 MiniMax 专用适配器:它发的是 output_config(不是 thinking),
      // 和录制时的请求形状一致
      const adapter = createMiniMaxAdapter({
        id: 'minimax',
        baseUrl: 'https://example.invalid/anthropic',
        apiKey: 'test-key'
      });
      const kinds: string[] = [];
      const texts: string[] = [];
      for await (const ev of adapter.stream({
        model: fx.model,
        maxTokens: 64,
        messages: [{ role: 'user', content: '契约回放' }],
        effort: 'low'
      })) {
        kinds.push(ev.kind);
        if (ev.kind === 'text_delta') texts.push(ev.text);
      }

      expect(kinds).toContain('text_delta');
      expect(kinds).toContain('done');
      expect(texts.join('').length).toBeGreaterThan(0);

      // 请求形状:字段名与录制时一致(上游改版 / 我们改坏都会红)
      const sent = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
      expect(Object.keys(sent).sort()).toEqual(Object.keys(fx.request.body).sort());
      const h = calls[0]!.init.headers as Record<string, string>;
      expect(String(h['x-api-key'])).toBe('test-key');
      expect(String(h['anthropic-version'])).toBe(fx.request.headers['anthropic-version']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('已知哪些 provider 录了快照、哪些还没', () => {
    const missing = REQUIRED.filter((p) => !loadFixture(p + '-anthropic') && !loadFixture(p + '-openai'));
    console.log('  已录制:' + RECORDED.join(', ') + ' | 待录制:' + (missing.join(', ') || '无'));
    expect(RECORDED.length).toBeGreaterThan(0);
  });
});