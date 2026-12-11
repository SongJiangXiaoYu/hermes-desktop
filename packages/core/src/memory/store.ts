import type { DatabaseSync } from 'node:sqlite';
import { buildMatchQuery, ftsIndexText } from './tokenize.js';

/** 语义记忆条目 */
export interface MemoryFact {
  id: number;
  /** 原文(可读、可编辑、可展示) */
  body: string;
  kind: string;
  tags: string;
  source: string;
  createdAt: number;
  /** bm25 原始分:负数,越小越相关 */
  score: number;
  /** 归一化百分制 0~100(同一查询内可比,跨查询不可比) */
  percent: number;
}

interface RawRow {
  id: number;
  text: string;
  kind: string;
  tags: string;
  source: string;
  created_at: number;
  score: number;
}

function normalize(rows: RawRow[]): MemoryFact[] {
  let maxAbs = 0;
  for (const r of rows) maxAbs = Math.max(maxAbs, Math.abs(r.score));
  return rows.map((r) => ({
    id: r.id,
    body: r.text,
    kind: r.kind,
    tags: r.tags,
    source: r.source,
    createdAt: r.created_at,
    score: r.score,
    percent: maxAbs > 0 ? Math.round((Math.abs(r.score) / maxAbs) * 100) : 0
  }));
}

/** 写入一条语义记忆,返回 rowid */
export function rememberFact(
  db: DatabaseSync,
  input: { body: string; kind?: string; tags?: string; source?: string }
): number {
  const body = input.body.trim();
  const tokens = ftsIndexText(body);
  const info = db.prepare(
    'INSERT INTO memory_fts(body, text, kind, tags, source, created_at) VALUES (?,?,?,?,?,?)'
  ).run(
    tokens,
    body,
    input.kind ?? 'fact',
    input.tags ?? '',
    input.source ?? '',
    Date.now()
  );
  return Number(info.lastInsertRowid);
}

/** 检索语义记忆(bm25 排序,分数归一化) */
export function searchFacts(
  db: DatabaseSync,
  query: string,
  limit = 8
): MemoryFact[] {
  const expr = buildMatchQuery(query);
  if (!expr) return [];
  const rows = db.prepare(
    'SELECT rowid AS id, text, kind, tags, source, created_at, bm25(memory_fts) AS score' +
    ' FROM memory_fts WHERE memory_fts MATCH ? ORDER BY score LIMIT ?'
  ).all(expr, limit) as unknown as RawRow[];
  return normalize(rows);
}

/** 列出全部语义记忆(按时间倒序) */
export function listFacts(db: DatabaseSync, limit = 200): MemoryFact[] {
  const rows = db.prepare(
    'SELECT rowid AS id, text, kind, tags, source, created_at, bm25(memory_fts) AS score' +
    ' FROM memory_fts ORDER BY created_at DESC LIMIT ?'
  ).all(limit) as unknown as RawRow[];
  return normalize(rows);
}

/** 删除一条语义记忆 */
export function deleteFact(db: DatabaseSync, id: number): boolean {
  const info = db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(id);
  return Number(info.changes) > 0;
}
