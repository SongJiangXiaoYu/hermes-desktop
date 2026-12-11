import type {
  GatewayAdapter, GatewayButton, GatewayEvent, GatewayMessage
} from './types.js';

export interface TelegramOptions {
  /** BotFather 给的 bot token */
  token: string;
  /** API 基址;默认官方,测试指向本地假服务器 */
  baseUrl?: string;
  /** 长轮询秒数 */
  pollTimeout?: number;
}

const DEFAULT_BASE = 'https://api.telegram.org';

/**
 * Telegram Bot API 适配器(真实协议)。
 *
 * 发送:POST /bot<token>/sendMessage  {chat_id, text, reply_markup?}
 * 接收:GET  /bot<token>/getUpdates?timeout=&offset=
 * 错误:{ok:false, error_code, description} → 抛可读错误
 */
export class TelegramAdapter implements GatewayAdapter {
  readonly id = 'telegram';
  readonly label = 'Telegram';

  private offset = 0;
  private pending: Array<Record<string, unknown>> = [];
  /** 正在进行的 getUpdates(单飞用) */
  private inflight: Promise<void> | null = null;

  constructor(private readonly opts: TelegramOptions) {}

  isConfigured(): boolean {
    return Boolean(this.opts.token);
  }

  private url(method: string): string {
    const base = (this.opts.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
    return base + '/bot' + this.opts.token + '/' + method;
  }

  async sendMessage(target: { chatId: string; text: string; buttons?: GatewayButton[] }): Promise<void> {
    const body: Record<string, unknown> = {
      chat_id: target.chatId,
      text: target.text
    };
    if (target.buttons && target.buttons.length > 0) {
      body['reply_markup'] = {
        inline_keyboard: [
          target.buttons.map((b) => ({ text: b.text, callback_data: b.data }))
        ]
      };
    }

    const res = await fetch(this.url('sendMessage'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => null) as
      | { ok?: boolean; description?: string }
      | null;
    if (!res.ok || !data?.ok) {
      throw new Error(
        'Telegram sendMessage 失败:' + (data?.description ?? ('HTTP ' + res.status))
      );
    }
  }

  /** 真正发起一次 getUpdates(单飞:同一时刻只允许一个在飞) */
  private async fetchUpdates(signal?: AbortSignal): Promise<void> {
    const url = this.url('getUpdates') +
      '?timeout=' + (this.opts.pollTimeout ?? 25) +
      '&offset=' + this.offset;
    const res = await fetch(url, { signal });
    const data = await res.json().catch(() => null) as
      | { ok?: boolean; result?: Array<Record<string, unknown>>; description?: string }
      | null;
    if (!res.ok || !data?.ok) {
      throw new Error(
        'Telegram getUpdates 失败:' + (data?.description ?? ('HTTP ' + res.status))
      );
    }
    this.pending = data.result ?? [];
    if (this.pending.length === 0) return;
    // offset 推进到本批最大 update_id + 1(Telegram 语义:确认后才不再重发)
    const maxId = this.pending.reduce(
      (m, u) => Math.max(m, Number(u['update_id'] ?? 0)), 0
    );
    this.offset = maxId + 1;
  }

  async receiveEvent(signal?: AbortSignal): Promise<GatewayEvent | null> {
    if (this.pending.length === 0) {
      // 单飞:并发调用会各发一次 getUpdates,后返回的直接覆盖 pending,
      // 队列里没处理的消息被丢弃、处理过的又被投递一次。
      // 轮询间隔 2s、Telegram 长轮询 25s,生产环境必然重叠。
      if (!this.inflight) {
        this.inflight = this.fetchUpdates(signal).finally(() => { this.inflight = null; });
      }
      await this.inflight;
      if (this.pending.length === 0) return null;
    }

    const update = this.pending.shift();
    if (!update) return null;

    const cb = update['callback_query'] as
      | { id?: string; data?: string; from?: { id?: number; username?: string }; message?: { chat?: { id?: number } } }
      | undefined;
    if (cb) {
      return {
        kind: 'callback',
        id: String(cb.id ?? ''),
        userId: String(cb.from?.id ?? ''),
        userName: cb.from?.username,
        data: String(cb.data ?? ''),
        chatId: String(cb.message?.chat?.id ?? '')
      };
    }

    const msg = update['message'] as
      | { message_id?: number; text?: string; chat?: { id?: number }; from?: { id?: number; username?: string } }
      | undefined;
    if (msg?.text) {
      const message: GatewayMessage = {
        id: String(msg.message_id ?? ''),
        chatId: String(msg.chat?.id ?? ''),
        userId: String(msg.from?.id ?? ''),
        userName: msg.from?.username,
        text: msg.text,
        platform: this.id
      };
      return { kind: 'message', message };
    }

    return null;
  }
}
