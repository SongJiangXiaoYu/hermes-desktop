/**
 * 决策那一跳的 IO 部分:构造输入、发请求、收结论、收不回来就退回规则。
 *
 * 职责边界:判断逻辑全在 @hermes/router-core 的 decision.ts(纯函数、零 IO),
 * 这里只负责「把判断需要的材料送出去、把结论收回来」。
 *
 * 铁律:这一跳失败不抛错。决策失败不该把用户的请求打挂 ——
 * 退回规则选型、并如实记下降级原因,用户照样拿到回答。
 *
 * 降级要如实告知:失败一次就在 record.fallbackReason 里留下原因,
 * 被规则否决时也照样记下 AI 点名的是谁 —— 否决过程要看得见,
 * 不能把「读不到」写成「就是它」。
 */
import {
  classifyDifficulty,
  costOf,
  extractFeatures,
  isPriced,
  messageText,
  parseParams,
  parseWorkers,
  resolveMode,
  tierForDifficulty,
  validateDecision,
  type DecisionCandidate,
  type DecisionParams,
  type DecisionRecord,
  type OrchestrationMode,
  type Role,
  type RoleAssignment,
  type Tier
} from '@hermes/router-core';
import {
  BREAKER_SCOPE_DECISION,
  BREAKER_SCOPE_EXECUTION,
  DECISION_TIMEOUT_MS
} from './constants.js';
import { breakers } from './breaker.js';
import { DecisionCache, decisionCacheKey } from './decision-cache.js';
import { DECISION_PROMPT, DECISION_PROMPT_VERSION } from './decision-prompt.js';
import {
  allProvidersCooling,
  availableModels,
  candidatesFor,
  decisionModel,
  modelById,
  upstreamKey,
  modelByTier,
  upstreamBaseUrl,
  type RouterModelSpec
} from './models.js';
import { grayAllowsFor } from './policy.js';

/** 决策那一步的产出。 */
export interface DecisionOutcome {
  /** 选中要执行的上游模型;池里一个都没有时是 null */
  spec: RouterModelSpec | null;
  /** 决策记录:落账与回传都用它 */
  record: DecisionRecord;
  /**
   * 这一次的批量分工。
   *
   * 空数组 = 没有分工(只有总指挥),或者分工被丢弃了 ——
   * 后者原因在 record.workersReason 里,不是空着不说。
   */
  workers: RoleAssignment[];
  /** 决策那一跳自己的 token 用量 */
  inputTokens: number;
  outputTokens: number;
  /**
   * 上面两个 token 数是上游报的,还是本地估的。
   *
   * 上游没报 usage 时只能按字符数估 —— 那是猜的,必须标出来:
   * 账本里有 usage_estimated 这一列,拿猜的数当实测的数记进去,
   * 就是拿猜测冒充结论。
   */
  usageEstimated: boolean;
  latencyMs: number;
  /** 决策那一跳失败时的原因;空串 = 没失败 */
  error: string;
  /**
   * 决策那一跳用的模型条目。
   *
   * null = 那一跳根本没发出去(没有可用的决策模型,或这个角色一个候选都没有),
   * 也就没有决策用量可记。
   * 非 null = 那一跳真的发过 —— 哪怕它超时了、哪怕它给的是一坨垃圾:
   * 这次调用是真实发生过的,它的 token 和钱都该记上。
   */
  decisionModel: RouterModelSpec | null;
  /**
   * 决策填的参数(**已校验**:越界的那些已经被丢掉,绝不会带到上游去)。
   *
   * 空 = 这次决策没有填任何参数。
   */
  params: DecisionParams;
  /**
   * 编排模式:单模型 / 并行 / 串行。
   *
   * 规则兜底(没问过 AI)时是 single —— 没有分工,也就没有并行/串行可言。
   */
  mode: OrchestrationMode;
}

/**
 * 决策那一跳自己的费用 —— **一份真源**。
 *
 * 决策那一跳是**真实的上游调用**:它有自己的 token 和钱,
 * 账本里有一行 kind='decision'(local 模式下计入用户额度)。
 *
 * 两处要用它,而且**必须同一个口径**:
 *   · chat.ts 的 recordDecision —— 账本那一行记多少钱;
 *   · orchestrate.ts 的响应 —— 客户端要知道「这次决策花了多少」
 *     (那个端点返回普通 JSON、不带成本 ⇒ 客户端一直看不到这笔钱)。
 * 抄第二份计算的话,两处的金额迟早漂移(界面上的钱与账本上的钱对不上)。
 *
 * priced 的口径与元数据行同一套(同一个 isPriced):没核对过官网价目的模型
 * costOf 返回 0,那 0 的意思是「未定价」不是「免费」——
 * 消费方靠 priced 标志显示「未定价」,**不许显示 0 元**。
 *
 * ⚠ 但「未定价」**不是唯一的「没有金额」**。还有第三种:
 * 那一跳**真的发出去了**却没拿到用量(超时/连不上/上游报错),
 * 那 0 的意思是「**不知道**」—— 那一跳可能已经花了钱,报 0 元是撒谎。
 * 那一种由 unknown 标志说(消费方显示「金额未知」)。
 *
 * 三种 0 互不相等,别混成一种:
 *   · 压根没发出去 → 真的没花钱(unknown=false,priced=false);
 *   · 发出去了但没拿到用量 → **不知道**(unknown=true);
 *   · 价没核对过官网 → 未定价(priced=false)。
 */
export function decisionCost(
  decision: DecisionOutcome
): { costUsd: number; priced: boolean; unknown: boolean } {
  const spec = decision.decisionModel;
  // 那一跳压根没发出去:没有用量,也就没有金额。
  // priced=false → 消费方显示「未定价」,不许显示 0 元。
  // unknown=false:这一次**真的没花钱** —— 与下面那个 0 不是一回事。
  if (!spec) return { costUsd: 0, priced: false, unknown: false };
  return {
    costUsd: costOf(spec, {
      inputTokens: decision.inputTokens,
      outputTokens: decision.outputTokens
    }),
    priced: isPriced(spec),
    // 那一跳发过、却一个 token 数都没拿到(超时/连不上/HTTP 错)⇒ 金额**算不出来**。
    //
    // ⚠ 与「压根没发出去」分得很清:
    //   那里是真的 0(没发就没有用量,没花钱);
    //   这里是真的**不知道**(那一跳可能已经花了钱)。
    // 把这里报成 0 元,就是拿「没花钱」冒充「不知道花了多少」。
    unknown: decision.inputTokens === 0 && decision.outputTokens === 0
  };
}

/**
 * 规则兜底:挑一个能用的模型。永远可用,零 IO。
 *
 * 难度与档位怎么定,全在 router-core 的纯函数里 —— 这里不重写一遍规则。
 */
function fallbackPick(
  role: Role,
  features: ReturnType<typeof extractFeatures>,
  accountId = ''
): { spec: RouterModelSpec | null; difficulty: DecisionRecord['difficulty']; grayExcluded: boolean } {
  const difficulty = classifyDifficulty(features);
  const candidates = candidatesFor(role);
  const available = [...new Set(candidates.map((c) => c.tier))] as Tier[];
  const tier = tierForDifficulty(role, difficulty, available);
  // 规则兜底也要过灰度:平台按账号放量,这一档的模型不在灰度里就不用它。
  const spec = tier ? modelByTier(tier, accountId) : null;
  // 同档位明明有可用模型,却一个都不在这个账号的灰度里 → 是**灰度挡的**,
  // 不是「没模型可用」。这两个原因要修的地方完全不同,说成同一句就是假话。
  let grayExcluded = false;
  if (!spec && tier && accountId) {
    const sameTier = availableModels().filter((m) => m.tier === tier);
    grayExcluded =
      sameTier.length > 0 && sameTier.every((m) => !grayAllowsFor(m.id, accountId));
  }
  return { spec, difficulty, grayExcluded };
}

/**
 * 灰度把这一档的模型全挡了时的降级原因。
 *
 * 单独一个原因:「平台灰度没放行」与「没配密钥」「都在冷却」要修的地方
 * 完全不一样(改灰度 / 配密钥 / 等冷却)—— 说成同一句就是**假话**,
 * 用户会去改一个根本没坏的设置。
 */
export const FALLBACK_REASON_GRAY_EXCLUDED = 'gray_excluded';

/**
 * 这一轮退化的原因:灰度挡住的优先说。
 *
 * 「平台灰度没放行」比「AI 这次没判出来」更该先说 ——
 * 前者要改灰度,后者什么都不用改。两句话都说,用户不知道该动哪个。
 */
function fallbackReasonOf(
  primary: string,
  fb: { spec: RouterModelSpec | null; grayExcluded: boolean }
): string {
  if (!fb.spec && fb.grayExcluded) return FALLBACK_REASON_GRAY_EXCLUDED;
  return primary;
}

/**
 * 没有上游密钥时的决策:一次请求都不发,直接走规则选型。
 *
 * 为什么不发:没有 key 的请求打过去也注定 401 —— 白白多花一次往返
 * (决策最多等 3 秒),还会在账本里留下一条没意义的失败记录。
 *
 * 「没发这一跳」本身就是事实,必须如实记下来:
 * 不能把「没发」写成「发过但没结论」,也不能装作 AI 判过。
 *
 * decisionModel 是 null:那一跳没发生,没有决策用量可记。
 */
export function ruleFallbackDecision(
  role: Role,
  messages: unknown,
  /**
   * 降级原因。默认「没有上游密钥」——
   * 「一把密钥都没配」与「所有上游都在熔断冷却中」要分开说:
   * 前者要用户去配密钥,后者只要等冷却结束。
   */
  fallbackReason: string = 'no_upstream_key',
  /**
   * 账号 id:灰度按账号稳定分桶,规则兜底选型时也要过一遍。
   * 没有账号就没有分桶对象,空串 = 不做灰度判定。
   */
  accountId = ''
): DecisionOutcome {
  const started = Date.now();
  const features = extractFeatures(messages);
  const fb = fallbackPick(role, features, accountId);
  // 灰度把这一档的模型全挡了 → 原因就是灰度,不是「没配密钥」。
  const reason = fallbackReasonOf(fallbackReason, fb);
  const latencyMs = Date.now() - started;
  return {
    spec: fb.spec,
    record: {
      difficulty: fb.difficulty,
      source: 'rule_fallback',
      preferredModel: '',
      reason: '',
      confidence: 0,
      promptVersion: DECISION_PROMPT_VERSION,
      fallbackReason: reason,
      // 规则兜底没有分工 —— 规则不知道该派哪几活。
      // 整轮已经退化了,降级原因记在 fallbackReason 里,分工这一层没有额外的可说。
      workers: [],
      workersReason: '',
      // 规则兜底也没有参数 —— 规则不知道该填什么参数。
      paramsReason: '',
      latencyMs
    },
    // 那一跳根本没发:0 是「没产生」,不是「估的」
    inputTokens: 0,
    outputTokens: 0,
    usageEstimated: false,
    latencyMs,
    // 文案要跟降级原因**对得上**。
    // 原因说「没有可用的决策模型」,文案却说「没有上游密钥」——
    // 同一行里两句话打架,界面会把错的那句显示给用户。
    error:
      reason === 'upstream_cooling'
        ? '所有上游都在熔断冷却中,没发决策那一跳'
        : reason === 'no_decision_model'
          ? '没有可用的决策模型,没发决策那一跳'
          : reason === FALLBACK_REASON_GRAY_EXCLUDED
            ? '灰度内没有可用模型,没发决策那一跳'
            : '没有上游密钥,没发决策那一跳',
    decisionModel: null,
    // 规则兜底没有分工 —— 只有总指挥。
    workers: [],
    // 没有决策就没有决策填的参数。
    params: {},
    // 没有分工 → 只有总指挥(single)。
    mode: 'single'
  };
}

/** 从上游回复里取出 assistant 的文本。 */
function extractContent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const message = (choices[0] as { message?: { content?: unknown } })?.message;
  return typeof message?.content === 'string' ? message.content : '';
}

/**
 * 从上游回复里取 usage;上游没报就按字符数估,并标出是估的。
 *
 * 估的口径是 4 字符 ≈ 1 token —— 跟 router-core 算 ctxTokens 用的是同一个口径
 * (那处也是 4 字符 1 token)。两处口径一致,账本和决策输入才对得上。
 */
function extractUsage(
  payload: unknown,
  promptChars: number,
  completionChars: number
): { input: number; output: number; estimated: boolean } {
  const usage = (payload as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } })?.usage;
  const rawIn = usage?.prompt_tokens;
  const rawOut = usage?.completion_tokens;
  const hasIn = typeof rawIn === 'number';
  const hasOut = typeof rawOut === 'number';
  if (hasIn && hasOut) {
    return { input: rawIn, output: rawOut, estimated: false };
  }
  return {
    input: hasIn ? rawIn : Math.ceil(promptChars / 4),
    output: hasOut ? rawOut : Math.ceil(completionChars / 4),
    estimated: true
  };
}

/**
 * 跑一次 AI 决策。
 *
 * 这一跳失败(超时/连不上/输出不合法/结论越界)时**不抛错**,而是退回规则选型,
 * 并把降级原因如实记进 record —— 降级要告知,不能装作没发生过。
 *
 * 这一跳是**非流式**的,只回 JSON,不透传给客户端。
 */
export async function decideModel(args: {
  role: Role;
  messages: unknown;
  /** 决策那一跳用的上游 key;不传就读环境变量 */
  apiKey?: string;
  /**
   * 账号 id:灰度按账号稳定分桶(规则兜底选型、决策模型选型都要过一遍)。
   * 没有账号就没有分桶对象,空串 = 不做灰度判定。
   */
  accountId?: string;
}): Promise<DecisionOutcome> {
  const started = Date.now();
  const features = extractFeatures(args.messages);
  const candidates: DecisionCandidate[] = candidatesFor(args.role);
  const accountId = args.accountId ?? '';
  const decisionSpec = decisionModel(accountId);

  // 分工只对**总指挥**有意义。
  //
  // 分工是「一次决策输出整个编排」的一部分:总指挥把难活揽下来,
  // 把量大但不难的活分出去。别的角色(batch / escalate / judge)本身就是一个
  // **已定好的子任务调用** —— 给它一份「再分几段活」的派活计划,等于让批量档
  // 指挥批量档(实跑里 decision_preferred 与 workers[0].model 是同一个模型,
  // 自己派自己),而且一次没派任何活的批量调用,账本与元数据行却写着「派了 1 个分工」。
  //
  // **服务端兜底,不信 AI 听话**:非总指挥角色根本不给它 worker_candidates,
  // 也不解析 workers —— 即便 AI 不听话,账本与元数据行里也不会出现假分工。
  // 顺带省掉非总指挥决策跳的那份 token(载荷里少一整块清单)。
  const wantsWorkers = args.role === 'commander';

  // 批量档候选池 —— 分职能点的只有这些。
  //
  // **载荷里的 worker_candidates 与传给 parseWorkers 的池必须是同一套 id**:
  // 两套不一致的话,AI 点名的模型会被误判成「越权」(ai_invalid_workers),
  // 分工被白白丢掉 —— 这是最隐蔽的一类错(看着像 AI 乱写,其实是服务端自己
  // 给的清单对不上)。两处都从这个数组派生,就不会错位。
  const workerCandidates: DecisionCandidate[] = wantsWorkers ? candidatesFor('batch') : [];
  const workerPoolIds: string[] = workerCandidates.map((c) => c.id);

  // 没有决策模型可用,或者这个角色一个候选都没有 —— 直接走规则兜底,一次请求都不发。
  if (!decisionSpec || candidates.length === 0) {
    const fb = fallbackPick(args.role, features, accountId);
    const latencyMs = Date.now() - started;
    // 说清楚是「没有候选」还是「所有上游都在冷却」——
    // 前者要换角色或加模型,后者只要等冷却结束。
    const cooling = allProvidersCooling(
      decisionSpec ? BREAKER_SCOPE_EXECUTION : BREAKER_SCOPE_DECISION
    );
    return {
      spec: fb.spec,
      record: {
        difficulty: fb.difficulty,
        source: 'rule_fallback',
        preferredModel: '',
        reason: '',
        confidence: 0,
        promptVersion: DECISION_PROMPT_VERSION,
        fallbackReason: fallbackReasonOf(
          cooling
            ? 'upstream_cooling'
            : decisionSpec
              ? 'no_candidates'
              : 'no_decision_model',
          fb
        ),
        // 那一跳压根没发出去:没有分工可说(规则兜底也不知道该派哪几活)。
        workers: [],
        workersReason: '',
        // 那一跳压根没发出去:没有参数可说。
        paramsReason: '',
        latencyMs
      },
      // 那一跳根本没发:0 是「没产生」,不是「估的」
      inputTokens: 0,
      outputTokens: 0,
      usageEstimated: false,
      latencyMs,
      error: decisionSpec ? '这个角色没有候选模型' : '没有可用的决策模型',
      decisionModel: null,
      // 那一跳压根没发出去:没有分工可说。
      workers: [],
      // 那一跳压根没发出去:没有参数可说。
      params: {},
      // 没有分工 → 只有总指挥(single)。
      mode: 'single'
    };
  }

  const task = extractTaskText(args.messages);
  const taskForModel = truncateTask(task);

  // 缓存命中就不用再调模型了:这一跳没有 token、没有钱。
  //
  // 命中出来的结论**要重新过一遍校验**(纯函数,不花钱):
  // 缓存里的结论是上一次判的,候选池变了就得重判。
  // 缓存键里带上批量档候选池:载荷里多了 worker_candidates,
  // 池子变了载荷就变了 —— 键不变的话会拿旧池子的结论去配新池子。
  // 缓存键里带上**提示词版本**:提示词一升级,旧版本的结论不许被新版本命中
  // (命中时写进账本的是当前常量 —— 版本不进键的话,溯源就断了)。
  const cacheKey = decisionCacheKey(
    args.role,
    taskForModel,
    features,
    candidates,
    workerPoolIds,
    DECISION_PROMPT_VERSION
  );
  const cached = decisionCache.get(cacheKey);
  if (cached) {
    const check = validateDecision(toRawDecision(cached), candidates);
    const spec = check.ok ? modelById(check.value.preferredModel) : null;
    if (check.ok && spec) {
      // 分工也要重新过一遍校验(纯函数,不花钱):
      // 缓存里的分工是上一次判的,批量档候选池变了就得重判。
      //
      // 非总指挥角色一律没有分工(wantsWorkers)—— 不能拿空池子去校验,
      // 那会把「本来就没有分工」误判成「分工不合法」。
      // 缓存里的编排模式:命中时直接用(存的时候已经定过稿)。
      const cachedMode = cached.mode ?? 'single';
      const workerCheck = wantsWorkers
        ? parseWorkers(cached.workers, workerPoolIds, cachedMode)
        : { ok: true as const, workers: [] as RoleAssignment[] };
      return {
        spec,
        record: {
          difficulty: check.value.difficulty,
          source: 'ai',
          preferredModel: check.value.preferredModel,
          reason: check.value.reason,
          confidence: check.value.confidence,
          promptVersion: DECISION_PROMPT_VERSION,
          fallbackReason: '',
          // 分工不合规只丢分工,总指挥照旧采纳(与新发起的那一跳同一口径)。
          workers: workerCheck.ok ? workerCheck.workers.map(truncateWorker) : [],
          workersReason: workerCheck.ok ? '' : workerCheck.reason,
          // 缓存里的参数**存的时候就已经校验过**(parseParams 的产物),
          // 上下界不随候选池变 —— 不用再过一遍。
          params: cached.params ?? {},
          // 丢弃的原因也一起存着:命中缓存时用户照样得知道哪几项被丢了。
          paramsReason: cached.paramsReason,
          // 编排模式。
          mode: cachedMode,
          latencyMs: 0,
          // 这一行要说清楚:结论是复用来的,这一跳压根没发出去。
          cached: true
        },
        // 那一跳没发:0 是「没产生」,不是「估的」。
        inputTokens: 0,
        outputTokens: 0,
        usageEstimated: false,
        latencyMs: 0,
        error: '',
        // 决策模型留空 —— 这次没调用它。
        decisionModel: null,
        workers: workerCheck.ok ? workerCheck.workers.map(truncateWorker) : [],
        // 缓存里的参数:命中时直接用(存的时候已经校验过)。
        params: cached.params ?? {},
        // 编排模式。
        mode: cachedMode
      };
    }
  }

  const payload = {
    role: args.role,
    // 任务正文截断:决策这一跳的输入 token 是真金白银(规格 §14.1),
    // 而几十万字的任务原文直接塞进去,一次决策能顶一次执行。
    // 七个特征已经把长度/代码/多步这些信号算好了,正文只需要够判断的开头。
    task: taskForModel,
    features: {
      msg_len: features.msgLen,
      has_code: features.hasCode,
      multi_step: features.multiStep,
      ctx_tokens: features.ctxTokens,
      tool_calls: features.toolCalls,
      prev_failed: features.prevFailed,
      turn: features.turn
    },
    // 候选只给 AI 真正用得上的三样:id(它点的名字)、tier(它判难度的依据)、
    // desc(这模型擅长什么)。
    //
    // 之前给的是整张模型表(含 provider/model/ctxWindow/supportsTools)——
    // 那些字段 AI 一个都用不上,给过去只是白花 token:模型池扩到 16 个之后,
    // 光候选列表就有 4KB,决策费直接翻了四倍。
    candidates: candidates.map((c) => ({ id: c.id, tier: c.tier, desc: c.desc })),
    // 批量档清单:分工只许点这里的 id。
    // **与传给 parseWorkers 的池是同一套** —— 都从上面那个 workerCandidates 派生,
    // 两边不可能对不上(对不上就会把合法的分工误判成越权)。
    //
    // **只有总指挥才有这一块**:别的角色不需要分工(见上面 wantsWorkers 的说明)。
    // 不给这一块,一是省 token,二是让「非总指挥没有分工」不依赖 AI 听话。
    ...(wantsWorkers
      ? { worker_candidates: workerCandidates.map((c) => ({ id: c.id, tier: c.tier, desc: c.desc })) }
      : {})
  };
  const userContent = JSON.stringify(payload);

  // 决策那一跳按**决策模型自己的 provider** 取 key ——
  // 候选池里混着好几家的模型,拿全局那把 key 去调别家必然 401。
  const key = args.apiKey ?? upstreamKey(decisionSpec.provider);
  let raw: unknown = null;
  let usage = { input: 0, output: 0, estimated: false };
  let error = '';
  let fallbackReason = '';

  try {
    const res = await fetch(upstreamBaseUrl(decisionSpec) + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + key
      },
      body: JSON.stringify({
        model: decisionSpec.model,
        stream: false,
        temperature: 0,
        messages: [
          { role: 'system', content: DECISION_PROMPT },
          { role: 'user', content: userContent }
        ]
      }),
      signal: AbortSignal.timeout(DECISION_TIMEOUT_MS)
    });
    if (!res.ok) {
      error = '决策上游返回 HTTP ' + res.status;
      fallbackReason = 'ai_unreachable';
      // 失败路径也要干净收尾:把响应体丢掉,这条连接才能确定地收掉。
      // 直接丢弃 res,连接进不了 keep-alive 池,只能等 GC 回收 ——
      // 失败路径攒下的死连接比成功路径还多。
      await discardResponseBody(res);
      // 5xx = 上游自己的问题(端点坏了)→ 记一次网络层失败,让熔断器
      // 把它踢出候选池。4xx = 我们的请求有问题(密钥错、参数错)→
      // 那不是端点坏了,记进去等于冤枉它。
      if (res.status >= 500) breakers.recordFailure(BREAKER_SCOPE_DECISION, decisionSpec.provider);
    } else {
      const text = await res.text();
      const body = safeJson(text);
      const content = extractContent(body);
      usage = extractUsage(body, userContent.length, content.length);
      // 上端点答了 —— 这一次是通的。熔断器只认「网络层」的坏,
      // 模型回了看不懂的内容不算端点坏了(那是模型的事,不是网络的事)。
      breakers.recordSuccess(BREAKER_SCOPE_DECISION, decisionSpec.provider);
      if (!content) {
        error = '决策上游没给出内容';
        fallbackReason = 'ai_unparseable';
      } else {
        raw = safeJson(content);
      }
    }
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    // 连不上 / 超时 = 网络层失败 → 记一次,让熔断器把它踢出候选池。
    breakers.recordFailure(BREAKER_SCOPE_DECISION, decisionSpec.provider);
    if (name === 'TimeoutError' || name === 'AbortError') {
      error = '决策超时(' + DECISION_TIMEOUT_MS + 'ms)';
      fallbackReason = 'ai_timeout';
    } else {
      // 降级标签不变(还是 ai_unreachable —— 标签是机器用的);
      // 但给人看的文案要带上根因:undici 只抛一句 "fetch failed",
      // 真正的原因(ECONNREFUSED / DNS 解析失败 / 连接被重置)藏在 err.cause 里。
      error = '决策上游请求失败(' + describeNetworkError(err) + ')';
      fallbackReason = 'ai_unreachable';
    }
  }

  // 已经因为超时/连不上失败过的,不再拿去校验 —— 那不是「结论不合法」,是压根没结论。
  const validation = fallbackReason
    ? { ok: false as const, reason: fallbackReason }
    : validateDecision(raw, candidates);
  const fb = fallbackPick(args.role, features, accountId);
  const latencyMs = Date.now() - started;

  // 分工与总指挥**分开**处理:
  //   总指挥过不了 validateDecision → 整份退回规则兜底(与 R1 行为一致);
  //   分工不合规 → **只丢分工**,总指挥照旧采纳,原因记进 workersReason。
  // 理由:总指挥的选择是独立成立的,不该因为分工写坏了就一起丢掉。
  //
  // workersReason 与 fallbackReason 是两件事:后者说「整轮退化了」,
  // 前者说「分工那部分被丢了、总指挥仍然采纳」。界面要分开显示。
  // AI 给的编排模式(还没定稿):定稿要看分工数(见 resolveMode)。
  const rawMode = modeOf(raw);
  const workerCheck = validation.ok && wantsWorkers
    ? parseWorkers(
        workersOf(raw),
        workerPoolIds,
        // 串行才按顺序校验 depends_on(它指向的必须是**前面**那一步);
        // 其余模式只校验「指向的 job 存在」。
        rawMode === 'serial' ? 'serial' : 'parallel'
      )
    : { ok: true as const, workers: [] as RoleAssignment[] };
  // 分工字段在写进决策记录(账本)与元数据行之前先截断 ——
  // 元数据行每次响应都带,一个离谱的 job 能把它撑爆。
  const workers = workerCheck.ok ? workerCheck.workers.map(truncateWorker) : [];
  const workersReason = workerCheck.ok ? '' : workerCheck.reason;
  // 编排模式:由分工数与 AI 给的 mode 一起定(resolveMode 的口径)。
  // 没有分工 → single(有分工才谈得上并行/串行)。
  const mode = resolveMode(rawMode, workers.length > 0);
  // 决策给的参数:越界的丢掉并记原因(**绝不**带到上游去)。
  const parsedParams = parseParams(paramsOf(raw));

  if (!validation.ok) {
    return {
      spec: fb.spec,
      record: {
        difficulty: fb.difficulty,
        source: 'rule_fallback',
        // 被否决时也如实记着 AI 点名的是谁 —— 否决过程要可见
        preferredModel: preferredOf(raw),
        reason: reasonOf(raw),
        confidence: confidenceOf(raw),
        promptVersion: DECISION_PROMPT_VERSION,
        fallbackReason: fallbackReasonOf(validation.reason, fb),
        // 整轮退回了规则兜底:规则不知道该派哪几活,所以没有分工。
        // 「这次不是 AI 判的」已经由 fallbackReason 说清楚了。
        workers: [],
        workersReason: '',
        // 整轮被否决 → AI 给的参数**不采用**。
        // 但它越界的那几项照样要记原因(不能连丢了什么都不知道)。
        paramsReason: parsedParams.reason,
        latencyMs
      },
      inputTokens: usage.input,
      outputTokens: usage.output,
      usageEstimated: usage.estimated,
      latencyMs,
      error: error || validation.reason,
      // 这一跳真的发过 —— 哪怕结论被否决,它的 token 和钱都真实发生过
      decisionModel: decisionSpec,
      // 整轮退回规则兜底:没有分工。
      workers: [],
      // 整轮被否决 → AI 给的参数不采用。
      params: {},
      // 整轮退回规则兜底:没有分工 → 只有总指挥。
      mode: 'single'
    };
  }

  const spec = modelById(validation.value.preferredModel);
  if (!spec) {
    // 校验通过但模型表里查不到 —— 不该发生(候选就是从表里来的),兜底更安全
    return {
      spec: fb.spec,
      record: {
        difficulty: fb.difficulty,
        source: 'rule_fallback',
        preferredModel: validation.value.preferredModel,
        reason: validation.value.reason,
        confidence: validation.value.confidence,
        promptVersion: DECISION_PROMPT_VERSION,
        fallbackReason: 'model_not_found',
        // 同上:整轮退回规则兜底,没有分工可说。
        workers: [],
        workersReason: '',
        // 同上:整轮被否决 → 参数不采用;越界的那几项照样记原因。
        paramsReason: parsedParams.reason,
        latencyMs
      },
      inputTokens: usage.input,
      outputTokens: usage.output,
      usageEstimated: usage.estimated,
      latencyMs,
      error: '选中的模型在模型表里找不到',
      decisionModel: decisionSpec,
      // 同上:整轮退回规则兜底,没有分工。
      workers: [],
      // 同上:整轮被否决 → 参数不采用。
      params: {},
      // 同上:没有分工 → 只有总指挥。
      mode: 'single'
    };
  }

  // 判出来了就存进缓存:同一个任务再提交一次时,这一跳就不用再花钱了。
  decisionCache.set(cacheKey, {
    difficulty: validation.value.difficulty,
    preferredModel: validation.value.preferredModel,
    reason: validation.value.reason,
    confidence: validation.value.confidence,
    // 分工一起存:命中缓存时它也要重新过一遍校验再给出去。
    workers,
    // 参数与模式一起存:命中缓存时不能只给半个结论。
    // 参数存的是**已校验过**的那份(上下界不随候选池变,不用再过一遍);
    // 丢弃原因也要存 —— 命中缓存时用户照样得知道「填了但被丢的那几项」。
    params: parsedParams.params,
    paramsReason: parsedParams.reason,
    mode
  });

  return {
    spec,
    record: {
      difficulty: validation.value.difficulty,
      source: 'ai',
      preferredModel: validation.value.preferredModel,
      reason: validation.value.reason,
      confidence: validation.value.confidence,
      promptVersion: DECISION_PROMPT_VERSION,
      fallbackReason: '',
      // 分工:不合规的那些已经被丢了,原因记在 workersReason 里。
      // 总指挥仍然被采纳 —— 所以 source 仍然是 'ai'、把握值照常显示。
      workers,
      workersReason,
      // 决策填的参数:越界的已经丢掉,剩下的都是能用的。
      params: parsedParams.params,
      // 被丢掉的那几项的原因;没丢就是空串。
      paramsReason: parsedParams.reason,
      // 编排模式:单模型 / 并行 / 串行。
      mode,
      latencyMs
    },
    inputTokens: usage.input,
    outputTokens: usage.output,
    usageEstimated: usage.estimated,
    latencyMs,
    error: '',
    decisionModel: decisionSpec,
    workers,
    // 决策填的参数(已校验):转发那一跳会拿它去补调用方没给的空缺。
    params: parsedParams.params,
    // 编排模式:单模型 / 并行 / 串行。
    mode
  };
}

/**
 * 分工的 job 最多留多少字。
 *
 * 分工要写进**每一次响应**的元数据行(客户端靠它把编排显示出来),
 * 所以一个离谱的 job 会把那一行撑大。截断在这一层做 ——
 * router-core 的 parseWorkers 语义已经定死(Task 1 复核过),不在那里动。
 */
export const MAX_WORKER_JOB_CHARS = 80;

/**
 * 分工的 reason 最多留多少字。
 *
 * 理由是给人看的:长了没人读,还把元数据行撑大。
 */
export const MAX_WORKER_REASON_CHARS = 200;

/**
 * 把一条分工的 job / reason 截到上限。
 *
 * 截掉之后补一个省略号,让人看得出「这里被截了」——
 * 静悄悄地少掉一截,读的人会以为那就是全部。
 */
function truncateWorker(worker: RoleAssignment): RoleAssignment {
  return {
    job: truncateText(worker.job, MAX_WORKER_JOB_CHARS),
    model: worker.model,
    reason: truncateText(worker.reason, MAX_WORKER_REASON_CHARS),
    // 依赖也按同一个上限截 —— 截的是**同一段 job 文本**,
    // 截出来的结果与 job 本身一致(同一个函数、同一个输入),
    // 所以「依赖指向哪一个 job」仍然对得上。
    ...(worker.dependsOn
      ? { dependsOn: truncateText(worker.dependsOn, MAX_WORKER_JOB_CHARS) }
      : {})
  };
}

/**
 * 超长就截到上限(含省略号,总长不超过 max 个字符)。
 *
 * **按码点切,不按 UTF-16 码元**:按码元切会把代理对(emoji)劈成两半,
 * JSON 里变成孤立的高低位代理 —— 解码出来是一个替换字符(U+FFFD)。
 * 「80 字」说的是**字**,不是字节、也不是码元。
 */
function truncateText(text: string, max: number): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return points.slice(0, max - 1).join('') + '…';
}

/**
 * 从模型给的那份原始输出里取出分工(还没校验)。
 *
 * 形状不确定时给 undefined —— parseWorkers 会把它当成「没有分工」,
 * 不当成「分工写坏了」:模型压根没提分工是合法结果。
 */
function workersOf(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return (raw as { workers?: unknown }).workers;
}

/**
 * 从模型给的那份原始输出里取出编排模式(还没定稿)。
 *
 * 形状不确定时给 undefined —— 定稿由 resolveMode 按分工数来定:
 * 「模型压根没提模式」是合法结果,不是「模式写坏了」。
 */
function modeOf(raw: unknown): OrchestrationMode | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = (raw as { mode?: unknown }).mode;
  return v === 'single' || v === 'parallel' || v === 'serial' ? v : undefined;
}

/**
 * 从模型给的那份原始输出里取出参数(还没校验)。
 *
 * 形状不确定时给 undefined —— parseParams 会把它当成「没填参数」,
 * 不当成「参数写坏了」。
 */
function paramsOf(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return (raw as { params?: unknown }).params;
}

/**
 * 缓存里的结论变回模型给的那份原始形状。
 *
 * validateDecision 认的是线上契约的字段名(snake_case 的 preferred_model),
 * 缓存里存的是校验之后的形状(camelCase)—— 校验之前先还原回去。
 */
function toRawDecision(value: {
  difficulty: string;
  preferredModel: string;
  reason: string;
  confidence: number;
}): unknown {
  return {
    difficulty: value.difficulty,
    preferred_model: value.preferredModel,
    reason: value.reason,
    confidence: value.confidence
  };
}

/**
 * 决策结果缓存:整个进程一份。
 *
 * 放模块级而不是每次调用新建 —— 缓存的意义就在于跨调用复用。
 */
const decisionCache = new DecisionCache();

/**
 * 清空决策缓存。
 *
 * 给测试用:缓存是模块级的,同一个进程里连着跑几个用例时,
 * 上一个用例的结论会把下一个用例「命中」掉 —— hits 数与断言全乱。
 */
export function resetDecisionCache(): void {
  decisionCache.clear();
}

/**
 * 决策载荷里任务正文的上限(字符)。
 *
 * 1200 字符 ≈ 300 token。够 AI 判断「这是一件什么事」,
 * 又不至于让一条长消息把决策费抬上去。
 */
const MAX_TASK_CHARS = 1200;

/** 任务正文太长时截断,并如实说明被截掉了。 */
function truncateTask(task: string): string {
  if (task.length <= MAX_TASK_CHARS) return task;
  return task.slice(0, MAX_TASK_CHARS) + '…(已截断,原文共 ' + task.length + ' 字)';
}

/** JSON.parse 但不让它抛 —— 解析不了就是解析不了,不是崩溃的理由。 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 最后一条用户消息的原文。 */
function extractTaskText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown };
    if (m?.role === 'user') return messageText(m.content);
  }
  return '';
}

/** 从没通过校验的原始输出里,把 AI 点名的模型捞出来(便于如实记录被否决的东西)。 */
function preferredOf(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const v = (raw as { preferred_model?: unknown }).preferred_model;
  return typeof v === 'string' ? v : '';
}

function reasonOf(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const v = (raw as { reason?: unknown }).reason;
  return typeof v === 'string' ? v : '';
}

function confidenceOf(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const v = (raw as { confidence?: unknown }).confidence;
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * 把网络错误的根因挖出来。
 *
 * undici 的 fetch 失败只抛一句 "fetch failed" —— 真正的原因(ECONNREFUSED、
 * DNS 解析失败、连接被重置)藏在 err.cause 里。不挖出来,error 里就只剩一句
 * 没有信息量的话:用户看了也不知道是地址写错了、DNS 不通,还是上游自己挂了。
 *
 * 根因拿不到就退回外层那句 message —— 不能因为挖根因失败就把原因本身丢掉。
 */
function describeNetworkError(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  if (!cause) return base;
  const causeMsg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  const code = (cause as { code?: unknown }).code;
  const codeText = typeof code === 'string' ? code : '';
  const parts = [base];
  if (causeMsg && causeMsg !== base) parts.push(causeMsg);
  // 原因消息里通常已经带着 code(「connect ECONNREFUSED 127.0.0.1:1234」),
  // 别把同一个词写两遍。
  if (codeText && !parts.some((p) => p.includes(codeText))) parts.push(codeText);
  return parts.filter(Boolean).join(': ');
}

/**
 * 把失败响应的主体丢掉,让这条连接干净收尾。
 *
 * 失败路径同样要收尾:响应体不读掉,这条连接就进不了 keep-alive 池,
 * 只能等 GC 回收 —— 失败攒下的死连接比成功路径还多。
 *
 * 收尾失败不能影响降级流程:这一跳已经失败了,不能因为「丢垃圾」再抛一次,
 * 把降级流程自己带崩。
 */
async function discardResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // 丢不掉就算了 —— 这一跳已经在降级,不能因为收尾把降级流程带崩
  }
}
