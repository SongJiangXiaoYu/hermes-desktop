import { describe, expect, it } from 'vitest';
import http from 'node:http';
import { createOpenAIAdapter } from '@hermes/core/providers/openai';
import { createGoogleAdapter } from '@hermes/core/providers/google';

const NL = String.fromCharCode(10);

function sseServer(lines: string[]): Promise<{ url: string; close: () => void; bodies: () => string[] }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const l of lines) res.write('data: ' + l + NL + NL);
      res.write('data: [DONE]' + NL + NL);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve({
        url: 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0),
        close: () => server.close(),
        bodies: () => bodies
      });
    });
  });
}

describe('OpenAI 兼容适配器(OpenAI / DeepSeek / Kimi / 智谱 / OpenRouter 等)', () => {
  it('解析流式文本增量', async () => {
    const s = await sseServer([
      JSON.stringify({ choices: [{ delta: { content: '你' } }] }),
      JSON.stringify({ choices: [{ delta: { content: '好' } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2 } })
    ]);
    const a = createOpenAIAdapter({ apiKey: 'sk-x', baseUrl: s.url });
    const events: unknown[] = [];
    for await (const ev of a.stream({
      model: 'gpt-x', maxTokens: 100, messages: [{ role: 'user', content: '嗨' }]
    })) events.push(ev);
    const text = events.filter((e) => (e as { kind: string }).kind === 'text_delta')
      .map((e) => (e as { text: string }).text).join('');
    expect(text).toBe('你好');
    expect(events.some((e) => (e as { kind: string }).kind === 'usage')).toBe(true);
    s.close();
  });

  it('请求体是 OpenAI Chat Completions 形状,工具用 function 声明', async () => {
    const s = await sseServer([JSON.stringify({ choices: [{ delta: { content: 'x' } }] })]);
    const a = createOpenAIAdapter({ apiKey: 'sk-x', baseUrl: s.url });
    for await (const _ of a.stream({
      model: 'gpt-x',
      maxTokens: 50,
      messages: [
        { role: 'user', content: '读文件' },
        { role: 'assistant', content: '', toolName: 'read_file', toolInput: { path: 'a.txt' }, toolCallId: 'call_1' },
        { role: 'tool', content: '文件内容', toolName: 'read_file', toolCallId: 'call_1' }
      ],
      tools: [{ name: 'read_file', description: '读文件', inputSchema: { type: 'object' } }]
    })) { /* 消费完 */ }
    const body = JSON.parse(s.bodies()[0]!);
    expect(body.stream).toBe(true);
    expect(body.messages[1].tool_calls[0].function.name).toBe('read_file');
    expect(body.messages[1].tool_calls[0].function.arguments).toBe('{"path":"a.txt"}');
    expect(body.messages[2].role).toBe('tool');
    expect(body.messages[2].tool_call_id).toBe('call_1');
    expect(body.tools[0].type).toBe('function');
    s.close();
  });

  it('system 提示要进请求体(丢掉它 = 模型根本看不到系统提示)', async () => {
    const s = await sseServer([JSON.stringify({ choices: [{ delta: { content: 'x' } }] })]);
    const a = createOpenAIAdapter({ apiKey: 'sk-x', baseUrl: s.url });
    for await (const _ of a.stream({
      model: 'gpt-x',
      system: '你是助手',
      maxTokens: 50,
      messages: [{ role: 'user', content: '嗨' }]
    })) { /* 消费完 */ }
    const body = JSON.parse(s.bodies()[0]!);
    // 系统提示必须是第一条消息 —— OpenAI 兼容协议就是这么说的
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toBe('你是助手');
    // 用户消息还在后面
    expect(body.messages[1].role).toBe('user');
    expect(body.messages[1].content).toBe('嗨');
    s.close();
  });

  it('累积工具调用的分片参数并产出 tool_call_end', async () => {
    const s = await sseServer([
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'read_file', arguments: '{"pa' } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    ]);
    const a = createOpenAIAdapter({ apiKey: 'sk-x', baseUrl: s.url });
    const events: any[] = [];
    for await (const ev of a.stream({ model: 'm', maxTokens: 10, messages: [{ role: 'user', content: 'x' }] })) {
      events.push(ev);
    }
    const end = events.find((e) => e.kind === 'tool_call_end');
    expect(end?.name).toBe('read_file');
    expect(end?.input).toEqual({ path: 'a.txt' });
    s.close();
  });

  it('HTTP 错误转成 error 事件', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad key' } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    const url = 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0);
    const ad = createOpenAIAdapter({ apiKey: 'bad', baseUrl: url });
    const events: any[] = [];
    for await (const ev of ad.stream({ model: 'm', maxTokens: 10, messages: [{ role: 'user', content: 'x' }] })) {
      events.push(ev);
    }
    expect(events[0].kind).toBe('error');
    expect(events[0].message).toContain('bad key');
    server.close();
  });
});

describe('Google Gemini 适配器', () => {
  it('解析流式文本并把工具声明转成 functionDeclarations', async () => {
    const s = await sseServer([
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '你好' }], role: 'model' } }] }),
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '世界' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })
    ]);
    const a = createGoogleAdapter({ apiKey: 'k', baseUrl: s.url });
    const events: any[] = [];
    for await (const ev of a.stream({
      model: 'gemini-x',
      maxTokens: 100,
      messages: [{ role: 'user', content: '嗨' }],
      system: '你是助手',
      tools: [{ name: 'read_file', description: '读文件', inputSchema: { type: 'object' } }]
    })) events.push(ev);
    const text = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('');
    expect(text).toBe('你好世界');
    const body = JSON.parse(s.bodies()[0]!);
    expect(body.contents[0].parts[0].text).toBe('嗨');
    expect(body.systemInstruction.parts[0].text).toBe('你是助手');
    expect(body.tools[0].functionDeclarations[0].name).toBe('read_file');
    s.close();
  });
});
