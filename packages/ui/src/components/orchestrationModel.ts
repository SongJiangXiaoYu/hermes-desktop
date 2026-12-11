/**
 * 编排的回执:这一轮是怎么分工的。
 *
 * 四种情况必须分开说清楚:
 *   正常       —— 总指挥 + N 个分工;
 *   没拿到编排 —— 原因要说出来(「这次没拿到编排:<原因>」):
 *                  静默降级成「没有编排」等于把故障咽下去;
 *   分工被丢弃 —— 不是「规划器决定不分工」,是分工写坏了被丢;
 *   规则兜底   —— 总指挥不是 AI 判的。
 */
import type { CoreEvent } from '@hermes/shared';
import {
  decisionCostLabel,
  routerDecisionFallbackLabel,
  routerDecisionParamLabel,
  routerDifficultyLabel
} from './settingsModel.js';

export interface OrchestrationReceipt {
  sessionId: string;
  /**
   * 有没有拿到编排。
   *
   * false 时 reason 是**没拿到的原因**;true 时 reason 是这一轮的整体理由。
   */
  known: boolean;
  /**
   * 这一轮**该不该**有编排(门控有没有命中)。
   *
   * known 与 needed 分开:「要而不得」(要编排但没拿到)与「本来就不要」
   * 是两件事,界面得说清楚 —— 前者要显示原因,后者什么都不显示。
   */
  needed: boolean;
  /** 判出来的难度:easy / normal / hard */
  difficulty: string;
  /** 总指挥的模型 id */
  commander: string;
  /** 批量分工 */
  workers: Array<{ job: string; model: string; reason: string }>;
  /** 整体理由(known=false 时是「没拿到编排」的原因) */
  reason: string;
  /** 结论从哪来:ai / rule_fallback */
  source: string;
  /** 分工被丢弃的原因(没丢就是空串) */
  workersReason: string;
  /** 整轮退到规则兜底的原因(没退就是空串) */
  fallbackReason: string;
  /**
   * 参数被丢弃的原因(没丢就是空串)。
   *
   * 与 workersReason 是**同一类降级**:填了但没用上,必须如实告知。
   * 没有它,界面会说成「决策给的参数生效了」。
   */
  paramsReason: string;
  /**
   * 决策那一跳自己的费用(美元)。
   *
   * 决策那一跳是**真实的上游调用**(账本里有一行 kind='decision'),
   * 它花的钱不在元数据行里(那是**执行**那一跳的账)。
   */
  decisionCostUsd: number;
  /**
   * 决策那一跳的价核对过官网没有。
   *
   * false → 界面显示「未定价」,**不许显示 0 元**。
   */
  decisionPriced: boolean;
  /**
   * 决策那一跳的金额**算不出来**(那一跳真的发出去了,但没拿到用量)。
   *
   * true → 界面显示「金额未知」,**不许显示 0 元**:
   * 那一跳可能已经花了钱,报 0 元就是撒谎。
   */
  decisionCostUnknown: boolean;
  /**
   * 决策那一跳的用量是**估的**(上游没报 usage)。
   *
   * true → 界面在金额后面标一句「(用量为估算)」:
   * 拿猜出来的数当实测的数显示,就是拿猜测冒充结论。
   */
  decisionUsageEstimated: boolean;
  /**
   * 编排模式:single / parallel / serial(单模型 / 同时做 / 按顺序做)。
   *
   * 空串 = 没拿到(老版本的服务端不带这个字段):界面那时**不显示模式**,
   * 也不拿分工数去猜(猜错了就是在编一个结论)。
   */
  mode?: string;
}

/**
 * orchestration 事件 → 编排回执。
 *
 * 不是这个事件的一律返回 null —— 没有编排就没有回执。
 */
export function orchestrationFromEvent(ev: CoreEvent): OrchestrationReceipt | null {
  if (ev.kind !== 'orchestration') return null;
  // 「这一轮本来就不需要编排」→ **没有回执**。
  //
  // 返回 null 是有意的:界面据此把上一轮的编排**清掉** ——
  // 状态栏永远不许显示过期一轮的编排(那一轮有、这一轮没有,不能继续挂着旧的)。
  if (ev.known === false && ev.needed === false) return null;
  return {
    sessionId: ev.sessionId,
    // 缺这个标志的老事件按「拿到了」处理:那一条带着 commander 与分工,
    // 拿它当「没拿到」反而会说错话。
    known: ev.known !== false,
    // 缺这个标志的老事件按「要」处理:它带着原因,那是「要而不得」。
    needed: ev.needed !== false,
    difficulty: ev.difficulty ?? '',
    commander: ev.commander ?? '',
    workers: Array.isArray(ev.workers) ? ev.workers : [],
    reason: ev.reason ?? '',
    source: ev.source ?? '',
    workersReason: ev.workersReason ?? '',
    fallbackReason: ev.fallbackReason ?? '',
    // 老事件(重放缓冲里的)没有这几个字段 —— 缺就是缺,不猜。
    paramsReason: ev.paramsReason ?? '',
    decisionCostUsd: typeof ev.decisionCostUsd === 'number' ? ev.decisionCostUsd : 0,
    decisionPriced: ev.decisionPriced === true,
    // 老事件(重放缓冲里的)没有这两个字段 —— 缺就是缺,不猜。
    decisionCostUnknown: ev.decisionCostUnknown === true,
    decisionUsageEstimated: ev.decisionUsageEstimated === true,
    mode: ev.mode ?? ''
  };
}

/**
 * 编排的中文显示。
 *
 * 四种说法各有各的用处,不能混:
 *   「这次没拿到编排:<原因>」—— 原因必须带出来;
 *   「总指挥 + N 个分工」     —— 正常;
 *   「总指挥 + N 个分工(分工被丢弃:…)」—— 分工被丢,不是「没分工」;
 *   「总指挥(规则兜底,不是 AI 判的)」—— 结论不是 AI 判的。
 */
export function routerOrchestrationLabel(o: OrchestrationReceipt): string {
  if (!o.known) {
    return o.reason ? '这次没拿到编排:' + reasonText(o.reason) : '这次没拿到编排';
  }
  const notes: string[] = [];
  // 编排模式:那几段活是**同时**做还是**按顺序**做 —— 不说,用户不知道。
  const mode = orchestrationModeLabel(o.mode);
  if (mode) notes.push(mode);
  // 难度:**调度服务这一轮判出来的**难度(主请求钉住模型之后,
  // 那一跳元数据行里的难度是空串 —— 这里才是这一轮判过的那个值)。
  // 不显示它,状态栏就会对着一轮明明判过难度的任务写「未识别」。
  if (o.difficulty) {
    notes.push(routerDifficultyLabel(o.difficulty));
  }
  // 规则兜底:总指挥不是 AI 判的 —— 不说,用户会以为 AI 规划过
  if (o.source === 'rule_fallback') {
    notes.push('规则兜底,不是 AI 判的');
  }
  // 分工被丢弃:不是「规划器决定不分工」,是分工写坏了被丢
  if (o.workersReason) {
    notes.push('分工被丢弃:' + routerDecisionFallbackLabel(o.workersReason));
  }
  // 参数被丢弃:不是「决策没填参数」,是填了但越界被丢 —— 与分工同一口径
  if (o.paramsReason) {
    notes.push('参数被丢弃:' + routerDecisionParamLabel(o.paramsReason));
  }
  const head = o.workers.length > 0 ? '总指挥 + ' + o.workers.length + ' 个分工' : '总指挥';
  return notes.length > 0 ? head + '(' + notes.join(' · ') + ')' : head;
}

/**
 * 编排的完整说明(状态栏的 tooltip)。
 *
 * 降级原因也要在里面:为什么是规则兜底、为什么分工被丢 ——
 * 光看状态栏那一行短标签,用户不知道该怎么办。
 */
export function routerOrchestrationDetail(o: OrchestrationReceipt): string {
  if (!o.known) {
    return o.reason ? '这次没拿到编排:' + reasonText(o.reason) : '这次没拿到编排';
  }
  const lines: string[] = ['总指挥:' + o.commander];
  const mode = orchestrationModeDetail(o.mode);
  if (mode) lines.push('模式:' + mode);
  if (o.difficulty) lines.push('难度:' + routerDifficultyLabel(o.difficulty));
  if (o.reason) lines.push('理由:' + o.reason);
  if (o.source === 'rule_fallback') {
    lines.push('规则兜底(不是 AI 判的)' +
      (o.fallbackReason ? ':' + routerDecisionFallbackLabel(o.fallbackReason) : ''));
  }
  for (const w of o.workers) {
    lines.push(w.job + ' → ' + w.model + (w.reason ? '(' + w.reason + ')' : ''));
  }
  if (o.workersReason) {
    lines.push('分工被丢弃:' + routerDecisionFallbackLabel(o.workersReason));
  }
  if (o.paramsReason) {
    lines.push('参数被丢弃:' + routerDecisionParamLabel(o.paramsReason));
  }
  // 决策那一跳自己的费用:那一跳是真实的上游调用,花的钱要看得见。
  //
  // 没拿到编排时**不知道**这一跳花了多少(可能压根没发出去,也可能发了但响应没回来):
  // 那就不写这一行 —— 写「未定价」也是猜(那说的是「价没核对过」,不是「不知道」)。
  //
  // ⚠ 金额那一支有三态(见 decisionCostLabel):
  //   「金额未知」—— 那一跳真的发出去了却没拿到用量,**不许显示 0 元**
  //     (那一跳可能已经花了钱);
  //   「未定价」—— 价没核对过官网;
  //   金额(+「(用量为估算)」)—— 算得出来,且要说清那个数是估的还是实测的。
  if (o.known) {
    lines.push('决策费用:' + decisionCostLabel(
      o.decisionCostUsd,
      o.decisionPriced,
      o.decisionUsageEstimated,
      o.decisionCostUnknown
    ));
  }
  return lines.join('\n');
}

/**
 * 编排模式的中文说法(状态栏那一行短标签里用)。
 *
 * 三种:
 *   single   —— 单模型(只有总指挥,没有可派的活);
 *   parallel —— 同时做(这几段活可以一起派);
 *   serial   —— 按顺序做(后一步的输入是前一步的结论)。
 *
 * 不认识的模式(空串 / 清单外的值)→ 空串:**不显示**。
 * 界面不能把读不懂的值猜成「同时做」—— 顺序不一样,结论完全不一样。
 */
export function orchestrationModeLabel(mode: string | undefined): string {
  if (mode === 'single') return '单模型';
  if (mode === 'parallel') return '同时做';
  if (mode === 'serial') return '按顺序做';
  return '';
}

/**
 * 编排模式的完整说明(状态栏的 tooltip 里用)。
 *
 * 说清「按顺序」意味着什么:后一步的输入是前一步的结论 ——
 * 用户照着派活才不会一次全派出去。
 */
export function orchestrationModeDetail(mode: string | undefined): string {
  if (mode === 'single') return '单模型(只有总指挥,没有可派的活)';
  if (mode === 'parallel') return '同时做(这几段活可以一起派)';
  if (mode === 'serial') return '按顺序做(后一步的输入是前一步的结论)';
  return '';
}

/**
 * 原因的中文说法。
 *
 * 原因有两类:机器词(fallbackReason 那套取值:no_decision_model 等)
 * 与人话(「没有配置调度服务,这一轮没有编排」)。
 * 机器词走 routerDecisionFallbackLabel 换成中文(那份是唯一真源),
 * 人话原样带出来 —— 那个函数对不认识的词原样返回,正好接得住。
 */
function reasonText(reason: string): string {
  return routerDecisionFallbackLabel(reason);
}
