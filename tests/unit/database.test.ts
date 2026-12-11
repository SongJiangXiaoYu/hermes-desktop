import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { rmSync } from 'node:fs';
import {
  openDatabase, closeDatabase, SCHEMA_VERSION, appendMessage, searchMessages
} from '@hermes/core/db/database';
import { buildMatchQuery } from '@hermes/core/memory/tokenize';
import type { DatabaseSync } from 'node:sqlite';

const DB_FILE = '<LOCAL_PATH>';
let db: DatabaseSync;

beforeEach(() => {
  for (const s of ['', '-wal', '-shm']) {
    try { rmSync(DB_FILE + s); } catch { /* 忽略 */ }
  }
  db = openDatabase(DB_FILE);
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('s1', '测试会话', Date.now(), Date.now());
});

afterEach(() => {
  closeDatabase(db);
  for (const s of ['', '-wal', '-shm']) {
    try { rmSync(DB_FILE + s); } catch { /* 忽略 */ }
  }
});

describe('SQLite 数据层', () => {
  it('journal_mode 为 WAL', () => {
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(row.journal_mode).toBe('wal');
  });

  it('busy_timeout 为 5000', () => {
    const row = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
    expect(row.timeout).toBe(5000);
  });

  it('schema_version 已写入 meta', () => {
    const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string };
    expect(row.value).toBe(String(SCHEMA_VERSION));
  });

  it('三个 FTS5 虚表均已建立', () => {
    const row = db.prepare(
      "SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name IN ('messages_fts','memory_fts','skills_fts')"
    ).get() as { c: number };
    expect(row.c).toBe(3);
  });

  it('sessions 可插入与查询', () => {
    const row = db.prepare('SELECT title FROM sessions WHERE id=?').get('s1') as { title: string };
    expect(row.title).toBe('测试会话');
  });

  it('中文 2 字子串可被 FTS5 命中', () => {
    appendMessage(db, { sessionId: 's1', seq: 1, role: 'user', content: '设备识别一直在乱报' });
    const hits = searchMessages(db, buildMatchQuery('识别'));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.content).toBe('设备识别一直在乱报');
  });

  it('中文 3 字及以上查询命中', () => {
    appendMessage(db, { sessionId: 's1', seq: 1, role: 'user', content: '设备识别一直在乱报' });
    expect(searchMessages(db, buildMatchQuery('设备识别')).length).toBeGreaterThan(0);
    expect(searchMessages(db, buildMatchQuery('乱报')).length).toBeGreaterThan(0);
  });

  it('英文查询同样命中', () => {
    appendMessage(db, { sessionId: 's1', seq: 1, role: 'user', content: 'check the recognizer module' });
    expect(searchMessages(db, buildMatchQuery('recognizer')).length).toBeGreaterThan(0);
  });

  it('无关查询不命中', () => {
    appendMessage(db, { sessionId: 's1', seq: 1, role: 'user', content: '设备识别一直在乱报' });
    expect(searchMessages(db, buildMatchQuery('区块链')).length).toBe(0);
  });

  it('原文明文保留在 messages.content', () => {
    appendMessage(db, { sessionId: 's1', seq: 1, role: 'user', content: '设备识别一直在乱报' });
    const row = db.prepare('SELECT content FROM messages WHERE seq=1').get() as { content: string };
    expect(row.content).toBe('设备识别一直在乱报');
  });

  it('删除会话级联删除消息', () => {
    appendMessage(db, { sessionId: 's1', seq: 1, role: 'user', content: 'hi' });
    db.prepare('DELETE FROM sessions WHERE id=?').run('s1');
    const row = db.prepare('SELECT count(*) AS c FROM messages').get() as { c: number };
    expect(row.c).toBe(0);
  });
});