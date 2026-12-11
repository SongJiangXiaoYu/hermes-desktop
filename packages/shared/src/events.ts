/** Core → UI 的统一事件流。对应设计规格 v0.2 §3.2。 */

import type { SafetyChecker, SafetyLevel } from './safety.js';

/**
 * 「自动重做开始了」这条 warning 的标记。
 *
 * Core 在重做之前发一条带这个标记的 warning,界面靠它把当前流式气泡收尾 ——
 * 重做后的回答要**另起一个气泡**(库里是两个助手消息,界面对得上)。
 *
 * **单一真源**:这个字符串只在这里定义一次,Core 与界面都从这儿取。
 * 各写一份必然漂移:改了 Core 那份、界面那份还对不上 → 界面与库对不上,
 * 而且这种错**看不出来**(不报错,只是界面上两段内容粘在一起)。
 */
export const REDO_STARTED_MARKER = '正在重做一次';

export type ToolTier = 'safe' | 'ask' | 'dangerous';

export type CoreEvent =
  | { kind: 'core.ready'; version: string }
  | { kind: 'text_delta'; sessionId: string; delta: string }
  | { kind: 'reasoning_delta'; sessionId: string; delta: string }
  | { kind: 'tool_call_start'; sessionId: string; callId: string; name: string }
  | { kind: 'tool_call_delta'; sessionId: string; callId: string; delta: string }
  | { kind: 'tool_call_end'; sessionId: string; callId: string; ok: boolean }
  | { kind: 'usage'; sessionId: string; inputTokens: number; outputTokens: number }
  | { kind: 'memory_hit'; sessionId: string; facts: Array<{ body: string; percent: number }>; noteCount: number; turnCount: number }
  | { kind: 'skill_generated'; sessionId: string; skillId: number; name: string; description: string }
  | { kind: 'cron_fired'; taskId: string; name: string; ok: boolean; summary: string }
  | { kind: 'tray_badge'; count: number }
  | { kind: 'tray_push'; title: string; body: string; taskId?: string }
  | { kind: 'desktop_notify'; title: string; body: string; taskId?: string }
  | { kind: 'gateway_push'; title: string; body: string; taskId?: string }
  | { kind: 'approval_request'; sessionId: string; approvalId: string; toolId: string; tier: ToolTier; summary: string; reason: string; args: unknown }
  | { kind: 'approval_resolved'; sessionId: string; approvalId: string; decision: string }
  | { kind: 'done'; sessionId: string; reason: 'completed' | 'aborted' | 'max_iterations' | 'token_budget' }
  /** 非终止性的提示(比如主 provider 失败但备用已顶上) */
  | { kind: 'warning'; sessionId: string; message: string }
  /**
   * 这一轮以错误收尾。
   *
   * code 是**服务端给的稳定错误码**(唯一真源:@hermes/router-core 的 error-codes)——
   * 界面按它显示该显示的话(不许自己另抄一份码表)。
   *
   * 拿不到就是没有(老版本的服务端不带):界面那时退回通用文案,
   * **不猜**是哪一类错。
   */
  | { kind: 'error'; sessionId: string; message: string; code?: string }
  /** 调度服务的回执:这次实际用了哪个模型、花了多少钱(未定价时 priced 为 false)
   *  后面七个是这次决策的细节:判了什么难度、结论从哪来、AI 点名了谁、理由、把握、耗时。
   *  decisionWorkers 是这一次的批量分工(JSON 数组字符串;没有分工就是 '[]')——
   *  界面靠它把编排显示出来。**它是字符串**:读它不用做类型判断,
   *  但它**不校验**模型是否在候选池里 —— 那是服务端 parseWorkers 的事。
   *  字段名是 camelCase —— 线上契约那一套 snake_case 在 providers/yueya.ts 的 toRouteInfo() 里转换。 */
  | { kind: 'router_usage'; sessionId: string; requestId: string; provider: string; model: string; tier: string; costUsd: number; priced: boolean; usageEstimated: boolean; difficulty: string; decisionSource: string; decisionModel: string; decisionPreferred: string; decisionReason: string; decisionConfidence: number; decisionLatencyMs: number; decisionWorkers: string; decisionWorkersReason: string; decisionParamsReason: string }
  /**
   * 答案验收的结论:这一轮的回答有没有满足用户**明确提出**的要求。
   *
   * known 为 false 表示**没验成**(没配调度服务、上游挂了、输出解析不了)。
   * 这种情况下 passed 不作数 —— 界面不能把「没验」显示成「不合格」。
   * issues 是没满足的每一条,给用户看的是「哪几处待确认」,不是「回答错了」。
   *
   * **known 与 needed 分开**(照抄编排事件已有的形状):
   *   needed=false → 这一轮本来就不需要验(任务简单 / 验收被关掉);
   *   needed=true  且 known=false → 要验但**没验成**(没配服务、上游挂了、解析不了)。
   * 混成一类的话,把 known=false 当成「验收链路坏了」的消费者会把
   * 「这轮任务简单」**误报成故障**。
   *
   * **redoState 是三态,不是布尔**:
   *   'none'   —— 没重做(第一次就过了,或没验成没触发);
   *   'done'   —— 重做过了,这次答案是重做出来的;
   *   'failed' —— 试过重做但失败,**保留上一版**。
   * 用布尔表达不出来第三态:布尔只能分「重做过 / 没重做过」,
   * 「试过但失败」会被说成「没重做」—— 界面就少报了一次重做。
   *
   * firstIssues = **触发重做**的那几条意见(redoState 为 'none' 时是空数组)。
   *
   * **费用的两个口径**(别混用):
   *   costUsd     —— **最后一次**验收调用的费用;
   *   totalCostUsd —— 本轮**所有**验收调用之和(重做时是两次之和)。
   *   priced —— 本轮**每一次**验收调用的价都核对过官网没有。
   *     false 时界面显示「未定价」,**不许显示 0 元**:没核对过价钱的
   *     模型显示成 0 元等于告诉用户「这次是免费的」。
   * 「本轮总花费」还要跨事件汇总:重做多花的那一次**模型**调用在
   * router_usage 事件里,不在 verification 事件里。
   */
  | { kind: 'verification'; sessionId: string; known: boolean; needed: boolean; passed: boolean; issues: string[]; summary: string; reason: string; model: string; costUsd: number; totalCostUsd: number; priced: boolean; redoState: 'none' | 'done' | 'failed'; firstIssues: string[] }
  /**
   * 输出安全审核(Core 层的这个节点)的结论。
   *
   * 它问的是「**这段内容能不能给用户看**」——
   * 与答案验收(问「答得对不对」)是两件事,不能互相冒充。
   *
   * ⚠ **它不是内容合规判定**:查的是「输出为空 / 超长 / 疑似凭据」,
   *   用的是**本地规则**(纯规则,不调模型、不花钱)。
   *   有害、违规、偏见这些一概没查 —— 界面与文档都要说清这一点。
   *   拿一个规则检查冒充合规审核,就是拿假数据冒充结论。
   *
   * ⚠ **它拦不住已经流出去的内容**:文本是**流式**给用户的,
   *   回答还没跑完字符就已经在屏幕上了。本地检查跑在**完整答案成形之后**。
   *   所以 level='block' 的含义是「**这一轮以错误收尾**」(Core 发一条 error 事件),
   *   **不是**「这段内容没让用户看见」。
   *   真要拦在发出之前,得靠增量过滤或**平台侧的模型审核** ——
   *   流程图里「输出安全审核」这个能力放在有内容审核能力的平台侧本来更合适
   *   (那边才有 Key 托管与审核模型)。
   *
   * level 只有三档:ok(通过) / warn(提醒,内容照常给出) / block(这一轮以错误收尾)。
   * reasons 是命中的理由码(SAFETY_REASONS 里那几个)。
   * checkedBy 永远是 'local-rules' —— 这一层没有别的检查来源。
   *
   * 检查被关掉时**压根不发这条事件**(没检查过的东西不能说它通过了)。
   *
   * maxChars 是**本次检查实际生效的长度上限**(字符)。带上它,界面才说得出
   * 「超过多少算超长」—— 界面自己写死一个数字就是在报一个没核对过的数。
   */
  | { kind: 'output_safety'; sessionId: string; level: SafetyLevel; checkedBy: SafetyChecker; reasons: string[]; maxChars: number }
  /**
   * 这次任务的编排:一个总指挥 + 若干批量分工。
   *
   * 界面靠它告诉用户「这一轮是怎么分工的」——
   * 没有编排就没有这个事件,界面不拿假数据补位。
   *
   * known=false = **这一轮没拿到编排**(没配调度服务 / 连不上 / 端点挂了):
   * 这时 reason 是**没拿到的原因**,界面要显示出来 ——
   * 静默降级成「没有编排」等于把故障咽下去(用户和排障的人都看不到线索)。
   * known=true 时 reason 是这一轮的整体理由。
   *
   * needed = 这一轮**该不该**有编排(门控有没有命中)。
   * known 与 needed 分开,界面才知道「没拿到」是「要而不得」还是「本来就不要」:
   *   needed=false、known=false → 这一轮压根不需要编排(界面不显示任何东西,
   *   但**必须**收到这条事件 —— 否则状态栏会留着上一轮的旧编排)。
   *
   * difficulty 是**调度服务在编排响应里自己判的难度** —— 供界面与日志参考。
   * ⚠ 它**不是**验收门控的判据:门控用本地难度
   *   (extractFeatures + classifyDifficulty,与路由器同一份代码)。
   *   主请求钉住模型之后,执行那一跳元数据行里的难度是空串 —— 那才是
   *   「那一跳压根没判过难度」,别把两处混成一处。
   *
   * source / workersReason / fallbackReason / paramsReason 是服务端专门回报的四样:
   * 结论从哪来(ai / rule_fallback)、分工为什么被丢、整轮为什么退到规则兜底、
   * **决策填的参数为什么被丢**。
   * 少了它们,界面分不清「没分工」与「分工被丢」、「AI 判的」与「规则兜底」、
   * 「参数生效了」与「参数填了但没用上」。
   *
   * decisionCostUsd / decisionPriced 是**决策那一跳自己的费用**
   * (那一跳是真实的上游调用,账本里有一行 kind='decision'):
   * 决策那一跳的钱在元数据行里看不到(那是**执行**那一跳的账),
   * 不单独报出来的话,界面上这一轮的钱就是少一笔的。
   * priced=false → 界面显示「未定价」,**不许显示 0 元**。
   *
   * decisionCostUnknown = 那一跳**真的发出去了**但没拿到用量 ⇒ 那个 0 是
   * 「不知道」,不是「免费」→ 界面显示「金额未知」。
   * decisionUsageEstimated = 那一跳的用量是按字符数**估**的 ⇒ 界面标
   * 「(用量为估算)」,别让估出来的数看着像实测的。
   */
  | { kind: 'orchestration'; sessionId: string; known: boolean; needed: boolean; difficulty: string; commander: string; workers: Array<{ job: string; model: string; reason: string }>; reason: string; source: string; workersReason: string; fallbackReason: string; paramsReason: string; decisionCostUsd: number; decisionPriced: boolean; decisionCostUnknown: boolean; decisionUsageEstimated: boolean;
      /**
       * 编排模式:single / parallel / serial(单模型 / 同时做 / 按顺序做)。
       *
       * 界面靠它显示「这一轮是怎么分工的」—— 只说「总指挥 + 3 个分工」的话,
       * 用户不知道那三段活是**同时**做还是**按顺序**做(顺序不一样,结论完全不一样)。
       *
       * 缺着 = 没拿到(老版本的服务端不带):界面那时不显示模式,
       * **不拿分工数猜**(猜错了就是在编一个结论)。
       */
      mode?: string };

export interface EventEnvelope {
  /** 全局递增序号,供 WS 断线后按序号补齐(§6 传输层) */
  seq: number;
  ts: number;
  event: CoreEvent;
}
