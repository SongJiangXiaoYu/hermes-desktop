import type { IncomingMessage, ServerResponse } from 'node:http';

/** 读请求体(UTF-8 文本)。 */
export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** 发 JSON。响应头已经发出去了就只结束响应(别再写头)。 */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

/** 解析 JSON 请求体。必须是对象 —— 数组/数字/字符串都当 400。 */
export function parseJsonObject(
  raw: string
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (raw.trim() === '') return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: '请求体不是合法 JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** 取字符串字段。 */
export function strField(body: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = body[name];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

/** 取数字字段(接受数字或能转成数字的字符串)。 */
export function numField(body: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const name of names) {
    const v = body[name];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

/** 取布尔字段。 */
export function boolField(body: Record<string, unknown>, ...names: string[]): boolean | undefined {
  for (const name of names) {
    const v = body[name];
    if (typeof v === 'boolean') return v;
    if (v === 1 || v === 0) return v === 1;
    if (typeof v === 'string' && (v === 'true' || v === 'false')) return v === 'true';
  }
  return undefined;
}
