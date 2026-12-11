import {
  VALIDATION_CODES,
  formatValidationIssues,
  isErrorCode,
  type ValidationCode,
  type ValidationIssue
} from '@hermes/router-core';
import type {
  ChatMessage, ProviderAdapter, ProviderEvent, ProviderRequest
} from './types.js';

export interface OpenAIOptions {
  apiKey: string;
  /** API 基址;OpenAI 官方是 https://api.openai.com/v1,兼容厂商换成自己的 */
  baseUrl?: string;
  id?: string;
  label?: string;
  headers?: Record<string, string>;
  /**
   * 额外顶层字段名。设了之后,chunk 里这个字段的内容会作为 'extra' 事件吐出来。
   * 调度服务靠它在 SSE 末尾带回实际模型与成本。
   *
   * 注意:**每个**带该字段的 chunk 都会产生一条 'extra'。
   * 消费方必须自己去重(按 request_id 或取最后一条),否则成本会被重复记账。
   */
  extraField?: string;
}

/**
 * 解析错误响应体 —— 读不出来就是 null。
 *
 * 只读三样:code(响应级错误码)、error(人话)、errors(字段级明细)。
 * 别的字段一律不看:响应体是服务端给的,不是我们的契约。
 */
function parseErrorBody(text: string): { code?: unknown; error?: unknown; errors?: unknown } | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { code?: unknown; error?: unknown; errors?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 把字段级明细(errors[])读成一句人话。
 *
 * **只认形状对的条目**:field / message 要是字符串,code 得在 VALIDATION_CODES 里。
 * 读不懂就当没有 —— 宁可少说,也不把乱码当结论。
 */
function formatIssues(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  const issues: ValidationIssue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as { field?: unknown; code?: unknown; message?: unknown };
    if (typeof o.field !== 'string' || typeof o.message !== 'string') continue;
    if (!VALIDATION_CODES.includes(o.code as ValidationCode)) continue;
    issues.push({ field: o.field, code: o.code as ValidationCode, message: o.message });
  }
  return issues.length > 0 ? formatValidationIssues(issues) : '';
}

interface RawToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** 内部消息 → OpenAI Chat Completions 形状 */
export function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId ?? '',
        content: m.toolResult ?? m.content
      });
    } else if (m.role === 'assistant' && m.toolName) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: [{
          id: m.toolCallId ?? '',
          type: 'function',
          function: {
            name: m.toolName,
            arguments: JSON.stringify(m.toolInput ?? {})
          }
        }]
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

/**
 * OpenAI Chat Completions 兼容适配器。
 * 官方 OpenAI / DeepSeek / Kimi / 智谱 / OpenRouter / 硅基流动 等都用这套协议,
 * 换 baseUrl 即可复用。
 */
export function createOpenAIAdapter(opts: OpenAIOptions): ProviderAdapter {
  const id = opts.id ?? 'openai';
  const label = opts.label ?? 'OpenAI';
  const base = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');

  return {
    id,
    label,
    supportsReasoning: true,
    supportsTools: true,
    async listModels() {
      try {
        const res = await fetch(base + '/models', {
          headers: { authorization: 'Bearer ' + opts.apiKey, ...(opts.headers ?? {}) }
        });
        if (!res.ok) return [];
        const data = await res.json() as { data?: Array<{ id?: string }> };
        return (data.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean);
      } catch {
        return [];
      }
    },

    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      // 系统提示**要发出去**。OpenAI 兼容协议把它放在 messages 的第一条
      // (role:'system')。
      //
      // 不发 = 模型根本看不到系统提示 —— 编排的分工表、记忆注入、技能注入
      // 全都靠它(它们都拼在 system 里)。
      // Anthropic 与 Google 适配器一直都有这一句,这里以前漏了。
      const messages = req.system
        ? [{ role: 'system', content: req.system }, ...toOpenAIMessages(req.messages)]
        : toOpenAIMessages(req.messages);
      const body: Record<string, unknown> = {
        model: req.model,
        messages,
        stream: true,
        max_tokens: req.maxTokens
      };
      // 温度:只在有值时发(默认不发,老行为不变)。
      if (req.temperature !== undefined) body['temperature'] = req.temperature;
      if (req.tools && req.tools.length > 0) {
        body['tools'] = req.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.inputSchema
          }
        }));
      }
      if (req.effort) body['reasoning_effort'] = req.effort;

      let res: Response;
      try {
        res = await fetch(base + '/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + opts.apiKey,
            ...(opts.headers ?? {}),
            // 请求级请求头放**最后**:它跟着这一次请求走,比 provider 的固定配置更具体。
            ...(req.headers ?? {})
          },
          body: JSON.stringify(body),
          signal: req.signal
        });
      } catch (err) {
        yield { kind: 'error', message: err instanceof Error ? err.message : String(err) };
        return;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        // 解析响应体:调度服务回的是 {ok:false, code:'<错误码>', error:'<人话>'}。
        //
        // **按 code 分辨哪一类错**,不靠猜状态码:同一个 400 可能是「参数不对」
        // 也可能是「模型不存在」,猜错了用户会去改一个根本没坏的设置。
        const body = parseErrorBody(text);
        const code = body && isErrorCode(body.code) ? body.code : undefined;

        let msg: string;
        if (code) {
          // 有错误码 → 用服务端那句人话(别把整段 JSON 甩给用户)。
          msg = typeof body?.error === 'string' && body.error
            ? body.error
            : 'HTTP ' + res.status;
          // 字段级明细(参数校验那一类):一次报全,别只说「参数不对」。
          const issues = formatIssues(body?.errors);
          if (issues) msg = msg + ' —— ' + issues;
        } else {
          msg = 'HTTP ' + res.status + ': ' + text.slice(0, 300);
          const em = body && body.error && typeof body.error === 'object'
            ? (body.error as { message?: unknown }).message
            : undefined;
          if (typeof em === 'string' && em) msg = 'HTTP ' + res.status + ': ' + em;
        }
        yield {
          kind: 'error',
          message: msg,
          status: res.status,
          ...(code ? { code } : {})
        };
        return;
      }
      if (!res.body) {
        yield { kind: 'error', message: '响应没有 body' };
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const calls = new Map<number, { id: string; name: string; args: string; started: boolean }>();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          let json: {
            choices?: Array<{
              delta?: {
                content?: string;
                reasoning_content?: string;
                tool_calls?: RawToolCall[];
              };
              finish_reason?: string | null;
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
            [key: string]: unknown;
          };
          try { json = JSON.parse(payload); } catch { continue; }

          const choice = json.choices?.[0];
          const delta = choice?.delta ?? {};

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield { kind: 'text_delta', text: delta.content };
          }
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            yield { kind: 'reasoning_delta', text: delta.reasoning_content };
          }

          for (const tc of delta.tool_calls ?? []) {
            const key = tc.index ?? 0;
            const cur = calls.get(key) ?? { id: '', name: '', args: '', started: false };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name = tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            calls.set(key, cur);
            if (!cur.started && cur.name) {
              cur.started = true;
              yield { kind: 'tool_call_start', id: cur.id, name: cur.name };
            }
          }

          if (opts.extraField) {
            const extra = (json as Record<string, unknown>)[opts.extraField];
            if (extra && typeof extra === 'object') {
              yield { kind: 'extra', payload: extra as Record<string, unknown> };
            }
          }

          if (json.usage) {
            yield {
              kind: 'usage',
              inputTokens: json.usage.prompt_tokens ?? 0,
              outputTokens: json.usage.completion_tokens ?? 0
            };
          }

          if (choice?.finish_reason) {
            for (const cur of calls.values()) {
              let input: unknown = {};
              try { input = cur.args ? JSON.parse(cur.args) : {}; } catch { input = { _raw: cur.args }; }
              yield { kind: 'tool_call_end', id: cur.id, name: cur.name, input };
            }
            calls.clear();
            yield { kind: 'done', stopReason: choice.finish_reason };
          }
        }
      }
    }
  };
}
