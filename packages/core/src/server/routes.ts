import type { DatabaseSync } from 'node:sqlite';
import type { SessionSummary, CreateSessionRequest } from '@hermes/shared';
import { randomUUID } from 'node:crypto';

export interface RouterRequest {
  method: string;
  path: string;
  body: unknown;
  params?: Record<string, string>;
  /** 查询字符串参数(来自 URL 的 ?a=1&b=2) */
  query?: Record<string, string>;
}

export interface RouterResponse {
  status: number;
  body: unknown;
  /**
   * 二进制响应(背景图之类)。
   *
   * 给了它就直接写出去,body 不再序列化 —— 默认全是 JSON,图片走这条路。
   */
  raw?: Uint8Array;
  /** raw 响应时附带的响应头(比如 content-type) */
  headers?: Record<string, string>;
}

type Handler = (req: RouterRequest) => RouterResponse | Promise<RouterResponse>;

export interface Route {
  method: string;
  pattern: RegExp;
  names: string[];
  handler: Handler;
}

export class Router {
  private readonly routes: Route[] = [];

  add(method: string, path: string, handler: Handler): this {
    const names: string[] = [];
    const pattern = new RegExp(
      '^' +
        path.replace(/:[A-Za-z0-9_]+/g, (m) => {
          names.push(m.slice(1));
          return '([^/]+)';
        }) +
        '$'
    );
    this.routes.push({ method, pattern, names, handler });
    return this;
  }

  get(path: string, handler: Handler): this { return this.add('GET', path, handler); }
  post(path: string, handler: Handler): this { return this.add('POST', path, handler); }
  delete(path: string, handler: Handler): this { return this.add('DELETE', path, handler); }
  put(path: string, handler: Handler): this { return this.add('PUT', path, handler); }

  async handle(req: RouterRequest): Promise<RouterResponse> {
    for (const route of this.routes) {
      if (route.method !== req.method) continue;
      const m = route.pattern.exec(req.path);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.names.forEach((n, i) => {
        const raw = m[i + 1] ?? '';
        try {
          params[n] = decodeURIComponent(raw);
        } catch {
          // 畸形百分号(/%zz)会让 decodeURIComponent 抛 URIError,
          // 抛出去等于整个请求悬着 —— 按字面量处理,让路由自己回 404。
          params[n] = raw;
        }
      });
      return await route.handler({ ...req, params });
    }
    return { status: 404, body: { ok: false, error: 'not found' } };
  }
}

export function listSessions(db: DatabaseSync): SessionSummary[] {
  const rows = db.prepare(
    'SELECT s.id, s.title, s.created_at, s.updated_at,' +
            ' (SELECT count(*) FROM messages m WHERE m.session_id = s.id) AS message_count' +
    ' FROM sessions s ORDER BY s.updated_at DESC'
  ).all() as unknown as Array<{
    id: string; title: string; created_at: number; updated_at: number; message_count: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    messageCount: r.message_count
  }));
}

export function createSession(db: DatabaseSync, req: CreateSessionRequest): SessionSummary {
  const now = Date.now();
  const id = randomUUID();
  const title = req.title?.trim() || '新会话';
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run(id, title, now, now);
  return { id, title, createdAt: now, updatedAt: now, messageCount: 0 };
}

export function getSession(db: DatabaseSync, id: string): SessionSummary | null {
  const row = db.prepare(
    'SELECT s.id, s.title, s.created_at, s.updated_at,' +
            ' (SELECT count(*) FROM messages m WHERE m.session_id = s.id) AS message_count' +
    ' FROM sessions s WHERE s.id = ?'
  ).get(id) as unknown as {
    id: string; title: string; created_at: number; updated_at: number; message_count: number;
  } | undefined;
  if (!row) return null;
  return {
    id: row.id, title: row.title, createdAt: row.created_at,
    updatedAt: row.updated_at, messageCount: row.message_count
  };
}

export function deleteSession(db: DatabaseSync, id: string): boolean {
  const info = db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  return Number(info.changes) > 0;
}

/** 重命名会话。标题去空白、限长,空标题拒绝。 */
export function renameSession(db: DatabaseSync, id: string, title: string): SessionSummary | null {
  const clean = String(title ?? '').trim().slice(0, 120);
  if (!clean) return null;
  const info = db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
    .run(clean, Date.now(), id);
  if (Number(info.changes) === 0) return null;
  return getSession(db, id);
}