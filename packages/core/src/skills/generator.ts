import type { ProviderAdapter } from '../providers/types.js';
import { parseSkillMarkdown } from './format.js';
import type { TaskTrace } from './trigger.js';

export interface SkillDraft {
  name: string;
  description: string;
  body: string;
  tags: string[];
  tools: string[];
}

const PROMPT = [
  '你刚完成了一次多步任务。请把这次任务里**可复用的做法**总结成一份技能,供以后同类任务直接照做。',
  '',
  '输出要求:',
  '1. 只输出 SKILL.md 全文,以 --- 开头的 frontmatter,字段为 name / description / tags / tools / auto / enabled',
  '2. name:简短的标题;description:一句话说明什么场景下该用它',
  '3. tags:带上工具组合前缀(如 tools:read_file),用于查重',
  '4. auto: true;enabled: true',
  '5. 正文写**可执行步骤**,不要写「本次任务」这类一次性叙述,也不要把具体结果值写死',
  '6. 不要输出任何解释性文字'
].join('\n');

/**
 * 让模型写一份 SKILL.md。
 * 模型输出解析失败时返回 null(不硬凑内容,坏技能比没技能更糟)。
 */
export async function generateSkillDraft(args: {
  adapter: ProviderAdapter;
  model: string;
  task: TaskTrace;
  /** 任务过程摘要,给模型当素材 */
  transcript: string;
  /**
   * 请求级请求头(只这一跳带)。
   *
   * 这一跳走调度服务时会在路由器**落一行账** —— 不带 uid 与 task-id,
   * 那笔钱就查不到用户、也归不到同一个任务下(花用户的钱却查不到用户)。
   */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<SkillDraft | null> {
  const calls = args.task.toolCalls
    .map((c) => '- ' + c.name + (c.ok ? '' : '(失败)') + ' ' + summarizeArgs(c.args))
    .join('\n');

  const prompt = [
    PROMPT,
    '',
    '## 本次任务',
    '- 用户诉求:' + args.task.userText,
    '- 工具调用序列:',
    calls || '(无)',
    '- 过程摘要:',
    args.transcript.slice(0, 4000)
  ].join('\n');

  let text = '';
  try {
    for await (const ev of args.adapter.stream({
      model: args.model,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 2000,
      headers: args.headers,
      signal: args.signal
    })) {
      if (ev.kind === 'text_delta') text += ev.text;
      if (ev.kind === 'error') return null;
    }
  } catch {
    return null;
  }

  if (!text.trim()) return null;

  const parsed = parseSkillMarkdown(text);
  if (!parsed.name) {
    // 模型没给 frontmatter:兜底用工具组合起名,正文照用
    const combo = [...new Set(args.task.toolCalls.map((c) => c.name))].join('+');
    return {
      name: combo || '未命名技能',
      description: args.task.userText.slice(0, 60),
      body: text.trim(),
      tags: args.task.toolCalls.map((c) => 'tools:' + c.name),
      tools: [...new Set(args.task.toolCalls.map((c) => c.name))]
    };
  }

  return {
    name: parsed.name,
    description: parsed.description,
    body: parsed.body,
    tags: parsed.tags,
    tools: parsed.tools.length > 0
      ? parsed.tools
      : [...new Set(args.task.toolCalls.map((c) => c.name))]
  };
}

function summarizeArgs(args?: Record<string, unknown>): string {
  if (!args) return '';
  const parts: string[] = [];
  for (const key of Object.keys(args).slice(0, 4)) {
    const v = args[key];
    let s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
    if (s.length > 40) s = s.slice(0, 40) + '…';
    parts.push(key + '=' + s);
  }
  return parts.join(' ');
}
