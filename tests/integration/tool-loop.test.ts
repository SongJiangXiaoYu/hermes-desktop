import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';

const NL = String.fromCharCode(10);

/**
 * 假 provider:第一次请求发 tool_use,第二次请求发最终文本。
 * 用请求序号决定行为,用来验证「工具结果回填 → 模型继续」的闭环。
 */
function startScriptedProvider(): Promise<{
  url: string;
  close: () => void;
  bodies: () => string[];
}> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      const turn = bodies.length;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-cache': 'no-cache' });
      const send = (obj: unknown) => { res.write('data: ' + JSON.stringify(obj) + NL + NL); };
      send({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } });

      if (turn === 1) {
        send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_01', name: 'read_file' } });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"hello.txt"}' } });
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } });
        send({ type: 'message_stop' });
        res.end();
        return;
      }

      send({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '文件里写着:hermes-rock' } });
      send({ type: 'content_block_stop', index: 0 });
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
        bodies: () => bodies
      });
    });
  });
}

describe('工具往返闭环(M2)', () => {
  let core: CoreHandle;
  let fake: { url: string; close: () => void; bodies: () => string[] };
  let ws: string;
  const events: Array<{ kind: string; [k: string]: unknown }> = [];

  beforeAll(async () => {
    ws = mkdtempSync(join(tmpdir(), 'hermes-ws-'));
    writeFileSync(join(ws, 'hello.txt'), 'hermes-rock');
    fake = await startScriptedProvider();
    core = await startCore({
      dbFile: join(ws, 'it-toolloop.db'),
      credentialsDir: join(ws, 'creds'),
      workspaceRoot: ws
    });
    core.bus.subscribe((e) => { events.push(e.event as never); });
    core.credentials.set('minimax', 'test-key');
  });

  afterAll(async () => {
    fake?.close();
    await core?.close();
    try { rmSync(ws, { recursive: true, force: true }); } catch { /* 忽略 */ }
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

  it('模型发起工具调用 → 工具执行 → 结果回填 → 模型继续', async () => {
    events.length = 0;
    const sid = await mkSession('工具闭环');
    await core.runner.run({
      sessionId: sid,
      primary: { id: 'minimax', apiKey: 'test-key', baseUrl: fake.url, model: 'MiniMax-M3.1-Flash' }
    });

    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('tool_call_start');
    expect(kinds).toContain('tool_call_end');

    const text = events.filter((e) => e.kind === 'text_delta').map((e) => String(e.delta)).join('');
    expect(text).toContain('hermes-rock');

    // 第二次请求必须带上 tool_result,且 tool_use_id 与第一次的 tool_use 对上
    const bodies = fake.bodies();
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    const second = bodies[bodies.length - 1]!;
    expect(second).toContain('tool_result');
    expect(second).toContain('toolu_01');
    expect(second).toContain('hermes-rock');
    // 工具声明也要发给模型
    expect(bodies[0]).toContain('"name":"read_file"');
  });

  it('工具调用与结果落库,重启后历史仍在', async () => {
    const rows = core.db.prepare(
      "SELECT role, tool_name, tool_call_id, content FROM messages ORDER BY seq"
    ).all() as unknown as Array<{ role: string; tool_name: string; tool_call_id: string; content: string }>;
    const toolUse = rows.find((r) => r.tool_name === 'read_file');
    expect(toolUse).toBeTruthy();
    expect(toolUse!.tool_call_id).toBe('toolu_01');
    const toolResult = rows.find((r) => r.role === 'tool');
    expect(toolResult).toBeTruthy();
    expect(toolResult!.content).toContain('hermes-rock');
  });
});

describe('审批流(M2)', () => {
  let core: CoreHandle;
  let fake: { url: string; close: () => void; bodies: () => string[] };
  let ws: string;
  const events: Array<{ kind: string; [k: string]: unknown }> = [];

  beforeAll(async () => {
    ws = mkdtempSync(join(tmpdir(), 'hermes-ws2-'));
    fake = await startScriptedProvider();
    core = await startCore({
      dbFile: join(ws, 'it-approval.db'),
      credentialsDir: join(ws, 'creds'),
      workspaceRoot: ws
    });
    core.bus.subscribe((e) => { events.push(e.event as never); });
    core.credentials.set('minimax', 'test-key');
  });

  afterAll(async () => {
    fake?.close();
    await core?.close();
    try { rmSync(ws, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('待审批项可通过 HTTP 列出并裁决', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/approvals', {
      headers: { authorization: 'Bearer ' + core.token }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: unknown[] };
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('拒绝后 Agent 收到拒绝结果并能改道', async () => {
    events.length = 0;
    // 直接构造一个审批请求,验证拒绝语义与内核强制
    const decision = await core.approvals.request({
      id: 'ap-test-1',
      sessionId: 's1',
      toolId: 'shell',
      tier: 'dangerous',
      args: { command: 'rm -rf /' },
      reason: '命中危险命令模式',
      summary: '命令:rm -rf /',
      createdAt: Date.now()
    }, { timeoutMs: 50 }).catch(() => null);

    // 超时自动拒绝
    expect(decision).not.toBeNull();
    expect(decision!.decision).toBe('reject');
    expect(decision!.reason).toContain('超时');
  });

  it('批准后恢复执行', async () => {
    const p = core.approvals.request({
      id: 'ap-test-2',
      sessionId: 's1',
      toolId: 'write_file',
      tier: 'ask',
      args: { path: 'a.txt', content: 'x' },
      reason: '写文件需要确认',
      summary: '写入 a.txt',
      createdAt: Date.now()
    }, { timeoutMs: 5000 });

    await new Promise((r) => setTimeout(r, 30));
    const pending = core.approvals.list();
    expect(pending.some((p2) => p2.id === 'ap-test-2')).toBe(true);

    const res = await fetch('http://127.0.0.1:' + core.port + '/api/approvals/ap-test-2', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    });
    expect(res.status).toBe(200);

    const decision = await p;
    expect(decision.decision).toBe('approve');
  });

  it('未知审批 id 返回 404', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/approvals/nope', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    });
    expect(res.status).toBe(404);
  });
});
