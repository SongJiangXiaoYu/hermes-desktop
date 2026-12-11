import { PARAMS } from '../config/params.js';
import { tokenizeForFts } from '../memory/tokenize.js';
import type { Skill } from './store.js';

export interface TaskToolCall {
  name: string;
  args?: Record<string, unknown>;
  ok: boolean;
}

export interface TaskTrace {
  /** 本次任务内的工具调用序列 */
  toolCalls: TaskToolCall[];
  /** 用户的原始诉求(用于否定信号检测) */
  userText: string;
  /** 本轮是否出现过 error 事件 */
  hadError: boolean;
}

export interface TriggerOptions {
  minToolCalls?: number;
  minToolTypes?: number;
  skillDedupThreshold?: number;
}

export interface TriggerResult {
  shouldGenerate: boolean;
  /** 每条判定的人话理由 */
  reasons: string[];
  /** 本次任务的工具组合(写进 frontmatter tags) */
  toolCombo: string[];
  /** 与现有技能的最高相似度 */
  maxSimilarity: number;
}

/** 用户否定信号:出现任一即视为任务未达成 */
const NEGATIONS = [
  '错了', '不对', '重来', '不是这样', '不是的', '有误', '不行', '重新做', '撤回'
];

export function hasNegation(text: string): boolean {
  if (!text) return false;
  return NEGATIONS.some((w) => text.includes(w));
}

/** 参数归一化:路径取文件名,长文本截断,便于生成稳定的查重签名 */
function normalizeArgs(args?: Record<string, unknown>): string {
  if (!args) return '';
  const parts: string[] = [];
  for (const key of Object.keys(args).sort()) {
    const raw = args[key];
    if (raw === undefined || raw === null) continue;
    let value = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (value.length > 60) value = value.slice(0, 60);
    if (/[\\/]/.test(value)) value = value.split(/[\\/]/).pop() ?? value;
    parts.push(key + ' ' + value);
  }
  return parts.join(' ');
}

function tokenSet(text: string): Set<string> {
  return new Set(tokenizeForFts(text));
}

function skillTokens(s: Skill): Set<string> {
  return tokenSet([
    s.name, s.description, s.body, s.tools.join(' '), s.tags.join(' ')
  ].join(' '));
}

/** 任务签名 → token 集合 */
function taskTokens(task: TaskTrace): Set<string> {
  const sig = task.toolCalls
    .map((c) => c.name + ' ' + normalizeArgs(c.args))
    .join(' ');
  return tokenSet(sig);
}

/** 覆盖率:任务签名有多少比例被这条技能覆盖 */
export function similarityWith(skill: Skill, taskTokens: Set<string>): number {
  if (taskTokens.size === 0) return 0;
  const st = skillTokens(skill);
  let hit = 0;
  for (const t of taskTokens) {
    if (st.has(t)) hit++;
  }
  return hit / taskTokens.size;
}

/**
 * 技能触发判定式(规格 v0.2 §3.5.1)。
 * 三个条件同时满足才生成:任务成功 + 非平凡 + 此前未被记录。
 */
export function evaluateTrigger(
  task: TaskTrace,
  existing: Skill[],
  opts: TriggerOptions = {}
): TriggerResult {
  const minToolCalls = opts.minToolCalls ?? PARAMS.minToolCalls;
  const minToolTypes = opts.minToolTypes ?? PARAMS.minToolTypes;
  const threshold = opts.skillDedupThreshold ?? PARAMS.skillDedupThreshold;

  const reasons: string[] = [];
  const toolCombo = [...new Set(task.toolCalls.map((c) => c.name))];

  // ① 任务成功
  const negated = hasNegation(task.userText);
  const success = !task.hadError && !negated;
  if (task.hadError) reasons.push('任务出现 error 事件,失败任务不写技能');
  if (negated) reasons.push('用户表达了否定,任务未达成');
  if (success) reasons.push('任务成功且无否定信号');

  // ② 非平凡的多步操作
  const typeCount = toolCombo.length;
  const retried = task.toolCalls.some((c) => !c.ok) && task.toolCalls.some((c) => c.ok);
  const nontrivial =
    (task.toolCalls.length >= minToolCalls && typeCount >= minToolTypes) || retried;
  if (nontrivial) {
    reasons.push(
      '非平凡:工具调用 ' + task.toolCalls.length + ' 次 / ' + typeCount + ' 种类型' +
      (retried ? '(踩坑后成功)' : '')
    );
  } else {
    reasons.push(
      '操作简单(调用 ' + task.toolCalls.length + ' 次 / ' + typeCount + ' 种类型),未达门槛'
    );
  }

  // ③ 此前未被记录
  const enabled = existing.filter((s) => s.enabled);
  const tokens = taskTokens(task);
  let maxSimilarity = 0;
  let covered = false;

  for (const s of enabled) {
    const sim = similarityWith(s, tokens);
    if (sim > maxSimilarity) maxSimilarity = sim;

    // 工具组合覆盖:技能声明的工具与本次任务的工具重叠达门槛
    const skillTools = new Set([
      ...s.tools,
      ...s.tags.filter((t) => t.startsWith('tools:')).map((t) => t.slice('tools:'.length))
    ]);
    const overlap = toolCombo.filter((t) => skillTools.has(t)).length;
    if (overlap >= minToolTypes) {
      covered = true;
      reasons.push('已有技能覆盖同一工具组合:' + s.name);
      break;
    }
  }

  if (!covered) {
    if (maxSimilarity >= threshold) {
      reasons.push(
        '与现有技能相似度 ' + maxSimilarity.toFixed(2) + ' ≥ 阈值 ' + threshold + ',不再生成'
      );
    } else {
      reasons.push(
        '与现有技能相似度 ' + maxSimilarity.toFixed(2) + ' < 阈值 ' + threshold
      );
    }
  }

  return {
    shouldGenerate: success && nontrivial && !covered && maxSimilarity < threshold,
    reasons,
    toolCombo,
    maxSimilarity
  };
}
