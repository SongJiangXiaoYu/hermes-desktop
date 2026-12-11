import type { DatabaseSync } from 'node:sqlite';
import { ledgerKindLabel, type PlatformLedgerRow } from '@hermes/platform-core';
import type { SqlValue } from '../db.js';

/** 流水:可按账户、类型筛选。每一行带上账户标签(对账时不用再回头查账户表)。 */
export function listLedger(
  db: DatabaseSync,
  filters: { accountId?: string; kind?: string; limit?: number }
): PlatformLedgerRow[] {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filters.accountId) {
    where.push('l.account_id = ?');
    params.push(filters.accountId);
  }
  if (filters.kind) {
    where.push('l.kind = ?');
    params.push(filters.kind);
  }
  const sql =
    'SELECT l.id, l.account_id, l.request_id, l.kind, l.amount_usd, l.note, l.created_at,' +
    ' a.label AS account_label' +
    ' FROM ledger l LEFT JOIN accounts a ON a.id = l.account_id' +
    (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY l.created_at DESC, l.id DESC LIMIT ?';
  const limit = Math.max(1, Math.min(filters.limit ?? 200, 2000));
  const rows = db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const kind = String(row['kind'] ?? '');
    return {
      id: Number(row['id'] ?? 0),
      accountId: String(row['account_id'] ?? ''),
      accountLabel: String(row['account_label'] ?? ''),
      requestId: String(row['request_id'] ?? ''),
      kind,
      kindLabel: ledgerKindLabel(kind),
      amountUsd: Number(row['amount_usd'] ?? 0),
      note: String(row['note'] ?? ''),
      createdAt: Number(row['created_at'] ?? 0)
    };
  });
}
