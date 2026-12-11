import type { DatabaseSync } from 'node:sqlite';

export interface GatewaySession {
  /** platform:chatId */
  chatKey: string;
  sessionId: string;
  platform: string;
  chatId: string;
  updatedAt: number;
}

interface Row {
  chat_key: string;
  session_id: string;
  platform: string;
  chat_id: string;
  updated_at: number;
}

export function getGatewaySession(db: DatabaseSync, chatKey: string): GatewaySession | undefined {
  const r = db.prepare('SELECT * FROM gateway_sessions WHERE chat_key = ?').get(chatKey) as Row | undefined;
  if (!r) return undefined;
  return {
    chatKey: r.chat_key,
    sessionId: r.session_id,
    platform: r.platform,
    chatId: r.chat_id,
    updatedAt: r.updated_at
  };
}

export function upsertGatewaySession(
  db: DatabaseSync,
  chatKey: string,
  sessionId: string,
  platform: string,
  chatId: string
): GatewaySession {
  const now = Date.now();
  db.prepare(
    'INSERT INTO gateway_sessions(chat_key, session_id, platform, chat_id, updated_at)' +
    ' VALUES (?,?,?,?,?)' +
    ' ON CONFLICT(chat_key) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at'
  ).run(chatKey, sessionId, platform, chatId, now);
  return { chatKey, sessionId, platform, chatId, updatedAt: now };
}

export function listGatewaySessions(db: DatabaseSync): GatewaySession[] {
  const rows = db.prepare('SELECT * FROM gateway_sessions ORDER BY updated_at DESC').all() as unknown as Row[];
  return rows.map((r) => ({
    chatKey: r.chat_key,
    sessionId: r.session_id,
    platform: r.platform,
    chatId: r.chat_id,
    updatedAt: r.updated_at
  }));
}
