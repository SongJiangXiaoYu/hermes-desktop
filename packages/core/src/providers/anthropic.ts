import type {
  ChatMessage,
  ProviderAdapter,
  ProviderEvent,
  ProviderRequest,
  ToolSpec
} from './types.js';

/** Anthropic Messages API 的流式事件(SSE) */
interface SseEvent {
  type: string;
  index?: number;
  content_block?: { type: string; id?: string; name?: string; text?: string };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    thinking?: string;
    stop_reason?: string;
  };
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: { usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string };
  error?: { type?: string; message?: string };
}

export interface AnthropicOptions {
  baseUrl: string;
  apiKey: string;
  /** MiniMax-M3.1-Flash 始终思考,禁用会 400;Anthropic 原生可关 */
  alwaysThinking?: boolean;
  anthropicVersion?: string;
}

/** 把内部消息转成 Anthropic 的 content 块 */
function toContentBlocks(m: ChatMessage): unknown[] {
  if (m.role === 'tool') {
    return [{
      type: 'tool_result',
      tool_use_id: m.toolCallId ?? m.toolName ?? '',
      content: m.toolResult ?? m.content
    }];
  }
  if (m.role === 'assistant' && m.toolName) {
    return [{
      type: 'tool_use',
      id: m.toolCallId ?? '',
      name: m.toolName,
      input: m.toolInput ?? {}
    }];
  }
  return [{ type: 'text', text: m.content }];
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id: string;
  readonly label: string;
  readonly supportsReasoning = true;
  readonly supportsTools = true;

  constructor(
    id: string,
    label: string,
    private readonly opts: AnthropicOptions
  ) {
    this.id = id;
    this.label = label;
  }

  async listModels(): Promise<string[]> {
    return [];
  }

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    const payload = this.buildPayload(req);

    const res = await fetch(this.opts.baseUrl.replace(/\/$/, '') + '/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.opts.apiKey,
        'authorization': 'Bearer ' + this.opts.apiKey,
        'anthropic-version': this.opts.anthropicVersion ?? '2023-06-01'
      },
      body: JSON.stringify(payload),
      signal: req.signal
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      yield { kind: 'error', message: 'HTTP ' + res.status + ': ' + text.slice(0, 400), status: res.status };
      return;
    }
    if (!res.body) {
      yield { kind: 'error', message: '响应没有 body' };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // 按 content block index 累积工具调用的 partial JSON
    const toolBlocks = new Map<number, { id: string; name: string; json: string }>();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payloadText = line.slice(5).trim();
        if (!payloadText || payloadText === '[DONE]') continue;
        let evt: SseEvent;
        try { evt = JSON.parse(payloadText) as SseEvent; } catch { continue; }
        // yield* 直接把 handleEvent 产出的事件送进外层流,不能再 for..of 消费一次
        yield* this.handleEvent(evt, toolBlocks);
      }
    }
  }

  private async *handleEvent(
    evt: SseEvent,
    toolBlocks: Map<number, { id: string; name: string; json: string }>
  ): AsyncGenerator<ProviderEvent> {
    switch (evt.type) {
      case 'content_block_start': {
        const cb = evt.content_block;
        if (cb?.type === 'tool_use' && typeof evt.index === 'number') {
          toolBlocks.set(evt.index, { id: cb.id ?? '', name: cb.name ?? '', json: '' });
          yield { kind: 'tool_call_start', id: cb.id ?? '', name: cb.name ?? '' };
        }
        return;
      }
      case 'content_block_delta': {
        const d = evt.delta;
        if (!d) return;
        if (d.type === 'text_delta' && typeof d.text === 'string') {
          yield { kind: 'text_delta', text: d.text };
        } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
          yield { kind: 'reasoning_delta', text: d.thinking };
        } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
          if (typeof evt.index === 'number') {
            const blk = toolBlocks.get(evt.index);
            if (blk) {
              blk.json += d.partial_json;
              yield { kind: 'tool_call_delta', id: blk.id, partialJson: d.partial_json };
            }
          }
        }
        return;
      }
      case 'content_block_stop': {
        if (typeof evt.index === 'number') {
          const blk = toolBlocks.get(evt.index);
          if (blk) {
            toolBlocks.delete(evt.index);
            let input: unknown = {};
            try { input = blk.json ? JSON.parse(blk.json) : {}; } catch { input = { _raw: blk.json }; }
            yield { kind: 'tool_call_end', id: blk.id, name: blk.name, input };
          }
        }
        return;
      }
      case 'message_start': {
        const u = evt.message?.usage;
        if (u) yield { kind: 'usage', inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 };
        return;
      }
      case 'message_delta': {
        const u = evt.usage;
        if (u) yield { kind: 'usage', inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 };
        if (evt.delta?.stop_reason) {
          yield { kind: 'done', stopReason: evt.delta.stop_reason };
        }
        return;
      }
      case 'error': {
        yield { kind: 'error', message: evt.error?.message ?? '未知错误' };
        return;
      }
      default:
        return;
    }
  }

  /**
   * 把内部消息转成 Anthropic 的 messages 数组。
   * 相邻同 role 的消息合并成一条(Anthropic 要求 user/assistant 交替),
   * 工具调用与工具结果因此能落在正确的位置上。
   */
  private toMessages(msgs: ChatMessage[]): Array<{ role: string; content: unknown[] }> {
    const out: Array<{ role: string; content: unknown[] }> = [];
    for (const m of msgs) {
      if (m.role === 'assistant' && !m.content && !m.toolName) continue;
      const role = m.role === 'tool' ? 'user' : m.role;
      const blocks = toContentBlocks(m);
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(...blocks);
      else out.push({ role, content: blocks });
    }
    return out;
  }

  private buildPayload(req: ProviderRequest): Record<string, unknown> {
    const messages = this.toMessages(req.messages);

    const payload: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens,
      messages,
      stream: true
    };
    if (req.system) payload['system'] = req.system;

    if (req.tools && req.tools.length > 0) {
      payload['tools'] = req.tools.map((t: ToolSpec) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema
      }));
    }

    if (this.opts.alwaysThinking) {
      // M3.1-Flash 始终思考;用 output_config.effort 调深度,禁用会 400
      payload['output_config'] = { effort: req.effort ?? 'medium' };
    } else {
      payload['thinking'] = { type: 'enabled', budget_tokens: 2048 };
    }

    return payload;
  }
}
