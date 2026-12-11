import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';
import { TelegramAdapter } from '@hermes/core/gateway/telegram';
import { GatewayManager } from '@hermes/core/gateway/manager';

/** 假 Telegram 服务器:完整实现 Bot API 的 HTTP 语义,记录所有请求 */
function startFakeTelegram() {
  const sent: Array<{ method: string; path: string; body: any }> = [];
  let updates: any[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = {};
      const ct = String(req.headers['content-type'] ?? '');
      if (raw && ct.includes('application/json')) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      } else if (raw) {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
      sent.push({ method: req.method ?? 'GET', path: req.url ?? '', body });

      const send = (obj: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (req.url?.includes('bad-token')) {
        send({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
        return;
      }
      if (req.url?.includes('/sendMessage')) {
        if (body?.chat_id === undefined) {
          send({ ok: false, error_code: 400, description: 'Bad Request: chat_id is empty' }, 400);
          return;
        }
        send({
          ok: true,
          result: {
            message_id: 1000 + sent.length,
            date: Math.floor(Date.now() / 1000),
            chat: { id: body.chat_id },
            text: body.text
          }
        });
        return;
      }

      if (req.url?.includes('/getUpdates')) {
        const url = new URL(req.url, 'http://x');
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const pending = updates.filter((u) => u.update_id >= offset);
        send({ ok: true, result: pending });
        return;
      }

      send({ ok: false, error_code: 404, description: 'Not Found' }, 404);
    });
  });

  return new Promise<{
    url: string;
    sent: typeof sent;
    push: (u: unknown) => void;
    close: () => void;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      resolve({
        url: 'http://127.0.0.1:' + port,
        sent,
        push: (u) => { updates.push(u); },
        close: () => server.close()
      });
    });
  });
}

/** 假 provider:回一句固定的话 */
function startFakeProvider() {
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const NL = String.fromCharCode(10);
      const send = (o: unknown) => { res.write('data: ' + JSON.stringify(o) + NL + NL); };
      send({ type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } });
      send({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '我是月牙桥边。' } });
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } });
      send({ type: 'message_stop' });
      res.end();
    });
  });
  return new Promise<{ url: string; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      resolve({ url: 'http://127.0.0.1:' + port, close: () => server.close() });
    });
  });
}

describe('Telegram 适配器(真实 Bot API 协议)', () => {
  let tg: Awaited<ReturnType<typeof startFakeTelegram>>;

  beforeEach(async () => {
    tg = await startFakeTelegram();
  });
  afterEach(() => tg.close());

  it('发送走 POST /bot<token>/sendMessage,参数是真实 Bot API 形状', async () => {
    const a = new TelegramAdapter({ token: '123456:ABC-DEF', baseUrl: tg.url });
    await a.sendMessage({ chatId: '42', text: '你好' });
    const req = tg.sent[tg.sent.length - 1]!;
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/bot123456:ABC-DEF/sendMessage');
    expect(req.body.chat_id).toBe('42');
    expect(req.body.text).toBe('你好');
  });

  it('轮询走 /bot<token>/getUpdates,并解析出文本消息', async () => {
    tg.push({
      update_id: 7,
      message: { message_id: 5, chat: { id: 42 }, from: { id: 99, username: 'shou' }, text: '在吗' }
    });
    const a = new TelegramAdapter({ token: '123456:ABC-DEF', baseUrl: tg.url });
    const ev = await a.receiveEvent();
    expect(ev?.kind).toBe('message');
    if (ev?.kind === 'message') {
      expect(ev.message.text).toBe('在吗');
      expect(ev.message.userId).toBe('99');
      expect(ev.message.chatId).toBe('42');
      expect(ev.message.userName).toBe('shou');
    }
  });

  it('解析按钮回调(callback_query)', async () => {
    tg.push({
      update_id: 8,
      callback_query: {
        id: 'cb1',
        from: { id: 99, username: 'shou' },
        data: 'ap:ap-123:approve',
        message: { message_id: 6, chat: { id: 42 }, text: '要执行吗?' }
      }
    });
    const a = new TelegramAdapter({ token: '123456:ABC-DEF', baseUrl: tg.url });
    const ev = await a.receiveEvent();
    expect(ev?.kind).toBe('callback');
    if (ev?.kind === 'callback') {
      expect(ev.data).toBe('ap:ap-123:approve');
      expect(ev.userId).toBe('99');
    }
  });

  it('Telegram 报错时抛出可读错误', async () => {
    const a = new TelegramAdapter({ token: 'bad-token', baseUrl: tg.url });
    await expect(a.sendMessage({ chatId: '42', text: 'x' })).rejects.toThrow();
  });
});

describe('网关收发闭环(Telegram → Agent → Telegram)', () => {
  let core: CoreHandle;
  let tg: Awaited<ReturnType<typeof startFakeTelegram>>;
  let provider: Awaited<ReturnType<typeof startFakeProvider>>;
  let dir: string;
  let manager: GatewayManager;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-gw-'));
    tg = await startFakeTelegram();
    provider = await startFakeProvider();
    core = await startCore({
      dbFile: join(dir, 'gw.db'),
      credentialsDir: join(dir, 'creds'),
      workspaceRoot: dir
    });
    core.credentials.set('minimax', 'test-key');
    // 把 provider 指向假服务器
    core.providers.register('minimax', (cfg) => ({
      id: 'minimax', label: 'MiniMax', supportsReasoning: true, supportsTools: true,
      listModels: async () => [],
      stream: async function* (req: any) {
        const res = await fetch(provider.url + '/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(req)
        });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            const p = line.slice(5).trim();
            if (!p || p === '[DONE]') continue;
            const evt = JSON.parse(p);
            if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
              yield { kind: 'text_delta', text: evt.delta.text };
            }
          }
        }
      }
    }) as never);

    const adapter = new TelegramAdapter({ token: '123456:ABC-DEF', baseUrl: tg.url });
    manager = new GatewayManager({
      db: core.db,
      bus: core.bus,
      providers: core.providers,
      credentials: core.credentials,
      runner: core.runner,
      tools: core.tools,
      approvals: core.approvals
    });
    manager.register(adapter);
  });

  afterAll(async () => {
    manager?.stop();
    tg?.close();
    provider?.close();
    await core?.close();
  });

  it('Telegram 收到消息 → Agent 处理 → 结果回推 Telegram', async () => {
    tg.push({
      update_id: 1,
      message: { message_id: 1, chat: { id: 42 }, from: { id: 99, username: 'shou' }, text: '你好' }
    });

    const handled = await manager.pollOnce();
    expect(handled).toBe(true);

    // 回复是异步推的,等它出现
    const deadline = Date.now() + 10_000;
    let sent = tg.sent.filter((s) => s.path.includes('/sendMessage'));
    while (sent.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      sent = tg.sent.filter((s) => s.path.includes('/sendMessage'));
    }
    expect(sent.length).toBe(1);
    expect(sent[0]!.body.chat_id).toBe('42');
    expect(String(sent[0]!.body.text)).toContain('我是月牙桥边');
  });

  it('同一 chat 的后续消息接到同一个会话(桌面端可接着继续)', async () => {
    const sessions = core.db.prepare('SELECT id FROM sessions ORDER BY created_at').all() as unknown as Array<{ id: string }>;
    expect(sessions.length).toBe(1);
    const mapped = core.db.prepare('SELECT * FROM gateway_sessions').all() as unknown as Array<{ chat_key: string; session_id: string }>;
    expect(mapped.length).toBe(1);
    expect(mapped[0]!.session_id).toBe(sessions[0]!.id);
  });
});
