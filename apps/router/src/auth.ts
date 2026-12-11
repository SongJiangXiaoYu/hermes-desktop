import type { DatabaseSync } from 'node:sqlite';
import { findAccountByToken, type AccountRow } from './ledger.js';
import { ACCOUNT_STATUS_ACTIVE } from './constants.js';

export interface AuthResult {
  ok: boolean;
  status: number;
  account?: AccountRow;
  error?: string;
}

/** 从 Authorization 头里取 Bearer 令牌。 */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m && m[1] ? m[1] : null;
}

/**
 * 校验令牌。
 *
 * 401 = 令牌不对(401 会让客户端停止重试 —— Key 错了重试没有意义)。
 * 403 = 账号被停用。
 */
export function authenticate(db: DatabaseSync, header: string | undefined): AuthResult {
  const token = bearerToken(header);
  if (!token) return { ok: false, status: 401, error: '缺少或格式不对的 Authorization 头' };
  const account = findAccountByToken(db, token);
  if (!account) return { ok: false, status: 401, error: '令牌无效' };
  if (account.status !== ACCOUNT_STATUS_ACTIVE) return { ok: false, status: 403, error: '账号已停用' };
  return { ok: true, status: 200, account };
}
