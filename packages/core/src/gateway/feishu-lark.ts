import type { GatewayAdapter, GatewayEvent, GatewayMessage } from './types.js';

/**
 * 飞书长连接适配器(收信方向)。
 *
 * 为什么是长连接:桌面端在用户机器上,后面多半是 NAT / 校园网 / 公司防火墙,
 * 没有公网回调地址。事件订阅要公网 URL,长连接是**应用主动外连**飞书的 WS 服务 ——
 * 这是唯一不需要公网地址的收信方式。
 *
 * 两套凭据:
 *  - appId + appSecret:官方长连接 SDK。能收发。
 *  - token + chatId:老方式,只有 tenant access token,能发不能收。
 * 两套都填时以长连接为准(发送也走 SDK,SDK 自己管 token 缓存)。
 */
export interface FeishuSdkFacade {
  /** 建立长连接;收到消息时回调 onMessage */
  connect(onMessage: (ev: FeishuIncoming) => void): Promise<void>;
  /** 断开长连接 */
  close(): Promise<void>;
  /** 发文本消息 */
  sendText(chatId: string, text: string): Promise<void>;
}

/** 飞书 im.message.receive_v1 事件里我们关心的部分 */
export interface FeishuIncoming {
  sender?: {
    sender_id?: { open_id?: string; union_id?: string; user_id?: string };
    sender_type?: string;
  };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    /** 文本消息是 JSON 字符串:{"text":"..."} */
    content?: string;
  };
}

export interface FeishuAdapterOptions {
  /** tenant access token(老方式,只发不收) */
  token?: string;
  chatId?: string;
  /** 长连接凭据 */
  appId?: string;
  appSecret?: string;
  /** 注入 SDK(测试用假实现;默认懒加载官方 SDK) */
  createSdk?: () => Promise<FeishuSdkFacade>;
  /** 发送用的 HTTP 规格(老方式) */
  httpSend?: (target: { chatId: string; text: string }) => Promise<void>;
}

/** 连接状态,给面板显示用 */
export type FeishuConnState = 'idle' | 'connecting' | 'connected' | 'failed';

export class FeishuAdapter implements GatewayAdapter {
  readonly id = 'feishu';
  readonly label = '飞书';

  private readonly queue: GatewayEvent[] = [];
  private sdk: FeishuSdkFacade | null = null;
  private connecting: Promise<FeishuSdkFacade> | null = null;
  /** 连接失败后多久不再重试(免得每 2 秒轮询都去撞一次飞书) */
  private cooldownUntil = 0;
  private state: FeishuConnState = 'idle';
  private lastError = '';

  constructor(private readonly opts: FeishuAdapterOptions) {}

  isConfigured(): boolean {
    return Boolean(
      (this.opts.token && this.opts.chatId) ||
      (this.opts.appId && this.opts.appSecret)
    );
  }

  /** 是否走长连接(有 appId/appSecret 就能收发) */
  get longConn(): boolean {
    return Boolean(this.opts.appId && this.opts.appSecret);
  }

  get connectionState(): FeishuConnState {
    return this.state;
  }

  get error(): string {
    return this.lastError;
  }

  async sendMessage(target: { chatId: string; text: string }): Promise<void> {
    const chatId = target.chatId || this.opts.chatId || '';
    if (this.longConn) {
      const sdk = await this.ensureSdk();
      await sdk.sendText(chatId, target.text);
      return;
    }
    if (!this.opts.httpSend) {
      throw new Error('飞书没有可用的发送方式(缺 token/chatId 或 appId/appSecret)');
    }
    await this.opts.httpSend({ chatId, text: target.text });
  }

  /**
   * 提前把长连接建起来。
   *
   * 靠第一次轮询才连的话,连接建立之前到达的消息会漏 ——
   * 注册适配器时就连上,才是"消息来了就能收到"。
   */
  async start(): Promise<void> {
    if (!this.longConn) return;
    await this.ensureSdk();
  }

  async receiveEvent(): Promise<GatewayEvent | null> {
    if (!this.longConn) return null;
    // 长连接是常驻的:第一次取事件时把连接建起来,之后 SDK 往队列里推
    await this.ensureSdk();
    return this.queue.shift() ?? null;
  }

  /** 断开长连接(凭据被清掉或平台注销时调用) */
  async close(): Promise<void> {
    const sdk = this.sdk;
    this.sdk = null;
    this.connecting = null;
    this.state = 'idle';
    this.queue.length = 0;
    if (!sdk) return;
    try {
      await sdk.close();
    } catch {
      // 断开失败不影响主流程
    }
  }

  /** 建立(或复用)长连接 */
  private async ensureSdk(): Promise<FeishuSdkFacade> {
    if (this.sdk) return this.sdk;
    if (this.connecting) return this.connecting;
    if (Date.now() < this.cooldownUntil) {
      throw new Error('飞书长连接正在退避中:' + (this.lastError || '连接失败'));
    }
    this.state = 'connecting';
    this.connecting = (async (): Promise<FeishuSdkFacade> => {
      const create = this.opts.createSdk ?? defaultCreateSdk;
      const sdk = await create({
        appId: this.opts.appId!,
        appSecret: this.opts.appSecret!
      });
      await sdk.connect((ev) => this.onIncoming(ev));
      this.sdk = sdk;
      this.state = 'connected';
      this.lastError = '';
      return sdk;
    })();
    try {
      return await this.connecting;
    } catch (err) {
      this.state = 'failed';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.cooldownUntil = Date.now() + 60_000;
      throw err;
    } finally {
      this.connecting = null;
    }
  }

  /** 飞书事件 → 网关事件 */
  private onIncoming(ev: FeishuIncoming): void {
    const msg = ev?.message;
    if (!msg) return;
    // 只处理文本:图片/富文本/post 的 content 结构不同,硬解容易出错,
    // 宁可先不收,也不要给 Agent 喂一段乱码
    if (msg.message_type && msg.message_type !== 'text') return;
    const text = extractText(msg.content);
    if (!text) return;
    const message: GatewayMessage = {
      id: msg.message_id ?? ('feishu-' + Date.now()),
      // 用消息自带的 chat_id:机器人可能被拉进多个群,回复要回原群
      chatId: msg.chat_id ?? this.opts.chatId ?? '',
      userId: ev?.sender?.sender_id?.open_id ?? ev?.sender?.sender_id?.user_id ?? '',
      text,
      platform: this.id
    };
    this.queue.push({ kind: 'message', message });
  }
}

/** content 是 JSON 字符串:{"text":"..."} */
export function extractText(content: string | undefined): string {
  if (!content) return '';
  try {
    const obj = JSON.parse(content) as { text?: string };
    return typeof obj.text === 'string' ? obj.text.trim() : '';
  } catch {
    // 不是 JSON 就当纯文本(有些事件只给字符串)
    return String(content).trim();
  }
}

/**
 * 官方 SDK 的默认装配(懒加载,没配长连接就根本不会 import)。
 *
 * 用真实的 SDK 类型编译 —— 形状对不上就在编译期报,而不是等用户配了飞书才发现。
 */
async function defaultCreateSdk(cfg: { appId: string; appSecret: string }): Promise<FeishuSdkFacade> {
  let sdk: typeof import('@larksuiteoapi/node-sdk');
  try {
    sdk = await import('@larksuiteoapi/node-sdk');
  } catch {
    throw new Error(
      '飞书长连接需要官方 SDK:请在项目里安装 @larksuiteoapi/node-sdk' +
      '(npm i -w @hermes/core @larksuiteoapi/node-sdk)'
    );
  }

  const ws = new sdk.WSClient({ appId: cfg.appId, appSecret: cfg.appSecret });
  const api = new sdk.Client({ appId: cfg.appId, appSecret: cfg.appSecret });

  return {
    async connect(onMessage) {
      const dispatcher = new sdk.EventDispatcher({});
      dispatcher.register({
        'im.message.receive_v1': async (data: unknown) => {
          // SDK 给的可能是 { event: {...} } 也可能直接是 event 本体
          const body = (data ?? {}) as { event?: FeishuIncoming };
          onMessage(body.event ?? (body as FeishuIncoming));
        }
      });
      await ws.start({ eventDispatcher: dispatcher });
    },
    async close() {
      await ws.close();
    },
    async sendText(chatId, text) {
      await api.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text })
        }
      });
    }
  };
}
