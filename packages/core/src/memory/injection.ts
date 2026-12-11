import type { NoteBlock } from './notes.js';
import type { MemoryFact } from './store.js';
import { PARAMS } from '../config/params.js';

export interface InjectionTurn {
  role: string;
  content: string;
}

export interface MemoryInjection {
  /** 注入到 system 的文本 */
  systemBlock: string;
  facts: MemoryFact[];
  notes: NoteBlock[];
  recentTurns: InjectionTurn[];
}

/**
 * 组装记忆注入块(规格 §3.4.1)。
 *
 * 顺序:长期笔记最前 → 语义记忆次前 → 情景记忆最后(在对话消息里)。
 * 冲突优先级:长期记忆 > 语义记忆 > 情景记忆。
 */
export function buildMemoryInjection(input: {
  notes?: NoteBlock[];
  facts?: MemoryFact[];
  turns?: InjectionTurn[];
  recentTurns?: number;
  memoryTopK?: number;
}): MemoryInjection {
  const notes = (input.notes ?? []).filter((n) => n.content.trim().length > 0);
  const facts = (input.facts ?? []).slice(0, input.memoryTopK ?? PARAMS.memoryTopK);
  const turns = input.turns ?? [];
  const recentTurns = turns.slice(-(input.recentTurns ?? PARAMS.recentTurns));

  if (notes.length === 0 && facts.length === 0 && recentTurns.length === 0) {
    return { systemBlock: '', facts: [], notes: [], recentTurns: [] };
  }

  const parts: string[] = [];
  parts.push('[冲突优先级] 长期记忆 > 语义记忆 > 情景记忆。同一事实出现矛盾时,以优先级高的为准。');

  if (notes.length > 0) {
    parts.push('## 长期记忆');
    for (const n of notes) {
      parts.push('### ' + n.kind + '.md');
      parts.push(n.content);
    }
  }

  if (facts.length > 0) {
    parts.push('## 语义记忆');
    for (const f of facts) {
      parts.push('- ' + f.body + '(相关度 ' + f.percent + '%)');
    }
  }

  if (recentTurns.length > 0) {
    parts.push('## 情景记忆');
    parts.push('最近 ' + recentTurns.length + ' 轮对话原文见下方消息记录。');
  }

  return {
    systemBlock: parts.join('\n\n'),
    facts,
    notes,
    recentTurns
  };
}
