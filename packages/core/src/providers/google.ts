import type {
  ChatMessage, ProviderAdapter, ProviderEvent, ProviderRequest
} from './types.js';

export interface GoogleOptions {
  apiKey: string;
  /** 默认 https://generativelanguage.googleapis.com/v1beta */
  baseUrl?: string;
  id?: string;
  label?: string;
}

/** 内部消息 → Gemini contents 形状 */
export function toGeminiContents(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: m.toolName ?? 'tool',
            response: { content: m.toolResult ?? m.content }
          }
        }]
      });
    } else if (m.role === 'assistant' && m.toolName) {
      out.push({
        role: 'model',
        parts: [{
          functionCall: {
            name: m.toolName,
            args: (m.toolInput ?? {}) as Record<string, unknown>
          }
        }]
      });
    } else {
      out.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      });
    }
  }
  return out;
}

/** Google Gemini 适配器(streamGenerateContent + alt=sse) */
export function createGoogleAdapter(opts: GoogleOptions): ProviderAdapter {
  const id = opts.id ?? 'google';
  const label = opts.label ?? 'Google Gemini';
  const base = (opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');

  return {
    id,
    label,
    supportsReasoning: true,
    supportsTools: true,
    async listModels() {
      try {
        const res = await fetch(base + '/models?key=' + encodeURIComponent(opts.apiKey));
        if (!res.ok) return [];
        const data = await res.json() as { models?: Array<{ name?: string }> };
        return (data.models ?? [])
          .map((m) => String(m.name ?? '').replace(/^models\//, ''))
          .filter(Boolean);
      } catch {
        return [];
      }
    },

    async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
      const body: Record<string, unknown> = {
        contents: toGeminiContents(req.messages),
        generationConfig: { maxOutputTokens: req.maxTokens }
      };
      if (req.system) {
        body['systemInstruction'] = { parts: [{ text: req.system }] };
      }
      if (req.tools && req.tools.length > 0) {
        body['tools'] = [{
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.inputSchema
          }))
        }];
      }

      const url = base + '/models/' + encodeURIComponent(req.model) +
        ':streamGenerateContent?alt=sse&key=' + encodeURIComponent(opts.apiKey);

      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: req.signal
        });
      } catch (err) {
        yield { kind: 'error', message: err instanceof Error ? err.message : String(err) };
        return;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        yield { kind: 'error', message: 'HTTP ' + res.status + ': ' + text.slice(0, 300), status: res.status };
        return;
      }
      if (!res.body) {
        yield { kind: 'error', message: '响应没有 body' };
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let callSeq = 0;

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
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string; functionCall?: { name?: string; args?: unknown } }> };
              finishReason?: string;
            }>;
            usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
          };
          try { json = JSON.parse(payload); } catch { continue; }

          const cand = json.candidates?.[0];
          for (const part of cand?.content?.parts ?? []) {
            if (typeof part.text === 'string' && part.text.length > 0) {
              yield { kind: 'text_delta', text: part.text };
            }
            if (part.functionCall) {
              const cid = 'call_' + (++callSeq);
              yield { kind: 'tool_call_start', id: cid, name: part.functionCall.name ?? '' };
              yield {
                kind: 'tool_call_end',
                id: cid,
                name: part.functionCall.name ?? '',
                input: part.functionCall.args ?? {}
              };
            }
          }
          if (json.usageMetadata) {
            yield {
              kind: 'usage',
              inputTokens: json.usageMetadata.promptTokenCount ?? 0,
              outputTokens: json.usageMetadata.candidatesTokenCount ?? 0
            };
          }
          if (cand?.finishReason) {
            yield { kind: 'done', stopReason: cand.finishReason };
          }
        }
      }
    }
  };
}
