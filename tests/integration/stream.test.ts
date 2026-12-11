import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';

const NL = String.fromCharCode(10);

/**
 * 起一个假的 provider 服务器,严格按 Anthropic SSE 格式发事件。
 * 验证真实链路:Core -> HTTP -> SSE 解析 -> 事件总线 -> WS -> UI。
 * 上游换成本地可控服务器(用于无真实 API Key 时的自动化验证)。
 */
function startFakeProvider(): Promise<{ url: string; close: () => void; getLastBody: () => string }> {
  let lastBody = '';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      lastBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (obj: unknown) => { res.write('data: ' + JSON.stringify(obj) + NL + NL); };
      send({ type: 'message_start', message: { usage: { input_tokens: 42, output_tokens: 0 } } });
      send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '用户问了个简单问题,直接答。' } });
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'content_block_start', index: 1, content_block: { type: 'text' } });
      for (const ch of ['1', '+', '1', '=', '2']) {
        send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ch } });
      }
      send({ type: 'content_block_stop', index: 1 });
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } });
      send({ type: 'message_stop' });
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: 'http://127.0.0.1:' + port,
        close: () => server.close(),
        getLastBody: () => lastBody
      });
    });
  });
}

describe('真实流式对话闭环(本地 SSE 服务器模拟上游)', () => {
  let core: CoreHandle;
  let fake: { url: string; close: () => void; getLastBody: () => string };
  const events: Array<{ kind: string; [k: string]: unknown }> = [];

  beforeAll(async () => {
    const f = '<LOCAL_PATH>';
    for (const s of ['', '-wal', '-shm']) {
      try { rmSync(f + s); } catch { /* 忽略 */ }
    }
    fake = await startFakeProvider();
    core = await startCore({ dbFile: f });
    core.bus.subscribe((e) => { events.push(e.event as never); });
    core.credentials.set('minimax', 'test-key');
  });

  afterAll(async () => {
    fake?.close();
    await core?.close();
  });

  const mkSession = async (title: string): Promise<string> => {
    const created = await fetch('http://127.0.0.1:' + core.port + '/api/sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ title })
    });
    const cb = await created.json() as { data: { id: string } };
    return cb.data.id;
  };

  it('一轮对话产生完整的推理 + 文本事件流', async () => {
    events.length = 0;
    const sid = await mkSession('流式测试');
    await core.runner.run({
      sessionId: sid,
      primary: { id: 'minimax', apiKey: 'test-key', baseUrl: fake.url, model: 'MiniMax-M3.1-Flash' },
      effort: 'low'
    });
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('reasoning_delta');
    expect(kinds).toContain('text_delta');
    expect(kinds).toContain('done');
    const reasoning = events.filter((e) => e.kind === 'reasoning_delta')
      .map((e) => String(e.delta)).join('');
    expect(reasoning).toContain('直接答');
    const text = events.filter((e) => e.kind === 'text_delta')
      .map((e) => String(e.delta)).join('');
    expect(text).toBe('1+1=2');
  });

  it('助手回复与推理落库,可读回', async () => {
    const rows = core.db.prepare(
      "SELECT role, content, reasoning FROM messages WHERE role = 'assistant' ORDER BY seq"
    ).all() as unknown as Array<{ role: string; content: string; reasoning: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.content).toBe('1+1=2');
    expect(rows[0]!.reasoning).toContain('直接答');
  });

  it('请求体带 output_config.effort 而非 thinking.disabled', async () => {
    const sid = await mkSession('effort 测试');
    await core.runner.run({
      sessionId: sid,
      primary: { id: 'minimax', apiKey: 'test-key', baseUrl: fake.url, model: 'MiniMax-M3.1-Flash' },
      effort: 'low'
    });
    const body = fake.getLastBody();
    expect(body).toContain('output_config');
    expect(body).toContain('"effort":"low"');
    expect(body).not.toContain('"type":"disabled"');
  });

  it('未配置 API Key 时 chat 接口返回 401', async () => {
    core.credentials.remove('minimax');
    const sid = await mkSession('无 key');
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/sessions/' + sid + '/chat', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'hi' })
    });
    expect(res.status).toBe(401);
    core.credentials.set('minimax', 'test-key');
  });
});