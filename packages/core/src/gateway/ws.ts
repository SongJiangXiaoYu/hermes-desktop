import { WebSocketServer, type WebSocket } from 'ws';
import type { GatewayAdapter, GatewayEvent, GatewayMessage } from './types.js';

export interface WsGatewayOptions {
  /** 监听端口,0 = 系统分配 */
  port?: number;
  /** 客户端握手要带的 token */
  token?: string;
}

/**
 * WebSocket 通用口:我们自己起一个 WS 服务,
 * 外部客户端(手机脚本 / 任意工具)连上来就能收发。
 *
 * 客户端协议:
 *   → { type: 'hello', token }
 *   ← { type: 'hello.ok' }
 *   → { type: 'message', text, userId? }
 *   ← { type: 'reply', text }
 */
export class WsGatewayServer {
  private wss: WebSocketServer | null = null;
  private port = 0;
  private readonly clients = new Map<WebSocket, string>();
  private readonly events: GatewayEvent[] = [];
  /** 收到的原始帧(排查用) */
  readonly received: string[] = [];

  constructor(private readonly opts: WsGatewayOptions = {}) {}

  get listenPort(): number {
    return this.port;
  }

  async start(): Promise<number> {
    const wss = new WebSocketServer({ port: this.opts.port ?? 0, host: '127.0.0.1' });
    this.wss = wss;
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', () => resolve());
      wss.once('error', reject);
    });
    const addr = wss.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;

    wss.on('connection', (socket: WebSocket, req: { url?: string }) => {
      // 连接时就带上 token 的直接放行;没带的等 hello 握手
      let urlToken = '';
      try {
        urlToken = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('token') ?? '';
      } catch {
        urlToken = '';
      }
      let authorized = !this.opts.token || urlToken === this.opts.token;
      // 未授权的连接不能进 clients —— send() 是按 clients 广播的,
      // 进了就等于把 Agent 的回复推给本机任何进程
      if (authorized) this.clients.set(socket, 'ws');

      socket.on('message', (raw: Buffer) => {
        this.received.push(raw.toString('utf8'));
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>; } catch { return; }

        if (msg['type'] === 'hello') {
          if (this.opts.token && msg['token'] !== this.opts.token) {
            socket.close(4001, 'token 不对');
            this.clients.delete(socket);
            return;
          }
          authorized = true;
          this.clients.set(socket, 'ws');
          socket.send(JSON.stringify({ type: 'hello.ok' }));
          return;
        }
        if (!authorized) {
          socket.close(4003, '先握手');
          this.clients.delete(socket);
          return;
        }
        if (msg['type'] === 'message') {
          const message: GatewayMessage = {
            id: String(msg['id'] ?? Date.now()),
            chatId: String(msg['chatId'] ?? 'ws'),
            userId: String(msg['userId'] ?? 'ws-user'),
            text: String(msg['text'] ?? ''),
            platform: 'ws'
          };
          this.events.push({ kind: 'message', message });
        }
      });

      socket.on('close', (code: number) => {
        this.clients.delete(socket);
        this.received.push('[close ' + code + ']');
      });
      socket.on('error', () => { this.clients.delete(socket); });
    });

    return this.port;
  }

  /** 取下一个待处理事件 */
  receiveEvent(): GatewayEvent | null {
    return this.events.shift() ?? null;
  }

  /** 回推文本给所有已握手的客户端 */
  send(chatId: string, text: string): void {
    const payload = JSON.stringify({ type: 'reply', chatId, text });
    for (const [socket, key] of this.clients) {
      if (key !== chatId) continue;
      if (socket.readyState === 1) socket.send(payload);
    }
  }

  stop(): void {
    for (const socket of this.clients.keys()) {
      try { socket.close(); } catch { /* 忽略 */ }
    }
    this.clients.clear();
    this.wss?.close();
    this.wss = null;
  }
}

/** 把 WS 服务包装成 GatewayAdapter,和别的平台一样用 */
export class WsGatewayAdapter implements GatewayAdapter {
  readonly id = 'ws';
  readonly label = 'WebSocket 通用口';

  constructor(private readonly server: WsGatewayServer) {}

  isConfigured(): boolean {
    return this.server.listenPort > 0;
  }

  async sendMessage(target: { chatId: string; text: string }): Promise<void> {
    this.server.send(target.chatId, target.text);
  }

  async receiveEvent(): Promise<GatewayEvent | null> {
    return this.server.receiveEvent();
  }
}
