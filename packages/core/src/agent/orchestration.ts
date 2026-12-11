/**
 * 一次编排:总指挥 + 若干批量分工。
 *
 * 编排是调度服务**一次性**规划出来的:总指挥是这一轮真正执行的那个模型,
 * 分工是「可以派给子代理的活」,每条点名一个模型。
 *
 * 「可选」是这份设计的核心:强制总指挥把活全派出去,会让简单任务也烧掉
 * 一串子代理调用 —— 每一段分工都是一次真实的上游调用。
 */
import type { OrchestrationMode, RoleAssignment } from '@hermes/router-core';

/** 一份编排(客户端这一侧的样子)。 */
export interface OrchestrationPlan {
  /** 总指挥的模型 id(模型表里的 id) */
  commander: string;
  /** 批量分工 */
  workers: RoleAssignment[];
  /** 整体理由 */
  reason: string;
  /**
   * 判出来的难度:easy / normal / hard。
   *
   * **这是调度服务在编排响应里自己判的值** —— 供界面与日志参考。
   *
   * ⚠ **它不是验收门控的判据**:门控用的是**本地**难度
   *   (extractFeatures + classifyDifficulty,与路由器同一份代码,
   *   见 packages/core/src/agent/runner.ts 的 runRound)。
   *   两个值常常一致(同一份判据、同一批消息),但**角色不同**:
   *   本地那份决定「这一轮要不要编排/验收」,这一份是路由器给这一轮的整体判断。
   */
  difficulty: string;
  /** 结论从哪来:ai / rule_fallback */
  source: string;
  /**
   * 分工被丢弃的原因(没有丢弃就是空串)。
   *
   * 服务端**专门**返回这个字段(apps/router/src/orchestrate.ts 的 workersReason):
   * 分工不合规时**只丢分工,总指挥照旧采纳**。
   * 不把它带出来的话,界面会说成「规划器决定不分工」——
   * 实际是「分工写坏了被丢弃」,两件事不一样。
   */
  workersReason: string;
  /**
   * 整轮退到规则兜底的原因(没退就是空串)。
   *
   * 服务端的 fallbackReason:结论不是 AI 判的,得说清楚为什么。
   */
  fallbackReason: string;
  /**
   * 参数被丢弃的原因(没丢就是空串)。
   *
   * 服务端**专门**返回这个字段(apps/router/src/orchestrate.ts 的 paramsReason):
   * 决策填的参数里越界的那几项**被丢掉了**(不会发给上游)。
   *
   * 不把它带出来的话,界面会说成「决策给的参数生效了」——
   * 实际是「填了但没用上」。那与 workersReason 是同一类破口:
   * 降级必须如实告知。
   */
  paramsReason: string;
  /**
   * 决策那一跳自己的费用(美元)。
   *
   * 决策那一跳是**真实的上游调用**(账本里有一行 kind='decision')，
   * 它花的钱不在这份编排里 —— 元数据行报的是**执行**那一跳的账。
   * 不单独报出来的话,界面给出的这一轮的钱就是少一笔的。
   */
  decisionCostUsd: number;
  /**
   * 决策那一跳的价**核对过官网没有**。
   *
   * false → 界面显示「未定价」,**不许显示 0 元**:
   * 没核对过价钱的模型显示成 0 元,等于告诉用户「这次是免费的」。
   */
  decisionPriced: boolean;
  /**
   * 决策那一跳的金额**算不出来**(那一跳真的发出去了,但没拿到用量)。
   *
   * true → 界面显示「金额未知」,**不许显示 0 元**:
   * 那一跳可能已经花了钱,报 0 元就是拿「没花钱」冒充「不知道」。
   */
  decisionCostUnknown: boolean;
  /**
   * 决策那一跳的用量是**估的**(上游没报 usage,按字符数估的)。
   *
   * true → 界面要在金额后面标一句「(用量为估算)」:
   * 拿猜出来的数当实测的数显示,就是拿猜测冒充结论。
   */
  decisionUsageEstimated: boolean;
  /**
   * 编排模式:single / parallel / serial(单模型 / 并行 / 串行)。
   *
   * 服务端给的(apps/router/src/orchestrate.ts 的 mode)。
   *
   * **缺了按分工数推**(见 planMode):老客户端与老记录里没有这个字段,
   * 有分工就按并行(那本来就是 R2 的行为),没有就是单模型。
   */
  mode?: OrchestrationMode;
}

/**
 * 这一份编排的模式 —— **缺了按分工数推**。
 *
 * 有分工就按 parallel(那本来就是 R2 的行为:几段活分出去并行做);
 * 没有分工就是 single(只有总指挥)。
 */
export function planMode(plan: OrchestrationPlan): OrchestrationMode {
  if (plan.mode) return plan.mode;
  return plan.workers.length > 0 ? 'parallel' : 'single';
}

/**
 * 每会话一份编排。
 *
 * **按会话存**,不是一个全局变量:多个会话可以同时跑,各自的分工不能串。
 * 跑完一轮就 clear —— 编排只对那一轮有效(下一轮要重新问)。
 */
export class OrchestrationStore {
  private readonly plans = new Map<string, OrchestrationPlan>();

  /** 记下这个会话这一轮的编排 */
  set(sessionId: string, plan: OrchestrationPlan): void {
    this.plans.set(sessionId, plan);
  }

  /** 取这个会话这一轮的编排;没有就是 null(界面不拿假数据补位) */
  get(sessionId: string): OrchestrationPlan | null {
    return this.plans.get(sessionId) ?? null;
  }

  /** 这一轮跑完了(或者没跑成):把编排清掉 */
  clear(sessionId: string): void {
    this.plans.delete(sessionId);
  }
}

/**
 * 默认共享的编排仓库。
 *
 * 单独建一个实例只是为了让「谁在用哪一份」一眼看得见:
 * 仓库本身**按会话存**,所以多个会话同时跑不会串。
 */
export const orchestrationStore = new OrchestrationStore();

/**
 * 给总指挥看的分工文本块。
 *
 * 两句话是硬要求:
 *   「派的时候把 job 原样填进 spawn_subagent 的 job 参数」——
 *     总指挥得知道 job 是什么才能派活,派活时它要原样回填。
 *   「分工是可选的,总指挥自己做也行」——
 *     强制全派出去会让简单任务也烧掉一串子代理调用。
 */
export function formatPlanBlock(plan: OrchestrationPlan): string {
  return planBlock(plan, '总指挥:用 ' + plan.commander + ' 统筹全局。');
}

/**
 * 退回自动选型时的分工文本块。
 *
 * 原来那句「总指挥:用 <模型 id> 统筹全局」**写死了模型名** ——
 * 退回之后实际执行的不是那个模型,那句话就成了假话(模型会照着一个用不了的
 * 模型名去统筹)。所以退回时整块换成如实的话:
 * 编排指定的模型不可用,本轮总指挥由自动选型决定。
 *
 * 分工表**照旧给**:分工的模型是各自独立的,总指挥不可用不代表它们都不可用。
 */
export function formatFallbackPlanBlock(
  plan: OrchestrationPlan,
  reason: string,
  /** 这一轮实际改用什么(要说实话):自动选型,还是用户配的备用模型 */
  landing: string
): string {
  return planBlock(
    plan,
    '编排指定的模型 ' + plan.commander + ' 暂时用不了(' + reason + '),' + landing + '。'
  );
}

/**
 * 两种文本块共用的一段(总指挥那一行不同,其余一样)。
 *
 * 按模式说清「怎么派」:
 *   · single  —— 只有总指挥,没有活可派(现状);
 *   · parallel —— 这几件可以**同时**做;
 *   · serial  —— 这几步要**按顺序**做:第 2 步的输入是第 1 步的结论。
 *
 * 说清模式不是为了好看:总指挥照着这句话派活,串行时它才不会一次全派出去。
 */
function planBlock(plan: OrchestrationPlan, commanderLine: string): string {
  const mode = planMode(plan);
  const lines: string[] = [
    '## 本次任务的可选分工(由调度服务一次性规划好)',
    '',
    commanderLine
  ];
  if (mode === 'serial' && plan.workers.length > 0) {
    // 串行:按顺序做,一步的结论是下一步的输入。
    const order = plan.workers.map((_, i) => String(i + 1)).join(' → ');
    lines.push('下面这些步要**按顺序**做(' + order + '),后一步的输入是前一步的结论:');
    plan.workers.forEach((w, i) => {
      const reason = w.reason ? '(理由:' + w.reason + ')' : '';
      lines.push((i + 1) + '. ' + w.job + ' —— 用 ' + w.model + reason + dependencyNote(plan.workers, w));
    });
    lines.push('派的时候把 job 原样填进 spawn_subagent 的 job 参数;要按顺序派,别一次全派出去。');
  } else if (mode === 'parallel' && plan.workers.length > 0) {
    lines.push('下面这些活可以**同时**派给子代理,派的时候把 job 原样填进 spawn_subagent 的 job 参数:');
    plan.workers.forEach((w, i) => {
      const reason = w.reason ? '(理由:' + w.reason + ')' : '';
      lines.push((i + 1) + '. ' + w.job + ' —— 用 ' + w.model + reason);
    });
  }
  lines.push('没有把握就不派:分工是可选的,总指挥自己做也行。');
  return lines.join('\n');
}

/**
 * 这一步的依赖说明:「这一步的输入是第 N 步「job」的结论」。
 *
 * 指向上游那一步(job 的原文)时才有 —— 找不到对应的那一步就不说
 * (说一句指不出来的依赖,比不说更坏)。
 */
function dependencyNote(workers: RoleAssignment[], worker: RoleAssignment): string {
  if (!worker.dependsOn) return '';
  const idx = workers.findIndex((w) => w.job === worker.dependsOn);
  if (idx < 0) return '';
  return ';这一步的输入是第 ' + (idx + 1) + ' 步「' + worker.dependsOn + '」的结论';
}

/**
 * 按 job 找分工 —— **派活的严格口径**。
 *
 * 严格在哪两条:
 *   ① job 要**原样命中**(总指挥把 job 原样填进来,不许模糊匹配);
 *   ② 模型不能是空串(空模型派出去就是必然失败的子代理)。
 *
 * ⚠ **边界:这里不能用 readWorkers。** 那个宽松读是给「展示元数据」用的,
 * 它**不校验模型是否还在候选池里** —— 元数据行是上一次决策的结果,
 * 候选池可能已经变了(换了模型、撤了密钥)。照着宽松读派活,可能派出
 * 一个必然失败的子代理。
 *
 * 客户端这一层没有模型表(真源在服务端 apps/router/src/models.ts),
 * 所以能做的严格校验就是上面这两条;「模型是否还在候选池里」由服务端的
 * parseWorkers 负责 —— 客户端不抄第二份模型表。
 */
export function findWorkerForJob(
  plan: OrchestrationPlan | null,
  job: string
): RoleAssignment | null {
  if (!plan) return null;
  const wanted = job.trim();
  if (!wanted) return null;
  for (const w of plan.workers) {
    if (w.job === wanted && w.model.trim() !== '') return w;
  }
  return null;
}
