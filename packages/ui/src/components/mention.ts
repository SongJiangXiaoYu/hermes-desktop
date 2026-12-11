/**
 * @ 引用解析(纯函数,便于单测)。
 *
 * 插进消息里的文本有两种:
 *  - 文件/文件夹:`@相对路径`
 *  - 技能:`@技能:名字`
 * 系统提示词里写明了这两类引用的含义(见 runner.ts 的 MENTION_HINT)。
 */
export interface MentionHit {
  /** 用户在 @ 后面已经打的字 */
  query: string;
  /** @ 在输入框里的起始位置 */
  start: number;
}

/** 光标前最后一个 @ 片段;没有则 null */
export function detectMention(value: string, caret: number): MentionHit | null {
  const pos = Math.max(0, Math.min(caret, value.length));
  const m = /@([^\s@]*)$/.exec(value.slice(0, pos));
  if (!m) return null;
  const q = m[1] ?? '';
  return { query: q, start: pos - q.length - 1 };
}

/** 把 @query 换成选中的引用文本,返回新值与新的光标位置 */
export function applyMention(
  value: string,
  start: number,
  caret: number,
  text: string
): { next: string; caret: number } {
  const s = Math.max(0, Math.min(start, value.length));
  const c = Math.max(s, Math.min(caret, value.length));
  return {
    next: value.slice(0, s) + text + value.slice(c),
    caret: s + text.length
  };
}