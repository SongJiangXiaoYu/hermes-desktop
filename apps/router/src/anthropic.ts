/**
 * Anthropic 原生 API 的适配层。
 *
 * Anthropic 的原生接口**不是** OpenAI 兼容:请求形状、SSE 事件、鉴权头都不一样。
 * 客户端只认 OpenAI 兼容(它不知道上游是谁),所以路由器要翻译:
 * 发出去的请求翻译成 Anthropic 的形状,回来的事件翻译回 OpenAI 的形状。
 *
 * 纯函数,不 IO —— 能单测。
 */

/** Anthropic 官方端点(到 /v1 这一层)。 */
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';

/**
 * anthropic-version 头:必填。
 * 少了它,Anthropic 直接 400。
 */
export const ANTHROPIC_VERSION = '2023-06-01';

/**
 * max_tokens 在 Anthropic 是必填项,在 OpenAI 是可选的。
 * 客户端没给就用这个 —— 够一次正常回答。
 */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

/** 客户端发来的请求里,我们关心的那几个字段。 */
export interface OpenAIShapeBody {
  model?: unknown;
  messages?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  stop?: unknown;
  [k: string]: unknown;
}

export interface AnthropicCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** 把一段内容压成纯文本(Anthropic 的 system 字段只收字符串)。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const t = (part as { text?: unknown }).text;
        if (typeof t === 'string') return t;
      }
      return '';
    })
    .join('');
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * OpenAI 形状的请求 → Anthropic 形状。
 *
 * 两处形状不同:
 * 1. Anthropic 没有 system 消息,系统提示要单独放进 system 字段;
 * 2. max_tokens 是必填项。
 */
export function toAnthropicCall(args: {
  model: string;
  apiKey: string;
  body: OpenAIShapeBody;
  baseUrl: string;
}): AnthropicCall {
  const body = args.body;
  const messages: Array<{ role: string; content: unknown }> = [];
  const systemParts: string[] = [];
  const raw = Array.isArray(body.messages) ? body.messages : [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const mm = m as { role?: unknown; content?: unknown };
    const role = typeof mm.role === 'string' ? mm.role : 'user';
    if (role === 'system' || role === 'developer') {
      systemParts.push(textOf(mm.content));
      continue;
    }
    // Anthropic 的角色只有 user / assistant。
    messages.push({
      role: role === 'assistant' ? 'assistant' : 'user',
      content: mm.content
    });
  }
  const out: Record<string, unknown> = {
    model: args.model,
    max_tokens: numberOr(body.max_completion_tokens ?? body.max_tokens, DEFAULT_ANTHROPIC_MAX_TOKENS),
    stream: true,
    messages
  };
  if (systemParts.length > 0) out['system'] = systemParts.join('\n\n');
  if (typeof body.temperature === 'number') out['temperature'] = body.temperature;
  if (typeof body.top_p === 'number') out['top_p'] = body.top_p;
  if (typeof body.stop === 'string') out['stop_sequences'] = [body.stop];
  else if (Array.isArray(body.stop)) out['stop_sequences'] = body.stop;
  return {
    url: args.baseUrl.replace(/\/+$/, '') + '/messages',
    headers: {
      'content-type': 'application/json',
      // Anthropic 用 x-api-key,不是 Authorization: Bearer。
      'x-api-key': args.apiKey,
      'anthropic-version': ANTHROPIC_VERSION
    },
    body: out
  };
}

/** 一次调用报上来的用量。 */
export interface AnthropicUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface AnthropicTranslation {
  /**
   * 转出来的 OpenAI 形状的块;没有就空数组。
   *
   * 给的是**对象**而不是字符串:调用方要用同一套逻辑去读 usage 与正文长度
   * (OpenAI 那条路径也是这么读的),转成字符串再解析回去是白折腾。
   */
  chunks: Array<Record<string, unknown>>;
  /** 这次事件带出来的用量(有才有) */
  usage?: AnthropicUsage;
}

/** 从 Anthropic 的 usage 字段里读出用量(字段名与 OpenAI 完全不同)。 */
function usageOf(usage: Record<string, unknown> | undefined): AnthropicUsage | undefined {
  if (!usage) return undefined;
  const input = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : undefined;
  const output = typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : undefined;
  const cache = typeof usage['cache_read_input_tokens'] === 'number'
    ? usage['cache_read_input_tokens']
    : undefined;
  if (input === undefined && output === undefined && cache === undefined) return undefined;
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cache ?? 0
  };
}

/**
 * Anthropic 的一条 SSE 事件 → OpenAI 形状。
 *
 * Anthropic 的事件类型:
 *   message_start       带输入用量
 *   content_block_delta 带正文增量(text_delta 才是正文,别的类型是思考)
 *   message_delta       带结束原因与输出用量
 *   message_stop        结束
 *
 * 转不出来的(比如 ping、思考增量)返回空 lines —— 不是正文就别写给客户端。
 */
export function translateAnthropicEvent(data: string): AnthropicTranslation {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return { chunks: [] };
  }
  const type = typeof ev['type'] === 'string' ? ev['type'] : '';
  if (type === 'content_block_delta') {
    const delta = ev['delta'] as { type?: string; text?: string } | undefined;
    if (!delta || delta.type !== 'text_delta' || typeof delta.text !== 'string') {
      return { chunks: [] };
    }
    return {
      chunks: [
        {
          choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }]
        }
      ]
    };
  }
  if (type === 'message_delta') {
    const usage = usageOf(ev['usage'] as Record<string, unknown> | undefined);
    const delta = ev['delta'] as { stop_reason?: string } | undefined;
    const chunk: Record<string, unknown> = {
      choices: [{ index: 0, delta: {}, finish_reason: delta?.stop_reason ?? 'stop' }]
    };
    if (usage) {
      chunk['usage'] = {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: usage.inputTokens + usage.outputTokens
      };
    }
    return { chunks: [chunk], usage };
  }
  if (type === 'message_start') {
    const message = ev['message'] as { usage?: Record<string, unknown> } | undefined;
    const usage = usageOf(message?.usage);
    return { chunks: [], usage };
  }
  return { chunks: [] };
}
