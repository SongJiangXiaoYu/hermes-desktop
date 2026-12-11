/**
 * Provider 统一接口。
 * 各家原生适配器实现它,把各自的流式协议归一化成同一套事件。
 * UI 只认这套事件,不感知底层是哪家模型。
 */

export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: string;
  /** 助手消息附带的思考内容(用于跨轮保留推理连续性) */
  reasoning?: string;
  /** 工具调用的 provider 侧 id(tool_use.id / tool_result.tool_use_id) */
  toolCallId?: string;
  /** 工具执行是否成功(仅工具结果消息有) */
  toolOk?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ProviderRequest {
  model: string;
  system?: string;
  messages: ChatMessage[];
  maxTokens: number;
  tools?: ToolSpec[];
  /** 推理深度 */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * 采样温度(0~2)。
   *
   * **可选,默认不发** —— 老行为不变:没给就不把这个字段发到上游
   * (多发一个字段就多一处可能出错的差异)。
   */
  temperature?: number;
  signal?: AbortSignal;
  /**
   * **请求级**的附加请求头(只这一跳带)。
   *
   * 为什么要有这一层:有些上游按**请求头**记账 —— 调度服务的
   * `x-yueya-task-id` 就是把同一次任务的多跳串起来的。
   * 附加头不属于某个 provider 的固定配置:它跟着**这一次请求**走
   * (任务 id、追踪 id 都是这一跳的事)。
   *
   * 只有 OpenAI 兼容适配器会合并它;别的适配器可以**忽略**这个可选字段
   * (不认识的头本来也不该乱发)。
   */
  headers?: Record<string, string>;
}

/** 归一化后的流式事件 */
export type ProviderEvent =
  | { kind: 'text_delta'; text: string }
  | { kind: 'reasoning_delta'; text: string }
  | { kind: 'tool_call_start'; id: string; name: string }
  | { kind: 'tool_call_delta'; id: string; partialJson: string }
  | { kind: 'tool_call_end'; id: string; name: string; input: unknown }
  | { kind: 'usage'; inputTokens: number; outputTokens: number }
  | { kind: 'done'; stopReason: string }
  /** 出错了。code 是**服务端给的稳定错误码**(唯一真源:@hermes/router-core 的 error-codes);
   *  拿不到就是没有 —— 不猜(猜错了用户会去改一个根本没坏的设置)。 */
  | { kind: 'error'; message: string; status?: number; code?: string }
  /** 每个带该顶层字段的 chunk 都会产生一条 —— 消费方要自己去重(按 request_id 或取最后一条),否则会重复记账 */
  | { kind: 'extra'; payload: Record<string, unknown> }
  | { kind: 'route_info'; requestId: string; provider: string; model: string; tier: string; costUsd: number; priced: boolean; usageEstimated: boolean; difficulty: string; decisionSource: string; decisionModel: string; decisionPreferred: string; decisionReason: string; decisionConfidence: number; decisionLatencyMs: number; decisionWorkers: string; decisionWorkersReason: string; decisionParamsReason: string };

export interface ProviderAdapter {
  readonly id: string;
  readonly label: string;
  readonly supportsReasoning: boolean;
  readonly supportsTools: boolean;
  listModels(): Promise<string[]>;
  stream(req: ProviderRequest): AsyncIterable<ProviderEvent>;
}
