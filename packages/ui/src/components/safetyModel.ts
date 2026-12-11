/**
 * 输出检查的界面模型(Core 那个「输出安全审核」节点的回执)。
 *
 * ⚠ **它不是内容合规判定**:查的是「输出为空 / 超长 / 疑似凭据」,
 *   走的是**本地规则**(纯规则,不调模型)。有害、违规、偏见一概没查。
 *   界面上必须照实说「本地规则检查」——
 *   拿一个规则检查冒充合规审核,就是拿假数据冒充结论。
 *
 * ⚠ **它拦不住已经流出去的内容**:回答是流式给出的,
 *   检查跑在完整答案成形之后。tooltip 里要把这句说清楚。
 */
import type { CoreEvent } from '@hermes/shared';
import { SAFETY_REASON_LABELS } from '@hermes/shared';
import type { SafetyChecker, SafetyLevel } from '@hermes/shared';

export interface SafetyReceipt {
  /** 通过 / 提醒 / 这一轮以错误收尾。 */
  level: SafetyLevel;
  /** 谁做的检查 —— 永远是本地规则。 */
  checkedBy: SafetyChecker;
  /** 命中的理由码。 */
  reasons: string[];
  /**
   * 本次检查**实际生效**的长度上限(字符)。
   *
   * 带上它,tooltip 才说得出「超过多少算超长」——
   * 界面自己写死一个数字,就是在报一个没核对过的数。
   */
  maxChars: number;
}

/**
 * 界面认识的档位。
 *
 * ⚠ **只有这三个**。将来加第四档时,这里必须一起改 ——
 *   不然旧界面会把它当成「不认识」→ 不显示那一栏(而不是显示成「通过」)。
 */
const KNOWN_LEVELS: readonly SafetyLevel[] = ['ok', 'warn', 'block'];

/**
 * output_safety 事件 → 回执。
 *
 * 不是这个事件的一律返回 null —— 没有检查就没有回执,
 * 界面不拿「通过」这种看着像真值的词补位
 * (检查被关掉时 Core 压根不发事件,那一栏就该是空的)。
 */
export function safetyFromEvent(ev: CoreEvent): SafetyReceipt | null {
  if (ev.kind !== 'output_safety') return null;
  // 不认识的档位 → **没有回执**。
  //
  // 照抄验收那边的做法(verificationModel.ts):返回 null 是有意的 ——
  // 界面据此把上一轮的结论**清掉**,而且绝不用「通过」这种看着像真值的词补位。
  // 将来若加第四档(比如「需要人工看」),这里要是把不认识的档位兜成 'ok',
  // 界面就会显示「通过」—— 那是在拿不认识的东西冒充结论。
  if (!KNOWN_LEVELS.includes(ev.level)) return null;
  return {
    level: ev.level,
    checkedBy: 'local-rules',
    reasons: Array.isArray(ev.reasons) ? ev.reasons : [],
    // 老事件(重放缓冲里的)没有这个字段 —— 缺就是缺,不猜:
    // 0 表示「这次没告诉我们上限」,tooltip 会照实说「上限未知」。
    maxChars: typeof ev.maxChars === 'number' ? ev.maxChars : 0
  };
}

/**
 * 状态栏那一行。
 *
 * ⚠ 必须写明「本地规则」—— 不能说成「内容安全审核」
 *   (那是合规判定,本轮没有,说了就是不拿假数据冒充结论)。
 */
export function routerSafetyLabel(r: SafetyReceipt): string {
  // ⚠ block 的含义是「**这一轮以错误收尾**」——
  //   **不是**「这段内容没让用户看见」(内容早就流给用户了)。
  //   所以这里**不许**写「已拦截 / 已拦下」:那是在暗示内容被拦住了,就是撒谎。
  if (r.level === 'block') return '输出检查(本地规则):本轮以错误收尾';
  if (r.level === 'warn') return '输出检查(本地规则):' + r.reasons.length + ' 处提醒';
  return '输出检查(本地规则):通过';
}

/**
 * tooltip:查了什么、**没查什么**、以及它拦不拦得住已经流出去的内容。
 *
 * 「没查什么」这一段不能省 —— 状态栏那一行太短,用户看不到它,
 * 只留一行「输出检查:通过」的话,用户会以为内容已经合规过了。
 */
export function routerSafetyDetail(r: SafetyReceipt): string {
  const lines: string[] = [];
  lines.push('本地规则检查(纯规则,不调模型),不是内容合规判定。');
  // 上限跟着这次检查走 —— 界面写死一个数字就是在报一个没核对过的数。
  lines.push('查了:输出为空、超过长度上限(' +
    (r.maxChars > 0 ? r.maxChars + ' 字符' : '上限未知') + ')、疑似出现凭据。');
  lines.push('没查:内容是否合规、有害、违规 —— 那要模型审核与策略口径,是平台侧的事。');
  lines.push('检查跑在完整答案成形之后:回答是流式给出的,拦不住已经显示的内容。');
  if (r.level === 'block') {
    // 这一档要说清「以错误收尾」——
    // 不说清楚的话,用户会以为那段内容被拦住了(其实它早就显示在屏幕上了)。
    lines.push('这一轮以错误收尾(不发 done)。');
  }
  if (r.reasons.length > 0) {
    lines.push('命中:');
    for (const reason of r.reasons) lines.push('- ' + routerSafetyReasonText(reason));
  } else {
    lines.push('本次没有命中任何规则。');
  }
  return lines.join('\n');
}

/** 理由码 → 人话(不认识的理由码原样回显,不猜)。 */
export function routerSafetyReasonText(reason: string): string {
  const labels: Record<string, string> = SAFETY_REASON_LABELS;
  return labels[reason] ?? reason;
}
