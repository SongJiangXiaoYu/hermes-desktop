/**
 * 答案验收的回执:这一轮的回答有没有满足用户明确提出的要求。
 *
 * 三种状态必须分开显示:
 *   通过        —— 全部满足;
 *   N 条待确认  —— 验收模型认为有几处没满足(**不等于回答错了** ——
 *                 验收模型自己可能看走眼,所以说「待确认」);
 *   没验成      —— 没配调度服务 / 上游挂了 / 输出解析不了。
 *                 **绝不能显示成「通过」** —— 没验过的东西不能说验过了。
 */
import type { CoreEvent } from '@hermes/shared';
import { routerCostLabel } from './settingsModel.js';

export interface VerificationReceipt {
  known: boolean;
  /**
   * 这一轮**该不该**验。
   *
   * 与 known 分开(照抄编排事件的形状):
   *   needed=false → 这一轮本来就不需要验(任务简单 / 验收被关掉);
   *   needed=true  且 known=false → 要验但**没验成**(没配服务、上游挂了)。
   * 混成一类的话,「这轮任务简单」会被当成「验收链路坏了」。
   */
  needed: boolean;
  passed: boolean;
  issues: string[];
  summary: string;
  reason: string;
  model: string;
  /** **最后一次**验收调用的费用 */
  costUsd: number;
  /** 本轮**所有**验收调用之和(重做时是两次之和) */
  totalCostUsd: number;
  /**
   * 本轮**每一次**验收调用的价都核对过官网没有。
   *
   * false → 总额显示「未定价」。**不许显示 0 元**:没核对过价钱的模型
   * 显示成 $0.0000 等于告诉用户「这次是免费的」。
   */
  priced: boolean;
  /**
   * 重做到哪一步了 —— **三态,不是布尔**。
   *
   *   none   没重做(第一次就过了,或没验成没触发);
   *   done   重做过了,这次答案是重做出来的;
   *   failed 试过重做但失败,**保留上一版**。
   *
   * 用布尔表达不出第三态:「试过但失败」会被说成「没重做」,
   * 界面就少报了一次重做。
   */
  redoState: 'none' | 'done' | 'failed';
  /** 触发重做的那几条意见(redoState 为 none 时是空数组) */
  firstIssues: string[];
}

/**
 * verification 事件 → 验收回执。
 *
 * 不是这个事件的一律返回 null —— 没有验收就没有回执,
 * 界面不拿「通过」这种看着像真值的词补位。
 */
export function verificationFromEvent(ev: CoreEvent): VerificationReceipt | null {
  if (ev.kind !== 'verification') return null;
  // 「这一轮本来就不需要验」→ **没有回执**。
  //
  // 照抄编排那边的做法(orchestrationModel.ts):返回 null 是有意的 ——
  // 界面据此把上一轮的验收结论**清掉**,而且不挂一颗没信息量的胶囊
  // (「本轮未验收(任务简单,无需验收)」对用户没有任何信息量,只是更吵)。
  if (ev.known === false && ev.needed === false) return null;
  return {
    known: ev.known,
    passed: ev.passed,
    issues: Array.isArray(ev.issues) ? ev.issues : [],
    summary: ev.summary ?? '',
    reason: ev.reason ?? '',
    model: ev.model ?? '',
    costUsd: typeof ev.costUsd === 'number' ? ev.costUsd : 0,
    // 老事件(重放缓冲里的)可能没有这几个字段 —— 缺就是缺,不猜
    totalCostUsd: typeof ev.totalCostUsd === 'number'
      ? ev.totalCostUsd
      : (typeof ev.costUsd === 'number' ? ev.costUsd : 0),
    // 读不到就是「没核对过」—— 宁可说未定价,也不显示 0 元。
    priced: ev.priced === true,
    // 老事件没有 needed:那一版只在「真的验了」时才发事件 ⇒ 默认 needed=true
    needed: ev.needed !== false,
    redoState: ev.redoState === 'done'
      ? 'done'
      : (ev.redoState === 'failed' ? 'failed' : 'none'),
    firstIssues: Array.isArray(ev.firstIssues) ? ev.firstIssues : []
  };
}

/**
 * 验收结论的完整说明(状态栏那粒胶囊的 tooltip)。
 *
 * **上一版没达标的地方也要说出来** —— 重做成功且复验通过时,最终结论是
 * 「通过、没问题」,一个字都没有;只把它显示出来,用户**永远看不到上一版
 * 到底哪儿没达标**。`firstIssues` 就是那几条(触发重做的意见)。
 */
export function routerVerificationDetail(v: VerificationReceipt): string {
  if (!v.known) return v.reason || '未验收';
  const lines: string[] = [];
  // 上一版 A 没达标的地方(只有重做过才有这一段)。
  if (v.firstIssues.length > 0) {
    lines.push('上一版没达标的地方:');
    lines.push(...v.firstIssues);
  }
  // 这一次(重做后的版本,或者没重做时的那一版)的待确认。
  if (v.issues.length > 0) {
    // 两段都在时要说清哪段是哪段 —— 混在一起读不出是上一版还是这一版。
    if (lines.length > 0) lines.push('本次待确认:');
    lines.push(...v.issues);
  } else {
    // 没有待确认项 → 说结论(摘要优先,没有摘要就是「验收通过」)。
    lines.push(v.summary || '验收通过');
  }
  // 费用也要在 tooltip 里:验过是要花钱的,花了多少要看得见。
  lines.push('验收费用:' + routerVerificationCostLabel(v));
  return lines.join('\n');
}

/**
 * 验收费用的中文显示。
 *
 * **没验成就没有费用** —— 没验过的东西没有账可报。
 * **没核对过价就显示「未定价」,绝不显示 0 元** —— 那等于告诉用户
 * 「这次是免费的」。
 */
export function routerVerificationCostLabel(v: VerificationReceipt): string {
  if (!v.known) return '未验收,没有费用';
  if (!v.priced) return '未定价';
  return routerCostLabel(v.totalCostUsd, true);
}

/**
 * 流式气泡的切分结果。
 */
export interface StreamTextSplit {
  /** 新气泡里该显示的文本 */
  text: string;
  /**
   * 要不要**另起一个气泡**(重做后的回答单独成一段)。
   *
   * true  → 上一版被剥掉了,上一版的推理与工具痕迹也一起清掉;
   * false → **一个字都不动**(A+B 挤在一个气泡里,但内容完整)。
   */
  newBubble: boolean;
}

/**
 * 把当前流式气泡切成「上一版」与「重做后的新内容」。
 *
 * 为什么抽成**纯函数**:切分逻辑原来埋在 `App.tsx` 的事件回调里(八百行开外),
 * 而它依赖的最终一致性来自另一个远处的 effect —— 两者之间没有任何测试绑定。
 * 将来任一侧重构都会**静默**退化(界面粘成一段,不报错)。
 *
 * 口径:
 *   - 当前文本以「上一版」开头 → 剥掉上一版,**保留**重做后新吐的字;
 *   - 当前文本就是上一版 → 整段剥掉(重做另起一个气泡);
 *   - **对不上** → **不切**:A+B 挤在一个气泡里,但**不丢内容**
 *     (切错了就是丢字;挤在一起只是不好看)。
 */
export function splitStreamText(current: string, before: string): StreamTextSplit {
  // 压根没有文本 → 什么都不动。
  if (!current) return { text: current, newBubble: false };
  // 对不上 → **不切**:一个字节都不改。
  if (!current.startsWith(before)) return { text: current, newBubble: false };
  // 剥掉上一版(当前文本就是上一版时,slice 出来就是空串)。
  return { text: current.slice(before.length), newBubble: true };
}

/**
 * 验收结论的中文显示。
 *
 * 「没验成」要说出原因 —— 只写「未验收」的话,用户不知道是自己没配还是服务坏了。
 */
export function routerVerificationLabel(v: VerificationReceipt): string {
  // 「没验成」永远不因为重做过就显示成通过 —— 没验过的东西不能说验过了
  if (!v.known) {
    // 「本来就不需要验」与「要验但没验成」分开说:
    // 前者不是故障,后者是故障,混成一句就会把前者误报成故障。
    if (!v.needed) return v.reason ? '本轮未验收(' + v.reason + ')' : '本轮未验收';
    return v.reason ? '未验收:' + v.reason : '未验收';
  }
  if (v.passed) return v.redoState === 'done' ? '验收通过(已自动重做一次)' : '验收通过';
  const n = v.issues.length;
  // 三态都要说出来:试过但失败(保留上一版)也是一种「重做过」
  const redo = v.redoState === 'done'
    ? '(已自动重做一次)'
    : (v.redoState === 'failed' ? '(自动重做失败,已保留上一版)' : '');
  if (n === 0) return '验收未通过' + redo;
  return '验收:' + n + ' 条待确认' + redo;
}
