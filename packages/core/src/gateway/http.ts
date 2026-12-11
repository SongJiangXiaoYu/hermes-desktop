import type {
  GatewayAdapter, GatewayButton, GatewayEvent, GatewayMessage
} from './types.js';

/**
 * HTTP 类网关平台的通用实现。
 *
 * Discord / Slack / 飞书 / 企业微信 都是「HTTP API + JSON」形态,
 * 差异只在:基址、认证头、发送体怎么构造、消息怎么解析。
 * 这里把这些差异收成一份 spec,各平台只写配置。
 */
export interface HttpPlatformSpec {
  id: string;
  label: string;
  /** API 基址(可被 baseUrl 覆盖,便于自建部署与自动化验收) */
  baseUrl: string;
  /** 认证头 */
  authHeader: (token: string) => Record<string, string>;
  /** 发送请求 */
  send: {
    method?: string;
    path: (chatId: string) => string;
    body: (chatId: string, text: string) => Record<string, unknown>;
  };
  /** 接收(可选;依赖公网回调的平台不提供) */
  receive?: {
    path: (chatId: string, cursor: string | undefined) => string;
    /** 从响应里解析出消息 */
    parse: (json: unknown, chatId: string) => Array<{ id: string; userId: string; userName?: string; text: string }>;
    /** 从消息里取出下一次轮询用的游标 */
    cursorOf: (id: string) => string;
  };
}

export interface HttpAdapterOptions {
  token: string;
  chatId: string;
  baseUrl?: string;
  pollLimit?: number;
}

export class HttpGatewayAdapter implements GatewayAdapter {
  readonly id: string;
  readonly label: string;

  private cursor: string | undefined;
  private pending: GatewayEvent[] = [];

  constructor(
    private readonly spec: HttpPlatformSpec,
    private readonly opts: HttpAdapterOptions
  ) {
    this.id = spec.id;
    this.label = spec.label;
  }

  isConfigured(): boolean {
    return Boolean(this.opts.token && this.opts.chatId);
  }

  private url(path: string): string {
    const base = (this.opts.baseUrl ?? this.spec.baseUrl).replace(/\/$/, '');
    return base + path;
  }

  private async request(path: string, init?: RequestInit): Promise<unknown> {
    const res = await fetch(this.url(path), {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...this.spec.authHeader(this.opts.token),
        ...((init?.headers ?? {}) as Record<string, string>)
      }
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const desc = (json as { description?: string; message?: string } | null);
      throw new Error(
        this.label + ' 请求失败 HTTP ' + res.status + ':' +
        (desc?.description ?? desc?.message ?? text.slice(0, 200))
      );
    }
    // 有些平台用 200 + ok:false 表达错误
    const okFlag = (json as { ok?: boolean } | null)?.ok;
    if (okFlag === false) {
      const desc = (json as { error?: string; description?: string } | null);
      throw new Error(this.label + ' 返回错误:' + (desc?.error ?? desc?.description ?? '未知'));
    }
    return json;
  }

  async sendMessage(target: { chatId: string; text: string; buttons?: GatewayButton[] }): Promise<void> {
    const body = this.spec.send.body(target.chatId, target.text);
    if (target.buttons && target.buttons.length > 0) {
      // 通用做法:多数平台用 actions / buttons 之类的结构,这里保持原样扩展
      (body as Record<string, unknown>)['hermes_buttons'] = target.buttons;
    }
    await this.request(this.spec.send.path(target.chatId), {
      method: this.spec.send.method ?? 'POST',
      body: JSON.stringify(body)
    });
  }

  async receiveEvent(signal?: AbortSignal): Promise<GatewayEvent | null> {
    if (this.pending.length > 0) {
      const ev = this.pending.shift()!;
      return ev;
    }
    const recv = this.spec.receive;
    if (!recv) return null;

    const json = await this.request(recv.path(this.opts.chatId, this.cursor), {
      method: 'GET',
      signal
    });
    const items = recv.parse(json, this.opts.chatId);
    if (items.length === 0) return null;
    // Discord / Slack 的消息列表都是"最新在前"(官方语义)。
    // 游标必须记**最新**的那条:记最旧的会把上一批消息几乎全部重新拉回来,
    // 同一条消息被反复投递给 Agent、反复回复。
    this.cursor = recv.cursorOf(items[0]!.id);
    // 投递顺序按从旧到新,免得 Agent 先回最新那条
    for (const item of [...items].reverse()) {
      const message: GatewayMessage = {
        id: item.id,
        chatId: this.opts.chatId,
        userId: item.userId,
        userName: item.userName,
        text: item.text,
        platform: this.id
      };
      this.pending.push({ kind: 'message', message });
    }
    return this.pending.shift() ?? null;
  }
}

/* ── 各平台配置 ── */

export const DISCORD_SPEC: HttpPlatformSpec = {
  id: 'discord',
  label: 'Discord',
  baseUrl: 'https://discord.com/api/v10',
  authHeader: (token) => ({ authorization: 'Bot ' + token }),
  send: {
    path: (chatId) => '/channels/' + encodeURIComponent(chatId) + '/messages',
    body: (_chatId, text) => ({ content: text })
  },
  receive: {
    path: (chatId, cursor) =>
      '/channels/' + encodeURIComponent(chatId) + '/messages?limit=20' +
      (cursor ? '&after=' + encodeURIComponent(cursor) : ''),
    parse: (json) => {
      const arr = Array.isArray(json) ? json : [];
      return arr.map((m) => {
        const o = m as {
          id?: string; content?: string; author?: { id?: string; username?: string };
        };
        return {
          id: String(o.id ?? ''),
          userId: String(o.author?.id ?? ''),
          userName: o.author?.username,
          text: String(o.content ?? '')
        };
      }).filter((x) => x.text.length > 0);
    },
    cursorOf: (id) => id
  }
};

export const SLACK_SPEC: HttpPlatformSpec = {
  id: 'slack',
  label: 'Slack',
  baseUrl: 'https://slack.com/api',
  authHeader: (token) => ({ authorization: 'Bearer ' + token }),
  send: {
    path: () => '/chat.postMessage',
    body: (chatId, text) => ({ channel: chatId, text })
  },
  receive: {
    path: (chatId, cursor) =>
      '/conversations.history?channel=' + encodeURIComponent(chatId) + '&limit=20' +
      (cursor ? '&oldest=' + encodeURIComponent(cursor) : ''),
    parse: (json) => {
      const arr = (json as { messages?: Array<{ ts?: string; text?: string; user?: string; bot_id?: string }> })
        ?.messages ?? [];
      return arr.map((m) => ({
        id: String(m.ts ?? ''),
        userId: String(m.user ?? ''),
        text: String(m.text ?? '')
      })).filter((x) => x.text.length > 0);
    },
    cursorOf: (id) => id
  }
};

export const FEISHU_SPEC: HttpPlatformSpec = {
  id: 'feishu',
  label: '飞书',
  baseUrl: 'https://open.feishu.cn/open-apis',
  authHeader: (token) => ({ authorization: 'Bearer ' + token }),
  send: {
    path: () => '/im/v1/messages?receive_id_type=chat_id',
    body: (chatId, text) => ({
      receive_id: chatId,
      msg_type: 'text',
      content: JSON.stringify({ text })
    })
  }
  // 飞书收消息走事件订阅(需要公网回调)或长连接,这里只做发送
};

export const WECOM_SPEC: HttpPlatformSpec = {
  id: 'wecom',
  label: '企业微信',
  baseUrl: 'https://qyapi.weixin.qq.com',
  authHeader: (token) => ({}),
  send: {
    path: (chatId) => '/cgi-bin/webhook/send?key=' + encodeURIComponent(chatId),
    body: (_chatId, text) => ({ msgtype: 'text', text: { content: text } })
  }
  // 企业微信群机器人同理:出方向 webhook,入方向要自建回调
};

export const HTTP_PLATFORM_SPECS: HttpPlatformSpec[] = [
  DISCORD_SPEC, SLACK_SPEC, FEISHU_SPEC, WECOM_SPEC
];
