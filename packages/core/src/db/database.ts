import { DatabaseSync } from 'node:sqlite';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, rmSync
} from 'node:fs';
import schemaSql from './schema.sql?raw';
import { basename, dirname, join } from 'node:path';
import { dbPath } from '../config/paths.js';
import { ftsIndexText } from '../memory/tokenize.js';

export const SCHEMA_VERSION = 3;

export function applySchema(db: DatabaseSync): void {
  // schema.sql 通过 esbuild 的 --loader:.sql=text 内联进产物,
  // 这样打包后不依赖外部文件位置。
  db.exec(schemaSql);
  migrateColumns(db);
  migrateFtsTables(db);
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(
    'schema_version',
    String(SCHEMA_VERSION)
  );
}

/**
 * 幂等的列迁移。
 * CREATE TABLE IF NOT EXISTS 不会给已存在的表补列,用户升级后旧库会缺列
 * 并导致运行时崩溃 —— 这里逐列检查并补齐。
 */
function migrateColumns(db: DatabaseSync): void {
  const additions: Array<{ table: string; column: string; ddl: string }> = [
    { table: 'messages', column: 'reasoning', ddl: "ALTER TABLE messages ADD COLUMN reasoning TEXT NOT NULL DEFAULT ''" },
    { table: 'messages', column: 'tool_name', ddl: "ALTER TABLE messages ADD COLUMN tool_name TEXT NOT NULL DEFAULT ''" },
    { table: 'messages', column: 'tool_input', ddl: 'ALTER TABLE messages ADD COLUMN tool_input TEXT' },
    { table: 'messages', column: 'tool_call_id', ddl: "ALTER TABLE messages ADD COLUMN tool_call_id TEXT NOT NULL DEFAULT ''" },
    { table: 'messages', column: 'tool_ok', ddl: 'ALTER TABLE messages ADD COLUMN tool_ok INTEGER NOT NULL DEFAULT 1' },
    { table: 'messages', column: 'tool_call_id', ddl: "ALTER TABLE messages ADD COLUMN tool_call_id TEXT NOT NULL DEFAULT ''" },
    // 技能来源标记(M9.1 技能市场)
    { table: 'skills', column: 'source', ddl: "ALTER TABLE skills ADD COLUMN source TEXT NOT NULL DEFAULT ''" },
    { table: 'skills', column: 'source_version', ddl: "ALTER TABLE skills ADD COLUMN source_version TEXT NOT NULL DEFAULT ''" },
    { table: 'skills', column: 'signed', ddl: 'ALTER TABLE skills ADD COLUMN signed INTEGER NOT NULL DEFAULT 0' }
  ];

  for (const a of additions) {
    const cols = db.prepare('PRAGMA table_info(' + a.table + ')').all() as unknown as Array<{ name: string }>;
    if (cols.some((c) => c.name === a.column)) continue;
    try {
      db.exec(a.ddl);
    } catch {
      // 列已存在(并发打开)时忽略
    }
  }
}

/**
 * FTS5 虚表不能 ALTER 补列。memory_fts 早期版本没有 text 列(原文),
 * 这里检测到就整表重建 —— 语义记忆是 M3 才启用的,重建不会丢用户数据。
 */
function migrateFtsTables(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(memory_fts)').all() as unknown as Array<{ name: string }>;
  if (cols.length === 0) return;
  if (cols.some((c) => c.name === 'text')) return;
  try {
    db.exec('DROP TABLE IF EXISTS memory_fts');
    db.exec(
      'CREATE VIRTUAL TABLE memory_fts USING fts5(' +
      'body, text UNINDEXED, kind, tags, source UNINDEXED, created_at UNINDEXED)'
    );
  } catch {
    // 重建失败不阻断启动
  }
}

/**
 * 打开数据库。文件损坏时自动备份并重建(规格 §5 M3:库损坏自动恢复),
 * 损坏文件留在原地旁边,便于事后排查。
 */
/** 备份保留份数(规格 §6.3:最近 3 份) */
const BACKUP_KEEP = 3;

function backupDirFor(dbFile: string): string {
  return join(dirname(dbFile), 'backups');
}

/**
 * 每天备份一次(规格 §6.3)。
 *
 * 用 VACUUM INTO 而不是复制文件:WAL 里还没落盘的数据也在副本里,
 * 复制主文件会丢掉最近几次提交。
 */
function backupDatabase(db: DatabaseSync, dbFile: string): void {
  try {
    const dir = backupDirFor(dbFile);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 10);
    const target = join(dir, basename(dbFile) + '.' + stamp + '.bak');
    if (existsSync(target)) return;   // 今天已经备过
    db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'");
    const files = readdirSync(dir)
      .filter((f) => f.startsWith(basename(dbFile)) && f.endsWith('.bak'))
      .sort();
    while (files.length > BACKUP_KEEP) {
      const old = files.shift();
      if (old) {
        try { rmSync(join(dir, old), { force: true }); } catch { /* 忽略 */ }
      }
    }
  } catch {
    // 备份失败不影响启动
  }
}

/** 从备份目录里找最近一份完好的库恢复 */
function restoreFromBackup(dbFile: string): boolean {
  try {
    const dir = backupDirFor(dbFile);
    if (!existsSync(dir)) return false;
    const files = readdirSync(dir)
      .filter((f) => f.startsWith(basename(dbFile)) && f.endsWith('.bak'))
      .sort()
      .reverse();
    for (const f of files) {
      const src = join(dir, f);
      try {
        const test = new DatabaseSync(src);
        const verdict = test.prepare('PRAGMA integrity_check').get() as
          { integrity_check?: string } | undefined;
        const ok = String(verdict?.integrity_check ?? 'ok') === 'ok';
        test.close();
        if (!ok) continue;
        copyFileSync(src, dbFile);
        return true;
      } catch {
        // 这份备份也不行,试下一份
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 打开数据库(规格 §6.3 备份与恢复)。
 *
 * - 先做 integrity_check:页级损坏读一下 sqlite_master 是查不出来的。
 * - 真损坏时先从备份恢复,没有可用备份才重建,并留一份损坏原件。
 * - 其它异常(磁盘满、只读、被占用)原样抛出:那是环境问题,
 *   当成"库坏了"删库重建,等于把用户数据清空。
 */
export function openDatabase(dbFile: string = dbPath()): DatabaseSync {
  mkdirSync(dirname(dbFile), { recursive: true });
  let db: DatabaseSync | undefined;
  try {
    const opened = new DatabaseSync(dbFile);
    db = opened;
    // 完整性检查:页级损坏只有 integrity_check 才查得出来
    const verdict = opened.prepare('PRAGMA integrity_check').get() as
      { integrity_check?: string } | undefined;
    const status = String(verdict?.integrity_check ?? 'ok');
    if (status !== 'ok') {
      throw new Error('SQLITE_CORRUPT: ' + status);
    }
    applySchema(opened);
    backupDatabase(opened, dbFile);
    return opened;
  } catch (err) {
    try { db?.close(); } catch { /* 忽略 */ }
    const message = err instanceof Error ? err.message : String(err);
    const corrupt = /SQLITE_CORRUPT|not a database|malformed/i.test(message);
    if (!corrupt) {
      // 不是损坏就别删库 —— 原样抛出去,让上层知道是环境问题
      throw err;
    }

    // 先试备份恢复
    if (restoreFromBackup(dbFile)) {
      try {
        const restored = new DatabaseSync(dbFile);
        applySchema(restored);
        return restored;
      } catch {
        // 备份也不行,继续走重建
      }
    }

    // 重建:必须先确认损坏原件留下来了,否则绝不能删原库
    const backup = dbFile + '.corrupt-' + Date.now();
    let kept = false;
    try {
      copyFileSync(dbFile, backup);
      kept = true;
    } catch {
      kept = false;
    }
    if (!kept) {
      throw new Error(
        '数据库损坏且无法备份原文件,已中止以免丢数据(原文件仍在):' + message
      );
    }
    try {
      rmSync(dbFile, { force: true });
      rmSync(dbFile + '-wal', { force: true });
      rmSync(dbFile + '-shm', { force: true });
    } catch { /* 忽略 */ }
    const fresh = new DatabaseSync(dbFile);
    applySchema(fresh);
    return fresh;
  }
}

export function closeDatabase(db: DatabaseSync): void {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // 关闭失败不应阻断进程退出
  }
  db.close();
}

export interface MessageInput {
  sessionId: string;
  /** 已废弃:seq 现在由 appendMessage 原子地算成 MAX(seq)+1,调用方不必再传 */
  seq?: number;
  role: string;
  content: string;
  /** 助手消息附带的思考内容,用于跨轮保留推理连续性 */
  reasoning?: string;
  /** 工具调用:工具名 */
  toolName?: string;
  /** 工具调用:参数 */
  toolInput?: unknown;
  /** 工具调用:provider 侧 id(tool_use.id),工具结果靠它与调用对上 */
  toolCallId?: string;
  /** 工具执行是否成功 */
  toolOk?: boolean;
}

/**
 * 写入一条消息。tokens 列存 bigram 化 token 流,触发器据此维护 FTS 索引
 * (见 memory/tokenize.ts 与 schema.sql 的说明)。
 *
 * seq 在 INSERT 里用子查询原子地算成 `MAX(seq)+1` ——
 * 之前是调用方各自 `count(*)+1`,并发(双击发送 / 网关同时来消息)会撞
 * UNIQUE(session_id, seq) 并把用户消息吞成 500。放进同一条 INSERT 就没有竞态。
 */
export function appendMessage(db: DatabaseSync, input: MessageInput): number {
  const createdAt = Date.now();
  const tokens = ftsIndexText(input.content);
  const info = db.prepare(
    'INSERT INTO messages(session_id, seq, role, content, reasoning, tool_name, tool_input, tool_call_id, tool_ok, tokens, created_at)' +
    ' VALUES (?, (SELECT COALESCE(MAX(seq),0)+1 FROM messages WHERE session_id = ?), ?,?,?,?,?,?,?,?,?)'
  ).run(
    input.sessionId,
    input.sessionId,
    input.role,
    input.content,
    input.reasoning ?? '',
    input.toolName ?? '',
    input.toolInput === undefined ? null : JSON.stringify(input.toolInput),
    input.toolCallId ?? '',
    input.toolOk === false ? 0 : 1,
    tokens,
    createdAt
  );
  const id = Number(info.lastInsertRowid);
  db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(createdAt, input.sessionId);
  return id;
}

/**
 * 检索情景记忆。中文查询经 bigram 化后 OR 召回,再按 bm25 排序。
 * 返回按相关度降序排列的结果。
 */
export function searchMessages(
  db: DatabaseSync,
  matchExpr: string,
  limit = 10
): Array<{ id: number; sessionId: string; content: string; score: number }> {
  if (!matchExpr) return [];
  const rows = db.prepare(
    'SELECT m.id AS id, m.session_id AS session_id, m.content AS content, bm25(messages_fts) AS score' +
    ' FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid' +
    ' WHERE messages_fts MATCH ? ORDER BY score LIMIT ?'
  ).all(matchExpr, limit) as unknown as Array<{
    id: number; session_id: string; content: string; score: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    content: r.content,
    score: r.score,
  }));
}