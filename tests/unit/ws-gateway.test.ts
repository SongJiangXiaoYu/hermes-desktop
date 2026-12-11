import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
// vite 会把 'ws' 解析到 browser 字段(浏览器版),node 端强制走 CJS 主入口
const require = createRequire(import.meta.url);
const WebSocket = require('ws');
import { WsGatewayServer, WsGatewayAdapter } from '@hermes/core/gateway/ws';

describe('WebSocket 通用口', () => {
  it('外部客户端连上就能收发', async () => {
    const server = new WsGatewayServer({ token: 'ws-token' });
    const port = await server.start();
    expect(port).toBeGreaterThan(0);

    const adapter = new WsGatewayAdapter(server);
    expect(adapter.isConfigured()).toBe(true);

    const replies: string[] = [];
    const client = new WebSocket('ws://127.0.0.1:' + port + '?token=ws-token');
    client.on('message', (d: Buffer) => {
      const msg = JSON.parse(d.toString('utf8')) as { type?: string; text?: string };
      if (msg.type === 'reply' && msg.text) replies.push(msg.text);
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });

    client.send(JSON.stringify({ type: 'message', text: '外部发来的一条', userId: 'u1' }));

    let ev = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      ev = await adapter.receiveEvent();
      if (ev) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(ev?.kind, 'server.received=' + JSON.stringify(server.received)).toBe('message');
    if (ev?.kind === 'message') {
      expect(ev.message.text).toBe('外部发来的一条');
      expect(ev.message.userId).toBe('u1');
      expect(ev.message.platform).toBe('ws');
    }

    // 服务端能回推给客户端
    adapter.sendMessage({ chatId: 'ws', text: '收到' });
    await new Promise((r) => setTimeout(r, 500));
    expect(replies).toContain('收到');

    client.close();
    server.stop();
  });

  it('token 不对的连接收不到消息', async () => {
    const server = new WsGatewayServer({ token: 'ws-token' });
    const port = await server.start();
    const rogue = new WebSocket('ws://127.0.0.1:' + port + '?token=wrong');
    await new Promise<void>((resolve) => { rogue.once('open', () => resolve()); });
    rogue.send(JSON.stringify({ type: 'message', text: '没授权' }));
    await new Promise((r) => setTimeout(r, 500));
    expect(server.receiveEvent()).toBeNull();
    rogue.close();
    server.stop();
  });
});
