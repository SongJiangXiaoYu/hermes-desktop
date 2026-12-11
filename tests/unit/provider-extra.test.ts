import { describe, expect, it } from 'vitest';
import http from 'node:http';
import { createOpenAIAdapter } from '@hermes/core/providers/openai';

/** 起一个假上游,返回带自定义顶层字段的 SSE。 */
async function withFakeUpstream(
  payload: Record<string, unknown>,
  fn: (base: string) => Promise<void>
): Promise<void> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('data: ' + JSON.stringify(payload) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn('http://127.0.0.1:' + port + '/v1');
  } finally {
    server.close();
  }
}

describe('OpenAI 适配器的 extraField 扩展', () => {
  it('配了 extraField 就把该顶层字段吐成 extra 事件', async () => {
    await withFakeUpstream(
      {
        choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
        xueya: { request_id: 'r1', cost_usd: 0.5 }
      },
      async (base) => {
        const adapter = createOpenAIAdapter({
          apiKey: 'k', baseUrl: base, extraField: 'xueya'
        });
        const kinds: string[] = [];
        let extra: Record<string, unknown> | null = null;
        for await (const ev of adapter.stream({ model: 'm', maxTokens: 64, messages: [] })) {
          kinds.push(ev.kind);
          if (ev.kind === 'extra') extra = ev.payload;
        }
        // 整序列断言,不只断言「含有 extra」——
        // 否则适配器丢掉 done、调换顺序、多吐 text_delta,这条用例照样绿。
        expect(kinds).toEqual(['text_delta', 'extra']);
        expect(extra).toEqual({ request_id: 'r1', cost_usd: 0.5 });
      }
    );
  });

  it('没配 extraField 就不吐 extra 事件(既有行为不变)', async () => {
    await withFakeUpstream(
      {
        choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
        xueya: { request_id: 'r1' }
      },
      async (base) => {
        const adapter = createOpenAIAdapter({ apiKey: 'k', baseUrl: base });
        const kinds: string[] = [];
        for await (const ev of adapter.stream({ model: 'm', maxTokens: 64, messages: [] })) {
          kinds.push(ev.kind);
        }
        // 不配选项时事件序列必须与改动前逐条一致
        expect(kinds).toEqual(['text_delta']);
      }
    );
  });
});
