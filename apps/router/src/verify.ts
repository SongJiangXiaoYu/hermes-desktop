/**
 * 答案验收:回答做完之后,自动核对它符不符合用户提的要求。
 *
 * 为什么要有这一层:决策层管的是「用哪个模型」,管不了「答得对不对」。
 * 用户提了三条要求、回答只满足了两条 —— 没有任何一层会发现这件事,
 * 用户只能自己逐条核对。这层就是替用户先看一遍。
 *
 * 三条纪律:
 * 1. **验收失败不等于回答错** —— 验收模型自己可能看走眼。所以结论是
 *    「有 N 条待确认」,不是「回答错了」。
 * 2. **验收没跑成 ≠ 验收不通过** —— 上游挂了、输出解析不了,都是「没验成」。
 *    这两种必须分开:把「没验成」说成「不合格」是假话。
 * 3. **验收自己也要花钱,也要记账** —— 它是一次真实的上游调用,
 *    不记账就成了账外开销。
 */

import { tierAllowedFor, type Tier } from '@hermes/router-core';
import { BREAKER_SCOPE_EXECUTION } from './constants.js';

/**
 * 验收的提示词。
 *
 * 要它只输出 JSON —— 解析不了就当「没验成」,不能猜。
 * 措辞上强调「只判断用户**明确提出**的要求」:
 * 模型容易对没提要求的地方也挑毛病,那不是用户要的验收。
 */
export const VERIFY_PROMPT = [
  '你是回答验收员。用户提了一个要求,助手给了回答。',
  '你要判断:回答有没有满足用户**明确提出**的要求。',
  '只输出一个 JSON 对象,不要任何别的文字。',
  '对象有三个字段:passed(布尔值)、issues(字符串数组)、summary(一句话)。',
  'passed:全部满足才是 true。',
  'issues:每条没满足的地方,一句话说清是什么、缺在哪儿;都满足就给空数组。',
  'summary:一句话结论。',
  '用户没提的要求不要挑毛病 —— 那不是验收。',
  '读不到的要求就说读不到,不要猜。'
].join('\n');

/**
 * 验收结论。
 *
 * `known` 为 false 表示**没验成**(上游挂了、输出解析不了、模型没给结论)。
 * 这种情况下 passed 不作数 —— 不能把「没验成」显示成「不合格」。
 */
export interface VerificationVerdict {
  /** 有没有得出结论 */
  known: boolean;
  /** 结论:全部满足 */
  passed: boolean;
  /** 没满足的地方 */
  issues: string[];
  /** 一句话结论 */
  summary: string;
  /** 没验成的原因(known=false 时有值) */
  reason: string;
}

/**
 * 解析验收模型的输出。
 *
 * 解析不了 / 字段不对 / 结论不是布尔值 → **known: false**。
 * 宁可说「没验成」,也不要猜一个「通过」或「不通过」出来。
 */
export function parseVerdict(raw: string): VerificationVerdict {
  const failed = (reason: string): VerificationVerdict => ({
    known: false,
    passed: false,
    issues: [],
    summary: '',
    reason
  });
  if (!raw.trim()) return failed('验收模型没有给出内容');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return failed('验收模型的输出不是 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failed('验收模型的输出不是 JSON 对象');
  }
  const o = parsed as Record<string, unknown>;
  if (typeof o['passed'] !== 'boolean') {
    return failed('验收模型的结论不是布尔值');
  }
  const issuesRaw = o['issues'];
  const issues: string[] = [];
  if (Array.isArray(issuesRaw)) {
    for (const it of issuesRaw) {
      if (typeof it === 'string' && it.trim() !== '') issues.push(it.trim());
    }
  } else if (issuesRaw !== undefined && issuesRaw !== null) {
    return failed('验收模型的 issues 不是数组');
  }
  const summary = typeof o['summary'] === 'string' ? o['summary'].trim() : '';
  return {
    known: true,
    passed: o['passed'],
    issues,
    summary,
    reason: ''
  };
}

/**
 * 验收请求。
 *
 * `requirement` 是用户这条消息的原文(要拿它当尺子);
 * `answer` 是助手的完整回答。
 */
export interface VerifyRequest {
  requirement: string;
  answer: string;
}

/**
 * 验收要用的档位(按优先顺序)。
 *
 * 取自**验收角色**(judge)允许的档位 —— 角色→档位那张表是唯一真源,
 * 这里不另抄一份。验收角色恒定用 balanced 档:判断力要够,但拿旗舰去验收是浪费。
 */
export const VERIFY_TIERS: readonly Tier[] = tierAllowedFor('judge');

/**
 * 验收这一跳算不算熔断失败。
 *
 * 验收是一次普通的上游调用,它的成败照常计入**执行跳**的熔断计数 ——
 * 验收用的端点挂了,说明这家确实有问题。
 */
export const VERIFY_BREAKER_SCOPE = BREAKER_SCOPE_EXECUTION;
