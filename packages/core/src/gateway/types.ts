/** 网关统一接口(规格 §3.7)。各平台实现它,Core 只认这套事件。 */

export interface GatewayMessage {
  /** 平台内的消息 id */
  id: string;
  /** 会话键:平台 + chat id */
  chatId: string;
  /** 平台用户 id(远程审批要按它做白名单) */
  userId: string;
  userName?: string;
  text: string;
  platform: string;
}

export interface GatewayButton {
  text: string;
  /** 回调数据,如 ap:<approvalId>:approve */
  data: string;
}

export type GatewayEvent =
  | { kind: 'message'; message: GatewayMessage }
  | {
      kind: 'callback';
      id: string;
      userId: string;
      userName?: string;
      data: string;
      chatId: string;
    };

export interface GatewayAdapter {
  id: string;
  label: string;
  /** 是否已配置好(没配 token 就不轮询) */
  isConfigured(): boolean;
  sendMessage(target: { chatId: string; text: string; buttons?: GatewayButton[] }): Promise<void>;
  /** 取下一个事件;没有就返回 null */
  receiveEvent(signal?: AbortSignal): Promise<GatewayEvent | null>;
}

/** 网关来源的审批请求(§6.6) */
export interface GatewayApprovalRequest {
  approvalId: string;
  toolId: string;
  tier: string;
  summary: string;
  reason: string;
  platform: string;
  chatId: string;
  userId: string;
}
