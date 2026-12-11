import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateTokens } from '../util/tokens.js';
import { PARAMS } from '../config/params.js';

export type NoteKind = 'MEMORY' | 'USER';

export interface NoteBlock {
  kind: NoteKind;
  content: string;
  /** 是否因超预算被截断 */
  truncated: boolean;
  /** 被丢弃的行数(从文件末尾=最旧开始丢) */
  omittedLines: number;
}

const FILES: Record<NoteKind, string> = {
  MEMORY: 'MEMORY.md',
  USER: 'USER.md'
};

export function notePath(dir: string, kind: NoteKind): string {
  return join(dir, FILES[kind]);
}

/** 写入长期笔记 */
export function writeNote(dir: string, kind: NoteKind, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(notePath(dir, kind), content, 'utf8');
}

/**
 * 读取长期笔记。
 * 超出 longNoteTokenLimit 时按行保留,从文件末尾(最旧)开始丢弃,
 * 并在末尾标注省略行数 —— 不静默截断。
 */
export function readNotes(
  dir: string,
  opts?: { tokenLimit?: number }
): NoteBlock[] {
  const limit = opts?.tokenLimit ?? PARAMS.longNoteTokenLimit;
  const out: NoteBlock[] = [];

  for (const kind of ['MEMORY', 'USER'] as NoteKind[]) {
    const file = notePath(dir, kind);
    let raw = '';
    if (existsSync(file)) {
      try { raw = readFileSync(file, 'utf8'); } catch { raw = ''; }
    }

    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    let used = 0;
    let omitted = 0;

    for (const line of lines) {
      const cost = estimateTokens(line);
      if (kept.length > 0 && used + cost > limit) {
        omitted++;
        continue;
      }
      kept.push(line);
      used += cost;
    }

    let content = kept.join('\n');
    if (omitted > 0) {
      content += '\n[长期笔记已截断: 省略 ' + omitted + ' 行]';
    }
    out.push({ kind, content, truncated: omitted > 0, omittedLines: omitted });
  }

  return out;
}
