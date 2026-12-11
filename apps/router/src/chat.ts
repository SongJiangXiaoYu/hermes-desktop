import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  costOf,
  fillParams,
  normalizeUid,
  parsePinnedModel,
  parseRole,
  pinnedFailureMessage,
  roleForTier,
  validateChatRequest,
  MODEL_FORMAT_MESSAGE,
  PINNED_FAILURE_STATUS,
  ROUTER_HEADERS,
  ROUTER_META_FIELD,
  UID_HEADER,
  type DecisionParams,
  type ErrorCode,
  type PinnedDecisionRecord,
  type Role,
  type RouterMeta,
  type ValidationIssue
} from '@hermes/router-core';
import {
  allProvidersCooling,
  configuredProviders,
  decisionModel,
  hasProviderKey,
  isModelPriced,
  modelById,
  resolveGrayFallback,
  upstreamBaseUrl,
  upstreamKey,
  type RouterModelSpec
} from './models.js';
import {
  BREAKER_SCOPE_DECISION,
  BREAKER_SCOPE_EXECUTION,
  DECISION_MODEL_UNAVAILABLE,
  LEDGER_KIND_DECISION,
  LEDGER_KIND_USAGE
} from './constants.js';
import { breakers } from './breaker.js';
import { decideModel, decisionCost, ruleFallbackDecision, type DecisionOutcome } from './decision.js';
import {
  checkQuota,
  estimateHoldUsd,
  estimateInputTokens,
  isBillable,
  maxOutputTokensOf,
  type BillingMode
} from './billing.js';
import { holdCredits, releaseHold } from './credits.js';
import { acquireProviderSlot } from './limiter.js';
import { toAnthropicCall, translateAnthropicEvent } from './anthropic.js';
import { recordRequest, type AccountRow, type RequestInput } from './ledger.js';
import { sendBadRequest, sendError } from './errors.js';
import { getPolicy } from './policy.js';
import { modelIdFor } from './models.js';
import { rechargeHint } from '@hermes/router-core';
import { RECHARGE_URL_ENV } from './constants.js';

export interface ChatBody {
  model?: string;
  messages?: unknown;
  tools?: unknown;
  max_tokens?: number;
  stream?: boolean;
  [key: string]: unknown;
}

/**
 * 任务 id:客户端带的 x-yueya-task-id 头。
 *
 * R2 起客户端**每一跳都带**:编排跳、执行跳、验收跳是同一个 id ——
 * 同一轮的钱才能按任务查到一起。没带(老客户端)就是空串。
 *
 * 导出给 orchestrate.ts 用 —— 同一个头、同一份口径,两处各写一遍迟早漂移。
 */
export function taskIdOf(req: IncomingMessage): string {
  return String(req.headers['x-yueya-task-id'] ?? '');
}

/**
 * UID:客户端带来的终端用户凭据。
 *
 * 网关解析它,把它记进账本行 —— 平台侧才有按用户对账的凭据。
 *
 * 非法的一律当空串(见 normalizeUid):**不猜、不修补**。
 *
 * 本地模式与托管模式**都记**:托管模式下它是平台侧解析终端用户的凭据,
 * 本地模式下它只做记录。记下来不等于用它做鉴权。
 */
export function uidOf(req: IncomingMessage): string {
  return normalizeUid(req.headers[UID_HEADER]);
}

/**
 * 客户端要的是哪一种:一个角色,还是一个钉死的模型 id。
 *
 * 两种写法不会打架(角色名里没有斜杠),所以解析起来很简单。
 */
type ModelRequest =
  | { kind: 'role'; role: Role }
  | { kind: 'pinned'; modelId: string };

/**
 * 解析客户端给的模型名。
 *
 * 认四种角色名(yueya/auto|batch|escalate|judge)与钉住形式(yueya/model/<id>)——
 * 都不是就返回 null(调用方回 400)。
 */
function parseModelRequest(model: string): ModelRequest | null {
  const role = parseRole(model);
  if (role) return { kind: 'role', role };
  const pinned = parsePinnedModel(model);
  if (pinned) return { kind: 'pinned', modelId: pinned };
  return null;
}

/**
 * 元数据行里决策那九个字段的值。
 *
 * 三个来源(AI 判的 / 规则兜底的 / 客户端钉住的)用**同一套字段名**,
 * 差别只在取值 —— 客户端把这九个字段当必填(少一个整条 route_info 就作废),
 * 所以下游只有这一套写法,不会出现「某一支少写一个字段」这种漏项。
 */
interface DecisionMeta {
  /** 这次判出来的难度;没判就是空串(如实说没判) */
  difficulty: string;
  /** 结论从哪来:ai / rule_fallback / pinned */
  source: string;
  /** 决策那一跳用的模型 id;那一跳压根没发就是空串 */
  decisionModel: string;
  /** AI 点名的首选模型 id;没点名就是空串 */
  preferred: string;
  /** AI 给的理由;没问过 AI 就是空串 */
  reason: string;
  /** 把握(0~1);没问过 AI 就是 0(是「没有把握值」,不是「AI 有 0% 把握」) */
  confidence: number;
  /** 决策那一跳耗时(毫秒) */
  latencyMs: number;
  /** 这一次的批量分工(JSON 数组字符串;没有分工就是 '[]') */
  workers: string;
  /** 分工被丢弃的原因;没丢就是空串 */
  workersReason: string;
  /** 参数被丢弃的原因;没丢就是空串 */
  paramsReason: string;
}

/**
 * 一次请求的选型结论:发哪个模型、以及那九个决策字段怎么填。
 *
 * 两个来源(角色那一路、钉住那一路)整成同一个形状 —— 下游(转发、记账、
 * 元数据行)只有这一套代码。
 */
interface RoutePlan {
  /** 要执行的那一跳用哪个模型 */
  spec: RouterModelSpec;
  /** 账本行上的角色 */
  role: Role;
  /** 元数据行里决策那九个字段 */
  meta: DecisionMeta;
  /** 执行行指向的决策行 id;钉住那一跳没有决策行 → 空串 */
  decisionRequestId: string;
  /** 落进账本 requests.decision 列的那份 JSON */
  decisionRecordJson: string;
  /** 决策那一跳的耗时(毫秒);钉住那一跳是 0(压根没发) */
  latencyMs: number;
}

/**
 * 这次请求走哪一条路。
 *
 * 钉住那一支**先校验**(请求级的错优先于资源级的错),角色那一支要等
 * 额度过了才去问 AI —— 两支的时机不同,所以用一个判别字段把选择记下来,
 * 后面按 kind 分派时类型自己会跟着窄,不用靠断言。
 */
type RouteChoice =
  | { kind: 'role'; role: Role }
  | { kind: 'pinned'; plan: RoutePlan };

/**
 * 「一个可用模型都没有」的时候,跟用户说清楚到底是哪一种。
 *
 * 四种情况要修的地方完全不一样,说成同一句就是**假话**:
 *   no_upstream_key  → 去设置里配密钥;
 *   upstream_cooling → 等,冷却结束自动恢复;
 *   no_decision_model→ 配了密钥但型号全被停用(可能已退役),换一家;
 *   no_candidates    → 换个角色。
 *
 * 单独一个函数,不用嵌套三元 —— 嵌套三元少一个逗号就是一个难查的编译错。
 */
function noModelError(fallbackReason: string, role: Role): string {
  if (fallbackReason === 'no_upstream_key') {
    return '调度服务没有配置上游密钥,调不了任何模型';
  }
  if (fallbackReason === 'upstream_cooling') {
    return '所有上游都在熔断冷却中,稍后会自动恢复';
  }
  if (fallbackReason === 'no_decision_model') {
    return '已配置的上游里没有可用的模型(型号可能已停用或退役),调不了任何模型';
  }
  // 灰度:平台按账号放量,这个账号不在这一档的灰度里。
  // 要改的是灰度比例,不是密钥 —— 说成「没配密钥」会让用户去改一个没坏的设置。
  if (fallbackReason === 'gray_excluded') {
    return '灰度内没有可用模型:平台按账号放量,这个账号不在这一档的灰度里';
  }
  return '该角色暂时没有可用模型(role=' + role + ')';
}

/**
 * 「没有可用模型」那一类错的**错误码**。
 *
 * 全在冷却 → `provider_cooling`(等一等就好,稍后自动恢复);
 * 其余(一把密钥都没配 / 型号全停用 / 灰度没覆盖这个账号)→ `model_not_ready`
 * (要改设置才能好)。
 *
 * 分类的口径与 noModelError 完全一致 —— 两处各判一次,迟早有一处漏判。
 */
function noModelCode(fallbackReason: string): ErrorCode {
  return fallbackReason === 'upstream_cooling' ? 'provider_cooling' : 'model_not_ready';
}

/**
 * 失败记账的输入:token 数、成本、状态由 recordFailure 自己定,调用方只给事实。
 *
 * kind 也由调用方给 —— 哪一跳失败只有调用点知道。这里替它默认成 usage,
 * 就是把决策那一跳的失败记成执行费:账就错了,而且看不出来。
 */
type FailureInput = Omit<
  RequestInput,
  'accountId' | 'inputTokens' | 'outputTokens' | 'costUsd' | 'status' | 'usageEstimated'
> & {
  /**
   * 已经产生的 token 数与费用。
   *
   * 半截调用(上游中途断流)是有 token、有钱的 —— 按已产出的量记(规格 §14.3)。
   * 不给 = 压根没产生(连不上上游、上游直接报错):那才是 0。
   */
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  usageEstimated?: boolean;
};

/**
 * 记一次失败的转发。
 *
 * 上游挂掉也是一次真实的调用 —— 不留痕的话,「上游是不是在劣化」永远看不见。
 *
 * tokens 与成本:调用方给了就用给的 —— 半截调用有 token、有钱,
 * 按已产出的量记(规格 §14.3;智谱官网也这么算:「客户端主动取消或断开连接后,
 * 已产生的输入和输出用量仍会正常计费」)。
 * 没给 = 压根没产生(连不上、上游直接报错):那才是 0,不是「估算的 0」。
 *
 * 记账失败也不该连累这次响应,所以自己兜住,只留一行日志。
 */
function recordFailure(
  db: DatabaseSync,
  account: AccountRow,
  input: FailureInput
): void {
  try {
    recordRequest(db, account, {
      ...input,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      costUsd: input.costUsd ?? 0,
      status: 'error',
      usageEstimated: input.usageEstimated ?? false
    });
  } catch (err) {
    console.error('[yueya-router] 失败记账失败(不影响本次回答): ' +
      (err instanceof Error ? err.message : String(err)));
  }
}

/**
 * 把决策那一跳记上账,返回它在账本里的 id(记不上就空串)。
 *
 * 决策那一跳是**真实的上游调用** —— 它有自己的 token 和钱,所以自己一行、
 * 自己一份金额。金额用**决策模型自己**的单价算,不能记到执行模型的账上:
 * 两跳是两个模型、两次钱,合成一笔就看不出「选型花了多少」。
 *
 * 记账失败不该连累这次回答(账本是账,回答是回答),所以自己兜住,只留一行日志。
 * 记不上时返回空串:执行行的 parent_request_id 就空着 ——
 * 宁可少一个关联,也不要写一个指向不存在行的 id。
 *
 * **导出给 /v1/orchestrate 复用**:那一个端点也要为决策那一跳记账,
 * 而记账口径只有这一份 —— 抄第二份的话,两处的金额口径迟早漂移。
 */
export function recordDecision(
  db: DatabaseSync,
  account: AccountRow,
  decision: DecisionOutcome,
  input: { taskId: string; role: Role; billingMode: BillingMode; uid?: string }
): string {
  const spec = decision.decisionModel;
  try {
    return recordRequest(db, account, {
      taskId: input.taskId,
      // UID:这一行是哪个用户的那一跳 —— 与执行那一跳同一个。
      uid: input.uid ?? '',
      role: input.role,
      // 那一跳没发出去时没有模型条目:如实记成「决策模型不可用」,
      // 不拿执行模型的名字冒充决策模型。
      tier: spec?.tier ?? 'fast',
      provider: spec?.provider ?? 'minimax',
      model: spec?.model ?? DECISION_MODEL_UNAVAILABLE,
      inputTokens: decision.inputTokens,
      outputTokens: decision.outputTokens,
      // 单价口径只有一份:decisionCost(它走 costOf)。没核对过官网价目的模型它返回 0,
      // 那 0 的意思是「未定价」不是「免费」—— 界面靠 priced 标志区分。
      costUsd: decisionCost(decision).costUsd,
      latencyMs: decision.latencyMs,
      status: decision.error ? 'error' : 'ok',
      // 上游没报 usage 时 token 数是估的:标出来,别拿猜的数当实测的数。
      // 但绝不因为这个标志就不记账 —— 这一跳的用量照样要落账。
      usageEstimated: decision.usageEstimated,
      kind: LEDGER_KIND_DECISION,
      // 决策记录原样存一份:半年后回头看账本,才知道当时是谁判的、判成了什么。
      decision: JSON.stringify(decision.record),
      // 托管模式下,决策开销由服务方承担 —— 不进用户的账(明细里仍是真实成本)。
      billToAccount: isBillable(LEDGER_KIND_DECISION, input.billingMode),
      error: decision.error
    });
  } catch (err) {
    console.error('[yueya-router] 决策记账失败(不影响本次回答): ' +
      (err instanceof Error ? err.message : String(err)));
    return '';
  }
}

/**
 * 钉住那一跳在账本里存的那份记录。
 *
 * 形状是 `PinnedDecisionRecord`(有名字、有类型的那种)——
 * **不留匿名字面量**:没有类型名的第二份记录形状,下一个人会照着抄。
 */
function pinnedRecord(spec: RouterModelSpec): PinnedDecisionRecord {
  return {
    difficulty: '',
    source: 'pinned',
    preferredModel: spec.id,
    reason: '客户端指定模型',
    confidence: 0,
    promptVersion: '',
    fallbackReason: '',
    workers: [],
    workersReason: '',
    // 钉住的那一跳没有决策跳:没有决策就没有决策填的参数,也就没有参数被丢。
    paramsReason: ''
  };
}

/**
 * 钉住模型的那一跳:校验 + 造出选型结论。
 *
 * 钉住 = 客户端点名要哪个模型,这一跳就发哪个:
 * **决策那一跳压根不发**(省掉一次真实的上游调用),所以也没有决策费 ——
 * 这正是它省钱的原理,账本上看得出来:没有决策行。
 *
 * 三条校验,每一条都如实报错 —— **绝不悄悄换成别的模型**:
 *   模型表里没有 / 已停用 → 400;
 *   那家没配密钥          → 503;
 *   那家在熔断冷却        → 503(等冷却结束自动恢复)。
 *
 * 返回 null = 这个请求做不成(错误响应已经写好了,调用方直接 return)。
 */
function planPinned(modelId: string, res: ServerResponse): RoutePlan | null {
  const spec = modelById(modelId);
  if (!spec) {
    sendError(
      res,
      PINNED_FAILURE_STATUS.model_not_found,
      'model_not_found',
      // 文案用共享常量拼 —— 客户端的匹配器认的就是这一批(见 router-core/pinned-errors)。
      pinnedFailureMessage('model_not_found', modelId, '')
    );
    return null;
  }
  if (!hasProviderKey(spec.provider)) {
    sendError(
      res,
      PINNED_FAILURE_STATUS.no_key,
      'model_not_ready',
      pinnedFailureMessage('no_key', modelId, spec.provider)
    );
    return null;
  }
  if (breakers.isBlocked(BREAKER_SCOPE_EXECUTION, spec.provider)) {
    sendError(
      res,
      PINNED_FAILURE_STATUS.cooling,
      'provider_cooling',
      pinnedFailureMessage('cooling', modelId, spec.provider)
    );
    return null;
  }
  return {
    spec,
    // 钉住的一跳没有角色可言(客户端直接点的名)—— 按档位推断:
    // 账本要能看出「这笔钱花在什么档上」。
    role: roleForTier(spec.tier),
    meta: {
      // 没判难度 —— 如实说没判,不填 'easy'(那是编一个结论出来)。
      difficulty: '',
      source: 'pinned',
      // 压根没有决策跳:没有决策模型、没有 AI 点名的、没有把握值。
      decisionModel: '',
      // 点名的是谁:就是钉住的那个模型。
      preferred: spec.id,
      reason: '客户端指定模型',
      // 0 的意思是「压根没有把握值」,不是「AI 有 0% 把握」。
      confidence: 0,
      latencyMs: 0,
      // 没有分工。
      workers: '[]',
      workersReason: '',
      // 钉住的那一跳没有决策跳:没有决策就没有决策填的参数,也就没有参数被丢。
      paramsReason: ''
    },
    // 没有决策行 → 执行行不指向任何决策行。
    decisionRequestId: '',
    // 账本里那一份记录:标明「这次是客户端指定的,压根没有决策跳」。
    //
    // 形状是 PinnedDecisionRecord:难度是空串、**没有 latencyMs** ——
    // 那一跳压根没发,写 0 会被读成「判了一次、用了 0 秒」;
    // 界面读不到这一项就整项不显示(与状态栏「未发起决策」同一个口径)。
    decisionRecordJson: JSON.stringify(pinnedRecord(spec)),
    latencyMs: 0
  };
}

/**
 * 参数不对时的那个 400 —— **形状只有这一份**(见 errors.ts)。
 *
 * 正文固定是 {ok:false, code:'bad_request', error:'请求参数有问题', errors:[...]}:
 * 顶层错误码来自 @hermes/router-core 的唯一真源,具体哪几个字段不对在 errors 里
 * (字段名、分类、人话各一份)。
 *
 * ⚠ errors[] 里的 code 是**字段级校验码**(VALIDATION_CODES 那个命名空间),
 *   与顶层的响应级错误码(bad_request)是两回事 —— 别互相重声明。
 */
function sendValidationErrors(res: ServerResponse, errors: ValidationIssue[]): void {
  sendBadRequest(res, errors);
}

/**
 * 处理一次聊天请求。
 *
 * 做法:上游的 SSE 按行转发给客户端,只在旁边监听 usage。
 * 事件载荷是原样转发的;事件分隔符由这里重新发一遍 —— 上游的空行作为一行
 * 回来,写回时只补一个换行,分帧与上游等价(行尾空白与 CRLF 会被归一)。
 * 末尾会插入一条元数据行(实际模型与成本),位置在上游的 [DONE] 之前。
 */
export async function handleChat(
  db: DatabaseSync,
  account: AccountRow,
  body: ChatBody,
  req: IncomingMessage,
  res: ServerResponse,
  /** 计费模式:决定决策开销算不算进用户的账(见 billing.ts) */
  billingMode: BillingMode
): Promise<void> {
  // ── 输入审核 · 参数校验(主链路上的那一道关)──────────────────────────
  //
  // **位置在额度闸门之前**:请求本身不合法是**请求级**错,额度用完是
  // **资源级**错 —— 与 R2 定下的「请求级错优先于资源级错」同一口径。
  // 额度用完时也回「参数不对」的话,同一类错会被劈成两半(只因实现顺序)。
  //
  // 这一层查的是**形状**(模型名的形式、消息形状、取值范围)——
  // 「这个模型 id 在不在模型表里」由钉住分支自己判(那边有权威判定,
  // 也有客户端要匹配的文案契约,见 router-core/pinned-errors):
  // 两边各判一次,客户端的匹配器就会**静默失配**(多退避重试、不报错)。
  const checked = validateChatRequest(body);
  if (!checked.ok) {
    sendValidationErrors(res, checked.errors);
    return;
  }

  // UID:客户端带来的终端用户凭据。这一请求的每一行账都记它。
  const uid = uidOf(req);
  // 客户端要给的是「一个角色」还是「一个钉死的模型」。
  //
  // 两种写法都要认:钉住形式(yueya/model/<id>)是「这一跳就用这个模型」——
  // 编排里每个分工都点名了模型,客户端要真用上它,就得能这么说。
  const requested = parseModelRequest(checked.value.model);
  if (!requested) {
    // 兜底:校验器已经放过「形式合法」的模型名,这里还解析不出来,
    // 说明两处口径不一致了 —— 回同一个形状的 400,别让请求继续走下去。
    sendValidationErrors(res, [
      { field: 'model', code: 'model_invalid', message: MODEL_FORMAT_MESSAGE }
    ]);
    return;
  }

  // ── 走哪条路 ──────────────────────────────────────────────────────────
  //
  // 钉住那一支**先校验**:请求级的错(模型引用本身不合法)优先于资源级的错
  // (额度用完)—— 钉了个不存在的模型 id,拿到的错误码不该由账户的额度状态
  // 来决定(额度未用完时 400、额度用完时 402:同一类错劈成两半,只因实现顺序)。
  //
  // **额度闸门仍然管着钉住那一跳**:校验过了之后照常查额度 ——
  // 钉住的那一跳照样花钱,不能绕过额度。
  //
  // 角色那一支只把角色记下来:真正去问 AI 是额度过了之后的事
  // (额度不够的请求不该让决策那一跳发出去 —— 那一跳是真金白银)。
  let choice: RouteChoice;
  if (requested.kind === 'pinned') {
    const pinned = planPinned(requested.modelId, res);
    // 校验不过:错误响应已经写好了(模型不存在 / 没密钥 / 在冷却)。
    if (!pinned) return;
    choice = { kind: 'pinned', plan: pinned };
  } else {
    choice = { kind: 'role', role: requested.role };
  }

  // 额度校验:超额直接拒,**一次上游调用都不发**。
  //
  // 托管模式下花的是运营方的钱 —— 不拒就是直接漏钱(用户能无限刷)。
  //
  // 放在决策步**之前**:被拒的请求不该连决策那一跳都发出去
  // (那一跳是真金白银,规格 §14.1)。
  //
  // 查的是**计入用户账的花费**:托管模式的决策开销由服务方承担,不算用户的额度
  // (账本里已经这么记了,这里跟它对齐)。
  const quota = checkQuota(account);
  if (!quota.ok) {
    // 402 = 额度用完(不是令牌不对,也不是账号停用 —— 那两种是 401/403)。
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

  // 优先服务:调用方设了 service_tier=priority 就用优先服务档
  // (官网口径:优先服务按标准价的 1.5 倍计费)。
  //
  // **倍率不由调用方决定** —— 倍率是模型表里的那一份(见 ModelSpec.priorityMultiplier)。
  // 调用方只能选「要不要优先」,不能自报「几倍」:能自报倍率就等于能自报少付钱。
  // 这里只认这一个标准字段,别的写法一律当标准服务。
  const priorityTier = String((body as { service_tier?: unknown }).service_tier ?? '') === 'priority'
    ? 'priority'
    : 'standard';

  // ── 选型 ──────────────────────────────────────────────────────────────
  //
  // 两条路,结果整成同一个形状(RoutePlan),下游(转发、记账、元数据行)
  // 只有这一套代码:
  //   钉住(yueya/model/<id>):客户端点的名 —— **决策那一跳压根不发**,
  //     不发请求、不记决策行,省下的就是这一跳的钱。
  //   角色(yueya/auto 等):先让 AI 判,判不出来(或判得离谱)就退回规则选型。
  // 决策填的参数(可能为空)。
  //
  // 角色那一跳才有:钉住的那一跳压根没有决策跳,没有决策就没有决策填的参数。
  let decidedParams: DecisionParams = {};
  let plan: RoutePlan;
  if (choice.kind === 'pinned') {
    // 钉住的那一跳:决策跳压根没发,省下的就是这一跳的钱。
    plan = choice.plan;
  } else {
    const role = choice.role;

    // 决策步:先让 AI 判,判不出来(或判得离谱)就退回规则选型。
    // 这一步是真实的上游调用 —— 它有自己的 token 和钱,单独记账。
    //
    // 没有上游密钥就不发这一跳:发过去也注定 401,白白多花一次往返
    // (决策最多等 3 秒)。这种情况如实记「没发这一跳」,不装作 AI 判过。
    // 决策那一跳用「决策模型自己那个 provider」的密钥 —— 不是全局那把。
    // 哪个 provider 配了 key,那个 provider 的模型才进候选池;没 key 的模型
    // 压根不会出现在 AI 眼前(否则 AI 点名它,用户拿到的就是 401)。
    const decisionSpec = decisionModel(account.id);
    const decisionKey = decisionSpec ? upstreamKey(decisionSpec.provider) : '';
    const decision = decisionKey
      ? await decideModel({
          role,
          messages: body.messages,
          apiKey: decisionKey,
          // 账号 id:灰度按账号稳定分桶(规则兜底选型、决策模型选型都要过一遍)。
          accountId: account.id
        })
      : ruleFallbackDecision(
          role,
          body.messages,
          // 「没有决策模型」有四种,修的地方完全不一样:一把密钥都没配(去配密钥)、
          // 所有上游都在冷却(等一等就好)、配了密钥但型号全停用(型号可能已退役,换一家)、密钥有但没有便宜档(换角色或加模型)。说成「没配密钥」会让用户去改一个根本没坏的设置。
          configuredProviders().length === 0
            ? 'no_upstream_key'
            : allProvidersCooling(BREAKER_SCOPE_DECISION)
              ? 'upstream_cooling'
              : 'no_decision_model',
          // 账号 id:灰度按账号稳定分桶。
          account.id
        );

    // 决策填的参数(已校验:越界的那些在决策那一步就被丢掉了)。
    decidedParams = decision.params;

    // 决策那一跳先记账 —— 执行行要指向它,顺序不能反。
    //
    // 就算下面因为「一个可用模型都没有」而 503,这一跳也要留痕:
    // 用户确实发起过一次请求,账本里查不到就等于把这次请求吞了。
    const decisionRequestId = recordDecision(db, account, decision, {
      taskId: taskIdOf(req),
      uid,
      role,
      billingMode
    });

    if (!decision.spec) {
      sendError(
        res,
        503,
        noModelCode(decision.record.fallbackReason),
        // 说清楚是哪一种「没有可用模型」——
        // 「没配密钥」「全在冷却」「这个角色没有候选」要修的地方完全不一样:
        // 冷却只要等,密钥要配,候选要换角色。
        noModelError(decision.record.fallbackReason, role)
      );
      return;
    }

    plan = {
      spec: decision.spec,
      role,
      meta: {
        difficulty: decision.record.difficulty,
        source: decision.record.source,
        // 决策模型用**模型 id**(与 decision_preferred 同一套命名空间),
        // 不用上游的模型名 —— 两个名字混起来,界面分不清谁是谁。
        // 那一跳没发出去时是空串。
        decisionModel: decision.decisionModel?.id ?? '',
        preferred: decision.record.preferredModel,
        reason: decision.record.reason,
        confidence: decision.record.confidence,
        latencyMs: decision.record.latencyMs,
        // 分工是 JSON 字符串(没有分工就是 '[]')—— 客户端读它不用做类型判断。
        workers: JSON.stringify(decision.record.workers),
        workersReason: decision.record.workersReason,
        // 参数被丢弃的原因(没有丢弃就是空串)—— 与分工同一口径:
        // 丢了必须如实告知,不许无声地扔掉。
        paramsReason: decision.record.paramsReason
      },
      decisionRequestId,
      decisionRecordJson: JSON.stringify(decision.record),
      latencyMs: decision.latencyMs
    };
  }

  // ── 灰度 ──────────────────────────────────────────────────────────────
  //
  // 平台按**账号稳定分桶**放量:不在这个账号灰度内的模型,这一跳不给他用。
  //
  // **在这里统一收口**:规则兜底(modelByTier)、AI 点名(modelById)、
  // 客户端钉住(modelById)三条路选出来的模型,都要过这一遍 ——
  // 三处各判一次,迟早有一处漏判,漏判的那个账号就会拿到运营方没打算放量的模型。
  //
  // 不在灰度内 → 换同档位里命中最便宜的可用模型;
  // 一个都没有 → 503 并说清原因(不拿别的档位糊弄过去)。
  const gray = resolveGrayFallback(plan.spec, account.id);
  if (!gray.spec) {
    sendError(
      res,
      503,
      'model_not_ready',
      '灰度内没有可用模型:平台按账号放量,这个账号不在这一档的灰度里'
    );
    return;
  }
  plan.spec = gray.spec;

  const spec = plan.spec;
  // 账本行上的角色:角色那一路就是请求里的角色;钉住那一跳按档位推断。
  const ledgerRole = plan.role;
  // 元数据行里决策那九个字段 —— 两条路同一套字段名,只是取值不同。
  const decisionMeta = plan.meta;

  // 执行那一跳用执行模型自己那个 provider 的密钥 —— 与决策那一跳可能不是同一家。
  const key = upstreamKey(spec.provider);

  // 「算不算已定价」只有一份口径:router-core 的 isPriced(这里走 models.ts 的
  // isModelPriced 包装)。单价核对过官网之后它才是 true。
  const priced = isModelPriced(spec.provider, spec.model);

  const requestId = 'yr_' + randomUUID().replace(/-/g, '');
  const started = Date.now();

  /**
   * 造一条元数据行:客户端靠它拿到实际模型与成本。
   *
   * 断流的那一跳也要补 —— 客户端要看到「这次花了多少」。
   *
   * 用 satisfies 挂到 RouterMeta 上:字段名一旦跟共享契约对不上,编译就报错,
   * 不用靠人眼对齐。
   */
  const buildMeta = (
    cost: number,
    estimated: boolean,
    inTok: number,
    outTok: number
  ): unknown => ({
    choices: [],
    [ROUTER_META_FIELD]: {
      request_id: requestId,
      provider: spec.provider,
      model: spec.model,
      tier: spec.tier,
      cost_usd: cost,
      priced,
      usage_estimated: estimated,
      // 决策结果回传 —— 线上契约是 snake_case(与 META_FIELD_TYPES 一一对应)。
      // 七个字段缺一不可:难度、来源、决策模型、AI 点名的、理由、把握、耗时。
      //
      // 规则兜底时(没问过 AI):decision_model / decision_preferred / decision_reason
      // 是空串、decision_confidence 是 0 —— 那是「压根没问过 AI」的事实,
      // 不是「数据丢了」。decision_source 会告诉客户端这次不是 AI 判的。
      difficulty: decisionMeta.difficulty,
      decision_source: decisionMeta.source,
      // 决策模型用**模型 id**(与 decision_preferred 同一套命名空间),
      // 不用上游的模型名 —— 两个名字混起来,界面分不清谁是谁。
      // 那一跳没发出去时是空串。
      decision_model: decisionMeta.decisionModel,
      decision_preferred: decisionMeta.preferred,
      decision_reason: decisionMeta.reason,
      decision_confidence: decisionMeta.confidence,
      decision_latency_ms: decisionMeta.latencyMs,
      // 批量分工(JSON 字符串;没有分工就是 '[]')—— 客户端靠它把编排显示出来、
      // 并让派子代理时按分工选模型。
      // **永远是字符串**:客户端把它当必填,少一个字段整条元数据就作废了。
      decision_workers: decisionMeta.workers,
      // 分工被丢弃的原因(没有丢弃就是空串)——
      // 客户端光看 decision_workers='[]' 分不清「本来就没分工」与「给了但被丢」,
      // 而丢弃是必须如实告知的一类降级。
      decision_workers_reason: decisionMeta.workersReason,
      // 参数被丢弃的原因(没有丢弃就是空串)—— 与分工同一口径。
      decision_params_reason: decisionMeta.paramsReason
    } satisfies RouterMeta,
    // 上游已经报过 usage 就别再报一遍 —— 客户端每个 usage 事件都会发出去,
    // 重复一次会让界面上的 token 数翻倍。只有估算的时候才补 usage。
    ...(estimated ? { usage: { prompt_tokens: inTok, completion_tokens: outTok } } : {})
  });

  // 参数填充:决策填的**只补调用方没给的**。
  //
  // 调用方显式给了的以调用方为准 —— 客户端的显式意图优先
  // (客户端点名要 temperature=0,决策不该把它改成 1)。
  //
  // 越界的参数在决策那一步已经被丢掉(原因记在决策记录的 paramsReason 里),
  // 这里拿到的都是合规的,可以直接发到上游。
  const paramPatch = fillParams(body, decidedParams);
  const bodyWithParams = { ...body, ...paramPatch };

  // 转发给上游:只换 model,其余原样带过去。
  //
  // **Anthropic 原生那一档例外**:它不是 OpenAI 兼容的,请求形状、鉴权头、
  // SSE 事件都不一样 —— 那一档走适配层翻译(见 anthropic.ts)。
  //
  // 参数是在**翻译之前**填进去的:两个协议都有 temperature 与 max_tokens,
  // 填完再翻译,两条路都拿得到(见 anthropic.ts 的 toAnthropicCall)。
  const anthropicMode = spec.api === 'anthropic';
  const anthropicCall = anthropicMode
    ? toAnthropicCall({
      model: spec.model,
      apiKey: key,
      body: bodyWithParams as Record<string, unknown>,
      baseUrl: upstreamBaseUrl(spec)
    })
    : null;
  const upstreamBody = anthropicCall
    ? anthropicCall.body
    : {
      ...bodyWithParams,
      model: spec.model,
      stream: true,
      stream_options: { include_usage: true }
    };
  const upstreamUrl = anthropicCall
    ? anthropicCall.url
    : upstreamBaseUrl(spec) + '/chat/completions';
  const upstreamHeaders = anthropicCall
    ? anthropicCall.headers
    : {
      'content-type': 'application/json',
      authorization: 'Bearer ' + key
    };

  // ── 预扣(计费引擎第一步)────────────────────────────────────────────
  //
  // 发上游**之前**先按最坏情况占住一笔:输入按实际估算,输出按客户端要的
  // max_tokens 上限(没给就按默认上限)。
  //
  // 为什么必须先占:不占就发,几个并发请求同时进来,每一个都以为自己还有
  // 余额 —— 加起来就超支了。那是漏钱口子,不是「体验问题」。
  //
  // 冻结金额按**应收**口径(成本 × 售价倍率):冻结的和最后扣的是同一笔钱,
  // 口径必须一致 —— 冻结的是成本、扣的是应收,退差就会算成负的。
  const holdMultiplier = getPolicy(modelIdFor(spec.provider, spec.model), db).sale_multiplier;
  const holdAmountUsd = estimateHoldUsd(
    spec,
    {
      inputTokens: estimateInputTokens(body.messages),
      maxOutputTokens: maxOutputTokensOf(bodyWithParams),
      priority: priorityTier === 'priority'
    },
    holdMultiplier
  );
  const hold = holdCredits(db, {
    accountId: account.id,
    amountUsd: holdAmountUsd,
    ref: taskIdOf(req),
    requestId
  });
  if (!hold.ok) {
    // 余额不够:拒掉,一次上游调用都不发。
    //
    // 402 的正文必须带「下一步」:可用余额、这次需要多少、充值入口 ——
    // 只说一句「余额不足」等于把「现在该干什么」藏起来。
    const hint = rechargeHint((process.env[RECHARGE_URL_ENV] ?? '').trim());
    sendError(res, 402, 'quota_exceeded', hold.error + '。' + hint, {
      quota_usd: quota.quotaUsd,
      used_usd: quota.usedUsd,
      available_usd: hold.availableUsd,
      required_usd: hold.requiredUsd,
      recharge_hint: hint
    });
    return;
  }
  const holdId = hold.holdId;

  // ── 限流闸(接入网关)────────────────────────────────────────────────
  //
  // 平台给每家供应商下发一个并发上限(max_concurrency)。
  // 在这个闸接上之前,那个上限只是控制台上的一个数字:运营以为限流生效了,
  // 实际上并发照样冲上去,把上游打挂 —— 「配了但没人执行」比「没配」更坏。
  //
  // 超了就 429 + Retry-After,一个上游调用都不发。
  const slot = acquireProviderSlot(spec.provider, db);
  if (!slot.ok) {
    // 没发上游 → 刚才占住的钱要还回去(不许把用户的额度冻在限流里)。
    if (holdId) {
      releaseHold(db, { holdId, reason: '限流:本次未发起上游调用' });
    }
    res.setHeader('retry-after', String(slot.retryAfterSec));
    sendError(
      res,
      429,
      'rate_limited',
      '超过这家供应商的并发上限(' +
        slot.limit +
        '):当前 ' +
        slot.active +
        ' 个在跑,请 ' +
        slot.retryAfterSec +
        ' 秒后重试',
      {
        limit: slot.limit,
        active: slot.active,
        retry_after_sec: slot.retryAfterSec
      }
    );
    return;
  }
  // 释放是幂等的:同一次请求可能走好几条出口,每条都调一次也不会多放。
  const releaseSlot = slot.release;

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(upstreamUrl, {
      method: 'POST',
      headers: upstreamHeaders,
      body: JSON.stringify(upstreamBody)
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // 连不上上游 = 网络层失败 → 记一次,连着两次这家就被踢出候选池。
    breakers.recordFailure(BREAKER_SCOPE_EXECUTION, spec.provider);
    recordFailure(db, account, {
      taskId: taskIdOf(req),
      uid,
      role: ledgerRole,
      tier: spec.tier,
      provider: spec.provider,
      model: spec.model,
      kind: LEDGER_KIND_USAGE,
      latencyMs: Date.now() - started,
      error: '连不上上游: ' + detail,
      requestId,
      holdId
    });
    releaseSlot();
    sendError(res, 502, 'upstream_error', '连不上上游: ' + detail);
    return;
  }

  if (!upstreamRes.ok) {
    const detail = await upstreamRes.text().catch(() => '');
    // 5xx = 上游自己坏了(端点的问题)→ 记一次网络层失败。
    // 4xx = 我们这个请求有问题(参数错、密钥错)→ 不是端点坏了,别记。
    if (upstreamRes.status >= 500) {
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, spec.provider);
    }
    recordFailure(db, account, {
      taskId: taskIdOf(req),
      uid,
      role: ledgerRole,
      tier: spec.tier,
      provider: spec.provider,
      model: spec.model,
      kind: LEDGER_KIND_USAGE,
      latencyMs: Date.now() - started,
      error: '上游返回 HTTP ' + upstreamRes.status,
      requestId,
      holdId
    });
    releaseSlot();
    sendError(res, 502, 'upstream_error', '上游返回 HTTP ' + upstreamRes.status, {
      detail: detail.slice(0, 500)
    });
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    [ROUTER_HEADERS.requestId]: requestId,
    [ROUTER_HEADERS.provider]: spec.provider,
    [ROUTER_HEADERS.model]: spec.model,
    [ROUTER_HEADERS.tier]: spec.tier,
    [ROUTER_HEADERS.priced]: String(priced),
    // 决策结果回传:降级必须如实告知(客户端要靠它显示「这次不是 AI 判的」)。
    [ROUTER_HEADERS.decisionSource]: decisionMeta.source,
    [ROUTER_HEADERS.difficulty]: decisionMeta.difficulty,
    [ROUTER_HEADERS.decisionLatencyMs]: String(plan.latencyMs),
    // 参数被丢弃的原因(没有丢弃就是空串)—— 降级要如实告知。
    [ROUTER_HEADERS.decisionParamsReason]: decisionMeta.paramsReason
  });

  // 逐块转发。遇到 [DONE] 先扣住 —— 等流结束、算出成本后再补元数据行。
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;
  /** 命中缓存的输入 token 数(上游报了才有) */
  let cacheReadTokens = 0;

  /**
   * 从一个 OpenAI 形状的块里读出用量与正文长度。
   *
   * 两条路径(OpenAI 兼容的上游 / Anthropic 翻译后的上游)共用这一段 ——
   * 两边读法不一样,就会有一边把用量算错,账上的钱就错了。
   */
  const readUsageChunk = (obj: {
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      // 命中缓存的输入 token 数:两种形态都认
      // (prompt_tokens_details.cached_tokens 与平级的 cached_tokens)。
      cached_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
    choices?: Array<{ delta?: { content?: string } }>;
  }): void => {
    if (obj.usage) {
      sawUsage = true;
      inputTokens = obj.usage.prompt_tokens ?? 0;
      outputTokens = obj.usage.completion_tokens ?? 0;
      cacheReadTokens = Math.max(
        obj.usage.prompt_tokens_details?.cached_tokens ?? obj.usage.cached_tokens ?? 0,
        0
      );
    }
    const content = obj.choices?.[0]?.delta?.content;
    if (typeof content === 'string') outputChars += content.length;
  };
  // 只累计**输出正文**的长度。输入长度另算 —— 两者混在一起会把答案的长度
  // 当成输入 token 记进账本,那笔账就是错的。
  let outputChars = 0;

  // 上游中途断流(网络抖动、上游超时、上游进程被杀)是这个接口最常见的失败形态。
  // 不接住它:这次调用会在账本里完全消失,客户端还会一直等结束(界面一直转圈)。
  let upstreamBroken = false;
  let upstreamDetail = '';

  const readBody = upstreamRes.body;
  if (readBody) {
    try {
      for await (const chunk of readBody) {
        const text = decoder.decode(chunk, { stream: true });
        buffer += text;
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') {
              sawDone = true;
              break;
            }
            if (anthropicMode) {
              // Anthropic 的事件 → OpenAI 形状:客户端只认后者。
              const t = translateAnthropicEvent(payload);
              for (const chunk of t.chunks) {
                readUsageChunk(chunk);
                res.write('data: ' + JSON.stringify(chunk) + '\n');
              }
              if (t.usage) {
                sawUsage = true;
                if (t.usage.inputTokens > 0) inputTokens = t.usage.inputTokens;
                if (t.usage.outputTokens > 0) outputTokens = t.usage.outputTokens;
                cacheReadTokens = Math.max(cacheReadTokens, t.usage.cacheReadTokens);
              }
              idx = buffer.indexOf('\n');
              continue;
            }
            try {
              const obj = JSON.parse(payload) as {
                usage?: {
                  prompt_tokens?: number;
                  completion_tokens?: number;
                  cached_tokens?: number;
                  prompt_tokens_details?: { cached_tokens?: number };
                };
                choices?: Array<{ delta?: { content?: string } }>;
              };
              readUsageChunk(obj);
            } catch {
              // 不是 JSON 的 data 行原样透传,别吞掉
            }
          } else if (anthropicMode) {
            // Anthropic 的事件行(event: content_block_delta)客户端用不上,不写给它。
            idx = buffer.indexOf('\n');
            continue;
          }
          // 每一行只补一个换行:上游的空行作为一行回来,写回时正好还原成
          // 原来的分隔符(两行 → 两个换行)。补两个换行会把分隔符多发一遍。
          res.write(line + '\n');
          idx = buffer.indexOf('\n');
        }
        if (sawDone) break;
      }
    } catch (err) {
      // 上游在流已经开始之后断了。记下来,别让它悄悄消失。
      upstreamBroken = true;
      upstreamDetail = err instanceof Error ? err.message : String(err);
    }
  }

  if (upstreamBroken) {
    // 半截调用**按已产出的 token 计**(规格 §14.3)。
    //
    // 上游确实被调过、确实花了 token —— 记 0 就是把用户的钱吞掉。
    // 智谱官网也是这么算的:「客户端主动取消或断开连接后,
    // 已产生的输入和输出用量仍会正常计费」。
    //
    // token 数的口径与成功路径一致:上游报了 usage 就用它(实测),
    // 没报就本地估(输入按请求里的 messages 长度,输出按已收到的正文长度),
    // 估的那一次要标出来 —— 不拿猜的数当实测的数。
    // 上游中途断流 = 网络层失败(连接断了)→ 记一次。
    breakers.recordFailure(BREAKER_SCOPE_EXECUTION, spec.provider);
    const brokenInputTokens = sawUsage
      ? inputTokens
      : estimateInputTokens(upstreamBody.messages);
    const brokenOutputTokens = sawUsage ? outputTokens : Math.ceil(outputChars / 4);
    const brokenEstimated = !sawUsage;
    const brokenCost = costOf(spec, {
      inputTokens: brokenInputTokens,
      outputTokens: brokenOutputTokens,
      cacheReadTokens,
      priority: priorityTier === 'priority'
    });

    // 先补记一次失败:这次调用在账本里要查得到 ——
    // 「上游是不是在劣化」只有看得到失败记录才知道。
    recordFailure(db, account, {
      taskId: taskIdOf(req),
      uid,
      role: ledgerRole,
      tier: spec.tier,
      provider: spec.provider,
      model: spec.model,
      kind: LEDGER_KIND_USAGE,
      latencyMs: Date.now() - started,
      error: '上游中途断流: ' + upstreamDetail,
      inputTokens: brokenInputTokens,
      outputTokens: brokenOutputTokens,
      costUsd: brokenCost,
      usageEstimated: brokenEstimated,
      // 执行行指向它依据的那次决策行 —— 决策那一跳先记账,才有这个 id。
      parentRequestId: plan.decisionRequestId,
      requestId,
      holdId
    });

    // 再结束响应:头已经发出去了,发不了 JSON 错误体,只能按 SSE 的方式收尾,
    // 让客户端的 for-await 能正常走完(否则界面会一直转圈等到自己的超时)。
    //
    // 补元数据行:断流的那一跳不是免费 —— 客户端要看到这次花了多少。
    if (!res.writableEnded && !res.destroyed) {
      res.write('data: ' + JSON.stringify(
        buildMeta(brokenCost, brokenEstimated, brokenInputTokens, brokenOutputTokens)
      ) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }
    // 最后留一行日志:断流不能静默。
    releaseSlot();
    console.error('[yueya-router] 上游中途断流: ' + upstreamDetail);
    return;
  }

  // 上游没给 usage 就本地估一个,并标出来。
  // 输入按请求里的 messages 长度估,输出按已收到的正文长度估 ——
  // 两个口径不能混:把正文长度记成输入,账本记的就是错的数。
  const estimated = !sawUsage;
  if (estimated) {
    inputTokens = estimateInputTokens(upstreamBody.messages);
    outputTokens = Math.ceil(outputChars / 4);
  }

  // 成本 = token 数 × 官网单价。没核对过官网价目的模型 costOf 返回 0,
  // 那 0 的意思是「未定价」不是「免费」—— 界面靠 priced 标志显示「未定价」。
  const cost = costOf(spec, {
    inputTokens,
    outputTokens,
    // 命中缓存的那部分输入按缓存价记(没核对过缓存价就按输入价记,见 pricing.ts)。
    cacheReadTokens,
    // 优先服务的倍率在模型表里,这里只说「用没用」。
    priority: priorityTier === 'priority'
  });
  const latencyMs = Date.now() - started;

  // 这一跳完整跑通了 = 上游是通的。熔断器的失败计数清零。
  // (半开状态下正是这个成功把熔断闭合 —— 探针当真实请求,不另发探活。)
  breakers.recordSuccess(BREAKER_SCOPE_EXECUTION, spec.provider);

  // 记账失败不该截断用户可见的流 —— 账本是账,回答是回答。
  // 这里抛出去会让响应永远收不了尾(头已经发出去了),所以自己兜住。
  try {
    recordRequest(db, account, {
      // taskId:客户端带的 x-yueya-task-id(R2 起执行跳与验收跳都带 ——
      // 同一轮的钱按同一个任务查)。老客户端没带就是空串。
      taskId: taskIdOf(req),
      // uid:客户端带来的终端用户凭据 —— 平台侧按用户对账的那一把钥匙。
      uid,
      role: ledgerRole,
      tier: spec.tier,
      provider: spec.provider,
      model: spec.model,
      kind: LEDGER_KIND_USAGE,
      inputTokens,
      outputTokens,
      costUsd: cost,
      cacheReadTokens,
      priorityTier,
      latencyMs,
      status: 'ok',
      usageEstimated: estimated,
      // 执行行指向它依据的那次决策行 —— 决策那一跳先记账,才有这个 id。
      parentRequestId: plan.decisionRequestId,
      // 同一份决策记录写两遍(决策行与执行行一模一样):界面每一行都能
      // 独立渲染决策详情,不必再按 parent_request_id 去关联查另一行。
      decision: plan.decisionRecordJson,
      // 请求 id 与预扣单:预扣在发上游之前就写好了,这里把它结掉 ——
      // 实扣就结算(退差退回去),没花钱就整笔解冻。
      // 明细、应收流水、已用金额、预扣结算在**同一个事务**里。
      requestId,
      holdId
    });
  } catch (err) {
    console.error('[yueya-router] 记账失败(不影响本次回答): ' +
      (err instanceof Error ? err.message : String(err)));
  }

  // 补一条元数据行:客户端靠它拿到实际模型与成本。
  res.write('data: ' + JSON.stringify(
    buildMeta(cost, estimated, inputTokens, outputTokens)
  ) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
  // 名额在整条流结束之后才还:占用的是**这次调用**的时间,不是发请求的那一瞬。
  releaseSlot();
}
