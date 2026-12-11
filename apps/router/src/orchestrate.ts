import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Role, RoleAssignment } from '@hermes/router-core';
import { BREAKER_SCOPE_DECISION, LEDGER_KIND_DECISION } from './constants.js';
import { allProvidersCooling, configuredProviders, decisionModel, upstreamKey } from './models.js';
import { decideModel, decisionCost, ruleFallbackDecision, type DecisionOutcome } from './decision.js';
import { checkQuota, isBillable, type BillingMode } from './billing.js';
import { recordDecision, taskIdOf, uidOf } from './chat.js';
import type { AccountRow } from './ledger.js';
import { sendError } from './errors.js';

/**
 * 「一次决策输出整个编排」的端点。
 *
 * 客户端在派子代理之前先问一句:这个任务该谁总指挥、要分成哪几段活。
 * 端点只给结论(总指挥 + 分工),**不替客户端执行** —— 执行那一跳还是
 * 客户端自己走 /v1/chat/completions。
 *
 * 决策那一跳是真实的上游调用:它有自己的 token 和钱,所以照常记账
 * (kind='decision')—— 复用 chat.ts 的 recordDecision,不抄第二份记账逻辑。
 */
export interface OrchestrateBody {
  /** 完整消息(与 /v1/chat/completions 同一套形状) */
  messages?: unknown;
  /** 只要一句话时用它:会被包成 [{ role: 'user', content: task }] */
  task?: string;
}

/** 一份编排的结论。 */
export interface OrchestrationResult {
  /**
   * 这次**有没有选出总指挥**。
   *
   * 不是「是不是 AI 判的」—— 那件事由 source 与 fallbackReason 负责说。
   * 降级**不许**藏进 known:规则兜底选出来的总指挥是真实可用的模型,
   * 报 known=false 会让客户端把整份编排丢掉 —— 用户已经付过钱的那一跳
   * 决策 token 就白付了。
   *
   * false = 连一个可用的总指挥都没选出来(这一份编排没法用)。
   */
  known: boolean;
  /** 判出来的难度:easy / normal / hard */
  difficulty: string;
  /** 总指挥的模型 id(实际会去执行的那个) */
  commander: string;
  /** 批量分工(已校验、已截断) */
  workers: RoleAssignment[];
  /** AI 给的理由;规则兜底(没问过 AI)时是空串 */
  reason: string;
  /** AI 的把握(总指挥那一跳的) */
  confidence: number;
  /** 结论从哪来:ai / rule_fallback */
  source: string;
  /** 整轮降级的原因;没降级就是空串 */
  fallbackReason: string;
  /** 分工被丢弃的原因;没丢就是空串 */
  workersReason: string;
  /** 决策那一跳耗时(毫秒) */
  latencyMs: number;
  /** 决策模型 id(那一跳没发出去时是空串) */
  decisionModel: string;
  /**
   * 编排模式:single / parallel / serial(单模型 / 并行 / 串行)。
   *
   * **客户端要靠它才知道这次该怎么派活**:串行时每一步的输入来自上一步,
   * 那个依赖关系在 workers[i].dependsOn 里。
   *
   * 没有分工时是 single —— 有分工才谈得上并行/串行。
   */
  mode: string;
  /**
   * 参数被丢弃的原因;没丢就是空串。
   *
   * 决策填的参数里越界的那几项**被丢掉了**(不会发给上游)——
   * 丢了必须如实告知,与 workersReason 同一个口径。
   */
  paramsReason: string;
  /**
   * 决策那一跳自己的费用(美元)。
   *
   * 决策那一跳是**真实的上游调用**:它有自己的 token 和钱,
   * 账本里有一行 kind='decision'(local 模式下计入用户额度)。
   *
   * 这个端点返回的是普通 JSON —— **不带成本的话,客户端永远看不到
   * 这一笔钱**:界面能给出的数就比账本少一笔,平台侧按成本价对账时对不上。
   */
  decisionCostUsd: number;
  /**
   * 决策那一跳的价**核对过官网没有**。
   *
   * false → 客户端显示「未定价」,**不许显示 0 元**:
   * 没核对过价钱的模型显示成 0 元,等于告诉用户「这次是免费的」。
   */
  decisionPriced: boolean;
  /**
   * 决策那一跳的金额**算不出来**。
   *
   * true = 那一跳**真的发出去了**,但没拿到用量(超时/连不上/上游报错):
   * 那个 0 元的意思是「**不知道**」,**不是「免费」**——
   * 那一跳可能已经花了钱,报 0 元是撒谎。
   * 客户端要显示「金额未知」,**不许显示 $0.0000**。
   */
  decisionCostUnknown: boolean;
  /**
   * 决策那一跳的用量是**估的**(上游没报 usage,按字符数估的)。
   *
   * true → 客户端要在金额后面标一句「(用量为估算)」:
   * 拿猜出来的数当实测的数显示,就是拿猜测冒充结论。
   */
  decisionUsageEstimated: boolean;
}

/** 发一个 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  // 响应头已经发出去了就发不了 JSON 错误体 —— 但响应必须结束,
  // 否则客户端会一直挂着等它结束。
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

/**
 * 从请求体里取出这一轮的消息。
 *
 * 两种写法:messages(完整对话)或 task(一句话)。
 * 只有 task 时包成一条用户消息 —— 客户端不用自己拼。
 */
function messagesOf(body: OrchestrateBody): unknown[] | null {
  if (Array.isArray(body.messages)) return body.messages as unknown[];
  if (typeof body.task === 'string' && body.task.trim() !== '') {
    return [{ role: 'user', content: body.task }];
  }
  return null;
}

/**
 * 处理一次编排请求。
 *
 * 行为与 /v1/verify 同一路数:要 Bearer;额度不够返 402;
 * **没得出结论也返 200** —— 结论在 data 里(known / source / fallbackReason),
 * 用状态码表达「没判出来」会让人以为请求本身坏了。
 */
export async function handleOrchestrate(
  db: DatabaseSync,
  account: AccountRow,
  body: OrchestrateBody,
  req: IncomingMessage,
  res: ServerResponse,
  /** 计费模式:决定决策开销算不算进用户的账(见 billing.ts) */
  billingMode: BillingMode
): Promise<void> {
  const role: Role = 'commander';

  // 额度校验:超额直接拒,**一次上游调用都不发**。
  //
  // 放在决策步之前:被拒的请求不该连决策那一跳都发出去
  // (那一跳是真金白银,规格 §14.1)。
  //
  // **只在这一跳真要计入用户账时才查**(isBillable,见 billing.ts):
  // 托管模式下决策开销由服务方承担、不进用户账 —— 拿服务方的成本去卡
  // 用户的额度是错的。口径与 verify-call.ts 的验收额度检查一致。
  if (isBillable(LEDGER_KIND_DECISION, billingMode)) {
    const quota = checkQuota(account);
    if (!quota.ok) {
      // 402 = 额度用完(不是令牌不对,也不是账号停用 —— 那两种是 401/403)。
      // 文案与 /v1/chat/completions 逐字一致:同一个额度口径,两处说法不能不同。
      sendError(
        res,
        402,
        'quota_exceeded',
        quota.reason + ':已用 ' + quota.usedUsd.toFixed(6) +
          ' USD / 额度 ' + quota.quotaUsd.toFixed(6) + ' USD',
        {
          quota_usd: quota.quotaUsd,
          used_usd: quota.usedUsd,
          remaining_usd: quota.remainingUsd
        }
      );
      return;
    }
  }

  const messages = messagesOf(body);
  if (!messages) {
    // 没有任务就没什么可编排的 —— 说清楚,别拿空串去问模型。
    sendError(res, 400, 'bad_request', '请求体里要有 messages 或 task');
    return;
  }

  // 决策那一跳:有决策模型也有它的密钥才发。
  // 没有 key 就不发(发过去也注定 401,白白多花一次往返)——
  // 如实走规则兜底并记下降级原因,不装作 AI 判过。
  const decisionSpec = decisionModel(account.id);
  const decisionKey = decisionSpec ? upstreamKey(decisionSpec.provider) : '';
  const decision: DecisionOutcome = decisionKey
    ? await decideModel({ role, messages, apiKey: decisionKey, accountId: account.id })
    : ruleFallbackDecision(
        role,
        messages,
        // 「没有决策模型」有四种,修的地方完全不一样:一把密钥都没配(去配密钥)、
        // 所有上游都在冷却(等一等就好)、配了密钥但型号全停用(型号可能已退役,换一家)、
        // 密钥有但没有便宜档(换角色或加模型)。说成「没配密钥」会让用户去改一个根本没坏的设置。
        configuredProviders().length === 0
          ? 'no_upstream_key'
          : allProvidersCooling(BREAKER_SCOPE_DECISION)
            ? 'upstream_cooling'
            : 'no_decision_model',
        // 账号 id:灰度按账号稳定分桶。
        account.id
      );

  // 决策那一跳记账:它是真实的上游调用,有自己的 token 和钱。
  //
  // 复用 chat.ts 的 recordDecision —— 记账口径只有那一份,
  // 抄第二份的话两处的金额口径迟早漂移。
  recordDecision(db, account, decision, {
    taskId: taskIdOf(req),
    // UID:客户端带来的终端用户凭据 —— 编排这一跳也是这个用户的那一跳。
    uid: uidOf(req),
    role,
    billingMode
  });

  // 决策那一跳的费用口径只有一份(decisionCost):账本那一行与这个响应共用它。
  const cost = decisionCost(decision);

  const result: OrchestrationResult = {
    // known = **有没有选出总指挥**(不是「是不是 AI 判的」)。
    //
    // 降级由 source + fallbackReason 如实承担;known 只回答
    // 「这份编排能不能用」。规则兜底选出来的总指挥是真实可用的 ——
    // 报 known=false 会让客户端把整份编排丢掉,用户付过的决策 token 白付。
    known: decision.spec !== null,
    difficulty: decision.record.difficulty,
    // 总指挥用**实际会去执行的那个**模型 id:
    // 规则兜底时 AI 点名的那个已经被否决了,拿它当总指挥就是用猜的数据冒充结论。
    commander: decision.spec?.id ?? '',
    workers: decision.workers,
    reason: decision.record.reason,
    confidence: decision.record.confidence,
    source: decision.record.source,
    // 整轮退化(退到规则兜底)的原因 —— 与分工被丢是两个字段,分开说。
    fallbackReason: decision.record.fallbackReason,
    // 分工那部分被丢弃的原因(总指挥仍然被采纳)。
    workersReason: decision.record.workersReason,
    // 编排模式:单模型 / 并行 / 串行 —— 客户端靠它决定怎么派活。
    mode: decision.mode,
    // 参数那部分被丢弃的原因(其余照旧)。
    paramsReason: decision.record.paramsReason,
    // 决策那一跳自己的费用:口径只有一份(decisionCost,与账本那一行同一个算法)。
    decisionCostUsd: cost.costUsd,
    // 未定价就是未定价 —— 客户端靠它显示「未定价」,不许显示 0 元。
    decisionPriced: cost.priced,
    // 发出去了却没拿到用量 → 那个 0 是「不知道」,不是「免费」→ 界面写「金额未知」。
    decisionCostUnknown: cost.unknown,
    // 用量是估的 → 界面要标「(用量为估算)」,别让估的数看着像实测的。
    decisionUsageEstimated: decision.usageEstimated,
    latencyMs: decision.record.latencyMs,
    // 决策模型用**模型 id**(与 commander 同一套命名空间)。
    decisionModel: decision.decisionModel?.id ?? ''
  };

  // 没得出结论也是 200:结论在 data 里(known / source / fallbackReason)。
  sendJson(res, 200, { ok: true, data: result });
}
