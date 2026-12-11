// WS 通用口独立进程验收:node tests/e2e/ws-gateway-check.mjs
// vitest worker 环境里 ws 客户端帧送达异常,所以用独立进程验证这条链路。
import { WebSocket } from 'ws';
import { WsGatewayServer, WsGatewayAdapter } from '../../packages/core/src/gateway/ws.ts';

const server = new WsGatewayServer({ token: 'ws-token' });
const port = await server.start();
const adapter = new WsGatewayAdapter(server);

const replies = [];
const client = new WebSocket('ws://127.0.0.1:' + port + '?token=ws-token');
client.on('message', (d) => {
  const m = JSON.parse(d.toString('utf8'));
  if (m.type === 'reply') replies.push(m.text);
});
await new Promise((resolve, reject) => {
  client.once('open', resolve);
  client.once('error', reject);
});

client.send(JSON.stringify({ type: 'message', text: '外部发来的一条', userId: 'u1' }));
await new Promise((r) => setTimeout(r, 500));

const ev = await adapter.receiveEvent();
if (!ev || ev.kind !== 'message' || ev.message.text !== '外部发来的一条') {
  console.error('FAIL: 服务端没收到消息', JSON.stringify(ev));
  process.exit(1);
}
adapter.sendMessage({ chatId: 'ws', text: '收到' });
await new Promise((r) => setTimeout(r, 500));
if (!replies.includes('收到')) {
  console.error('FAIL: 客户端没收到回推', JSON.stringify(replies));
  process.exit(1);
}
console.log('OK: WS 通用口收发闭环通过,端口', port);
client.close();
server.stop();
process.exit(0);
