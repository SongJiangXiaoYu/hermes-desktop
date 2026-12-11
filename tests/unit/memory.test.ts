import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';
import { rememberFact, searchFacts, listFacts, deleteFact } from '@hermes/core/memory/store';
import { readNotes, writeNote } from '@hermes/core/memory/notes';
import { buildMemoryInjection } from '@hermes/core/memory/injection';

let db: DatabaseSync;
let dbFile: string;
let noteDir: string;

beforeEach(() => {
  dbFile = join(mkdtempSync(join(tmpdir(), 'hermes-mem-')), 'mem.db');
  noteDir = mkdtempSync(join(tmpdir(), 'hermes-notes-'));
  db = openDatabase(dbFile);
});

afterEach(() => {
  closeDatabase(db);
  try { rmSync(dbFile, { recursive: true, force: true }); } catch { /* 忽略 */ }
  try { rmSync(noteDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

describe('语义记忆(FTS5)', () => {
  it('写入的事实能被中文检索命中', () => {
    rememberFact(db, { body: '用户偏好深色主题', kind: 'preference', tags: 'ui' });
    const hits = searchFacts(db, '深色主题');
    expect(hits.length).toBe(1);
    expect(hits[0]!.body).toContain('深色主题');
    expect(hits[0]!.kind).toBe('preference');
  });

  it('分数归一化成百分制,最相关的分数最高', () => {
    rememberFact(db, { body: 'Hermes 桌面端用 Electron 做壳', kind: 'fact' });
    rememberFact(db, { body: '用户喜欢在晚上写代码', kind: 'fact' });
    const hits = searchFacts(db, 'Hermes 桌面端 Electron');
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) {
      expect(h.percent).toBeGreaterThanOrEqual(0);
      expect(h.percent).toBeLessThanOrEqual(100);
    }
    expect(hits[0]!.percent).toBeGreaterThanOrEqual(hits[hits.length - 1]!.percent);
    expect(hits[0]!.score).toBeLessThanOrEqual(0);
  });

  it('空查询返回空,不做全量兜底', () => {
    rememberFact(db, { body: '随便一条' });
    expect(searchFacts(db, '')).toEqual([]);
  });

  it('能列出全部记忆', () => {
    rememberFact(db, { body: '第一条' });
    rememberFact(db, { body: '第二条' });
    expect(listFacts(db).length).toBe(2);
  });

  it('删除后检索不到', () => {
    const id = rememberFact(db, { body: '临时记忆' });
    expect(searchFacts(db, '临时记忆').length).toBe(1);
    deleteFact(db, id);
    expect(searchFacts(db, '临时记忆').length).toBe(0);
  });

  it('记忆条目保留原文(不是 token 流)', () => {
    rememberFact(db, { body: '原文要能显示出来' });
    const hits = searchFacts(db, '原文');
    expect(hits[0]!.body).toBe('原文要能显示出来');
  });
});

describe('长期笔记(MEMORY.md / USER.md)', () => {
  it('写入后能读回', () => {
    writeNote(noteDir, 'MEMORY', '项目代号月牙,发布给别人使用');
    const notes = readNotes(noteDir);
    const mem = notes.find((n) => n.kind === 'MEMORY');
    expect(mem?.content).toContain('月牙');
  });

  it('USER.md 与 MEMORY.md 分开存放', () => {
    writeNote(noteDir, 'MEMORY', 'A');
    writeNote(noteDir, 'USER', 'B');
    const notes = readNotes(noteDir);
    expect(notes.find((n) => n.kind === 'MEMORY')?.content).toContain('A');
    expect(notes.find((n) => n.kind === 'USER')?.content).toContain('B');
  });

  it('超预算时从最旧(文件末尾)开始丢弃并标注省略行数,不静默截断', () => {
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) lines.push('第' + i + '行内容占位');
    writeNote(noteDir, 'MEMORY', lines.join('\n'));
    const notes = readNotes(noteDir, { tokenLimit: 50 });
    const mem = notes.find((n) => n.kind === 'MEMORY')!;
    expect(mem.truncated).toBe(true);
    expect(mem.omittedLines).toBeGreaterThan(0);
    expect(mem.content).toContain('[长期笔记已截断: 省略');
    // 保留的是最新的行(文件开头),丢掉的是最旧的(文件末尾)
    expect(mem.content).toContain('第0行');
    expect(mem.content).not.toContain('第199行');
  });

  it('未超预算时不标注截断', () => {
    writeNote(noteDir, 'MEMORY', '很短');
    const mem = readNotes(noteDir, { tokenLimit: 2000 }).find((n) => n.kind === 'MEMORY')!;
    expect(mem.truncated).toBe(false);
    expect(mem.omittedLines).toBe(0);
  });
});

describe('记忆注入策略(规格 §3.4.1)', () => {
  const facts = [{
    id: 1, body: '用户偏好深色主题', kind: 'preference', tags: 'ui',
    source: '', createdAt: 1, score: -1.2, percent: 88
  }];

  it('长期笔记在语义记忆之前', () => {
    const inj = buildMemoryInjection({
      notes: [{ kind: 'MEMORY', content: '长期内容', truncated: false, omittedLines: 0 }],
      facts,
      turns: [{ role: 'user', content: '最近这轮' }]
    });
    const iNote = inj.systemBlock.indexOf('长期内容');
    const iFact = inj.systemBlock.indexOf('用户偏好深色主题');
    expect(iNote).toBeGreaterThanOrEqual(0);
    expect(iFact).toBeGreaterThanOrEqual(0);
    expect(iNote).toBeLessThan(iFact);
  });

  it('写明冲突优先级:长期笔记 > 语义记忆 > 情景记忆', () => {
    const inj = buildMemoryInjection({ notes: [], facts, turns: [] });
    expect(inj.systemBlock).toContain('长期记忆');
    expect(inj.systemBlock).toContain('语义记忆');
    expect(inj.systemBlock).toContain('情景记忆');
    expect(inj.systemBlock.indexOf('长期记忆')).toBeLessThan(inj.systemBlock.indexOf('语义记忆'));
  });

  it('情景记忆取最近 N 轮', () => {
    const turns: Array<{ role: string; content: string }> = [];
    for (let i = 0; i < 20; i++) turns.push({ role: 'user', content: '第' + i + '轮' });
    const inj = buildMemoryInjection({ notes: [], facts, turns, recentTurns: 3 });
    expect(inj.recentTurns.length).toBe(3);
    expect(inj.recentTurns[2]!.content).toBe('第19轮');
  });

  it('注入块为空时不产生多余噪音', () => {
    const inj = buildMemoryInjection({ notes: [], facts: [], turns: [] });
    expect(inj.systemBlock.trim()).toBe('');
  });
});
