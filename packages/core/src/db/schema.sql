PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- tokens 列存 bigram 化后的 FTS token 流。
-- FTS5 默认分词器 unicode61 不切分 CJK,原文直接入索引会查不到任何中文子串
-- (实测 MATCH '识别' => 0)。写入时由 Core 生成 bigram,触发器直接取用。
CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  role         TEXT NOT NULL,
  content      TEXT NOT NULL,
  reasoning    TEXT NOT NULL DEFAULT '',
  tool_name    TEXT NOT NULL DEFAULT '',
  tool_input   TEXT,
  tool_call_id TEXT NOT NULL DEFAULT '',
  tool_ok      INTEGER NOT NULL DEFAULT 1,
  tokens       TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  UNIQUE(session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);

-- 情景记忆的全文索引。content='messages' 是外部内容表:
-- 索引内容由 messages 表驱动,不能对它执行普通 UPDATE(会报 no such column)。
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  tokens,
  session_id UNINDEXED,
  content='messages',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, tokens, session_id)
  VALUES (new.id, new.tokens, new.session_id);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, tokens, session_id)
  VALUES ('delete', old.id, old.tokens, old.session_id);
END;

-- 语义记忆(§3.4 第 2 层),FTS5 + bm25。body 存 bigram 化 token 流。
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  body,
  text UNINDEXED,
  kind,
  tags,
  source UNINDEXED,
  created_at UNINDEXED
);

-- 技能表(§3.5)。文件是唯一真源,这张表只存索引与元数据。
CREATE TABLE IF NOT EXISTS skills (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  tools       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  auto        INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  -- 来源:market = 从技能市场导入(M9.1);空 = 本地手写或自动生成
  source        TEXT NOT NULL DEFAULT '',
  source_version TEXT NOT NULL DEFAULT '',
  signed        INTEGER NOT NULL DEFAULT 0,
  hit_count   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- 技能索引(§3.5),供查重使用
CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
  name,
  description,
  tags,
  body,
  path UNINDEXED,
  updated_at UNINDEXED
);

-- 定时任务(§3.6 / §5.2)
CREATE TABLE IF NOT EXISTS cron_tasks (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  expression   TEXT NOT NULL,
  prompt       TEXT NOT NULL,
  provider     TEXT NOT NULL DEFAULT 'minimax',
  model        TEXT NOT NULL DEFAULT '',
  channel      TEXT NOT NULL DEFAULT 'tray',
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_run_at  INTEGER,
  last_status  TEXT NOT NULL DEFAULT '',
  last_summary TEXT NOT NULL DEFAULT '',
  run_count    INTEGER NOT NULL DEFAULT 0
);

-- 网关会话映射(§3.7):平台 chat → 桌面会话,同一 chat 始终接同一个会话
CREATE TABLE IF NOT EXISTS gateway_sessions (
  chat_key   TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  platform   TEXT NOT NULL,
  chat_id    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 事件日志(§6 传输层按序号补齐)
CREATE TABLE IF NOT EXISTS event_log (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  payload    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);