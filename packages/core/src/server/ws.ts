import type http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { EventEnvelope } from '@hermes/shared';
import { AuthGuard } from './auth.js';
import { EventBus } from './events.js';

export function attachWebSocket(
  server: http.Server,
  deps: { auth: AuthGuard; bus: EventBus }
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? '127.0.0.1'));
    const verdict = deps.auth.checkWs(
      req.headers as Record<string, string | string[] | undefined>,
      url
    );
    if (!verdict.ok) {
      socket.write('HTTP/1.1 ' + verdict.status + ' Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (sock: WebSocket) => { wss.emit('connection', sock, req); });
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    // 连接建立时补发缓冲区内的全部事件(相当于 since=0)。
    // 关键:core.ready 在 WS 连上之前就已发布,若不补发,新客户端永远收不到它。
    // 客户端带 ?since=<seq> 时只补发该序号之后的事件(断线续传)。
    const url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? '127.0.0.1'));
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam === null ? 0 : Number(sinceParam);
    const from = Number.isFinite(since) && since > 0 ? since : 0;
    for (const e of deps.bus.replaySince(from)) {
      ws.send(JSON.stringify(e));
    }
    const unsub = deps.bus.subscribe((e: EventEnvelope) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(e));
    });
    ws.on('close', unsub);
    ws.on('error', unsub);
  });

  return wss;
}