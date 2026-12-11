/**
 * 自动记忆沉淀(自进化 Agent 的核心)。
 *
 * 一轮对话成功后,让辅助模型从对话里提炼"值得跨会话长期记住"的事实,
 * 去重后写进语义记忆(memory_fts)。下次对话 buildMemoryInjection 会把它们
 * 注入 system —— 于是 Agent 会随着使用越来越了解用户,而不是每轮失忆。
 *
 * 铁律:
 *  - 锦上添花:辅助模型没配/失败/没 Key,直接跳过,绝不影响主对话。
 *  - 宁缺毋滥:只写明确的偏好/身份/项目背景;模型输出「(无)」或空就不写。
 *  - 去重:与已有记忆高度重合的跳过,避免同一件事写十遍。
 *  - 不造假:写进去的每条都来自本轮真实对话,不臆测、不编造。
 */
import type { DatabaseSync } from 'node:sqlite';
import { auxText, type AuxDeps } from '../agent/auxiliary.js';
import { rememberFact, searchFacts } from './store.js';

const PROMPT = [
  '从下面这轮对话里,提炼出**值得跨会话长期记住**的事实。',
  '只提炼三类:① 用户明确表达的偏好/习惯(如"我喜欢用 TypeScript、讨厌冗长注释");',
  '② 用户的身份/角色/长期背景(如"我是前端工程师,在做电商项目");',
  '③ 明确的项目约定/环境事实(如"项目工作区在 D:\\work,用 pnpm")。',
  '每条用一行中文陈述句,一句话一个事实。',
  '不要写:一次性任务内容、对话寒暄、临时问题、助手的回答内容、没有明确依据的猜测。',
  '如果没有任何值得记的,只输出:(无)',
  '最多 3 条。不要编号,不要解释,不要引号。',
  '',
  '用户说:',
].join('\n');

/** 判断两条记忆是否"基本重复"(去重用) */
function isDuplicate(candidate: string, existing: Array<{ body: string }>): boolean {
  const key = candidate.replace(/[\s，。、；;,.!！]/g, '').toLowerCase();
  if (key.length < 4) return true;
  for (const e of existing) {
    const ek = e.body.replace(/[\s，。、；;,.!！]/g, '').toLowerCase();
    // 完全相同,或一方包含另一方(短句命中长句)
    if (ek === key || ek.includes(key) || key.includes(ek)) return true;
  }
  return false;
}

/**
 * 尝试从本轮对话沉淀记忆。
 *
 * @returns 实际新增的记忆条数(0 表示没配辅助模型 / 没有值得记的 / 全重复)
 */
export async function maybeAutoRemember(args: {
  db: DatabaseSync;
  aux: AuxDeps;
  userText: string;
  assistantText: string;
  enabled?: boolean;
}): Promise<number> {
  if (args.enabled === false) return 0;
  const user = String(args.userText ?? '').trim();
  if (user.length < 4) return 0;

  // 只把用户原话当素材 —— 助手的回答不是"用户事实",混进去容易记错
  const prompt = PROMPT + user.slice(0, 2000);
  const raw = await auxText(args.aux, 'summary', prompt, 300);
  if (!raw) return 0;

  const lines = raw.split('\n')
    .map((l) => l.trim().replace(/^[-*•\d.、]+/, '').trim())
    .filter((l) => l && l !== '(无)' && !l.startsWith('无'))
    .slice(0, 3);
  if (lines.length === 0) return 0;

  let added = 0;
  for (const body of lines) {
    if (body.length < 4 || body.length > 160) continue;
    // 用这条本身去检索,找出可能重复的已有记忆
    const near = searchFacts(args.db, body, 8);
    if (isDuplicate(body, near)) continue;
    rememberFact(args.db, {
      body,
      kind: 'auto',
      tags: 'auto-memory',
      source: 'auto'
    });
    added += 1;
  }
  return added;
}
