/**
 * apps/router 的常量真源。
 *
 * 全局约束:每个包维护自己的常量真源,不在业务代码里硬编码。
 * 账号状态尤其要集中 —— 鉴权(Task 5)要拿它判断「停用」,
 * 两处各写一个 'active' 字面量,改一处就有一处静默失效。
 */

/** 内测令牌前缀 */
export const TOKEN_PREFIX = 'yy_';

/** 账号状态:正常 */
export const ACCOUNT_STATUS_ACTIVE = 'active';

/** 账号状态:停用(设计规格里的状态取值只有这两种) */
export const ACCOUNT_STATUS_SUSPENDED = 'suspended';

/** 流水类型:一次上游调用的用量 */
export const LEDGER_KIND_USAGE = 'usage';

/** 服务名:健康检查与启动日志里用 */
export const ROUTER_SERVICE_NAME = 'yueya-router';

/** 调度服务版本。跟 workspace 各包一致;升版时要一起改这里。 */
export const ROUTER_VERSION = '0.1.2';

/**
 * 上游端点的环境变量名。
 *
 * 在**调用时**读,不在模块加载时读 —— 模块加载发生在测试设环境变量之前,
 * 加载时读会把测试打到真实上游去。
 */
export const UPSTREAM_BASE_URL_ENV = 'YUEYA_UPSTREAM_BASE_URL';

/**
 * 上游密钥的环境变量名(全局一把)。
 *
 * 单厂商自建部署用这个;多厂商时用下面的按 provider 前缀,一把一把分开。
 */
export const UPSTREAM_KEY_ENV = 'YUEYA_UPSTREAM_KEY';

/**
 * 本地模式账号的标签。
 *
 * 桌面端内嵌调度服务时靠它**复用同一个账号** —— 账本里只有一条账号,
 * 不会每启动一次就多一条;已用量也不会散在好几个账号里。
 */
export const LOCAL_ACCOUNT_LABEL = '本地桌面端';

/**
 * 本地模式账号的额度(美元)。
 *
 * 花的是用户自己的钱(用户自己的上游 key),这个额度只是「跑飞了」的兜底,
 * 不是商业限额 —— 真正的额度在托管调度服务那边管。
 * 所以给个大数:桌面端正常使用不该被额度拦下来。
 */
export const LOCAL_ACCOUNT_QUOTA_USD = 10000;

/**
 * 主厂商:全局那把 key 归它。
 *
 * 单厂商自建部署就是「一把 key 打天下」,所以全局 key 保留。
 * 但多厂商池子里,全局 key 要是对所有厂商都生效,那些没配 key 的厂商的模型
 * 也会被当成可用 —— AI 点名它,用户拿到的就是 401。所以全局 key 只给主厂商。
 */
export const DEFAULT_UPSTREAM_PROVIDER = 'minimax';

/**
 * 默认上游端点(MiniMax 官方 OpenAI 兼容端点,到 /v1 这一层)。
 *
 * 环境变量没设时用它。只在这一处写 —— 模型表里的 baseUrl 字段引用它,
 * 不在业务代码里再抄一遍。
 */
export const DEFAULT_UPSTREAM_BASE_URL = 'https://api.minimax.cn/v1';

/**
 * 流水类型:一次决策调用的用量(与执行那一跳分开列明)。
 *
 * 决策那一跳是真实的上游调用 —— 它有自己的 token 和钱。
 * 混进执行那一跳里,账本就看不出「选型花了多少」,也说不清一笔钱花在哪一跳。
 */
export const LEDGER_KIND_DECISION = 'decision';

/**
 * 流水类型:一次**答案验收**的用量。
 *
 * 验收也是一次真实的上游调用 —— 它花 token、它花钱,
 * 所以它自己一行、自己一份金额,不能藏在执行那一行里
 * (藏在里面就看不出「这一轮里模型调用花了几次」)。
 */
export const LEDGER_KIND_VERIFICATION = 'verification';

/**
 * 上游熔断:连续失败几次就熔断,熔断后冷却多久才恢复流量。
 *
 * 2 次:一次网络抖动不该让一家厂商被拉黑,两次连不上就是它真出问题了。
 * 30 秒:够躲开一次上游的小故障,又不至于让用户等太久。
 */
export const BREAKER_THRESHOLD = 2;
export const BREAKER_COOLDOWN_MS = 30_000;

/**
 * 熔断的「跳」:决策跳与执行跳分开记。
 *
 * 分开是因为这两跳是两种请求形态(非流式 JSON vs 流式 SSE),
 * 合成一个计数会出两种错:
 *   - 决策跳成功把执行跳的连续失败洗掉 → 坏掉的执行路径永远熔断不了;
 *   - 决策跳连续超时把整家拉黑 → 连能正常出答案的那家也用不了了。
 */
export const BREAKER_SCOPE_DECISION = 'decision';
export const BREAKER_SCOPE_EXECUTION = 'execution';

export type BreakerScope = typeof BREAKER_SCOPE_DECISION | typeof BREAKER_SCOPE_EXECUTION;

/**
 * 计费模式。
 *
 * 'local'  —— 用户自己的上游 key(桌面端内嵌、自建部署)。花的钱是用户自己的,
 *             决策开销也**照实计入额度**:它是防跑飞的真实消耗,
 *             额度少算它,用户以为没花那么多,其实已经花了。
 * 'hosted' —— 运营方出上游钱。决策开销由服务方承担,**不计入用户的账**。
 *
 * 拍板见规格 §14.1.3。
 */
export const BILLING_MODE_LOCAL = 'local';
export const BILLING_MODE_HOSTED = 'hosted';
export const DEFAULT_BILLING_MODE = BILLING_MODE_LOCAL;

/**
 * 流水类型的取值集合 —— 账本与 requests 表共用这一套词。
 *
 * 用 typeof 取常量:这两个字面量只有 constants.ts 里说了算,
 * 别处再写一遍 'usage' / 'decision' 就是第二份口径。
 */
export type LedgerKind =
  | typeof LEDGER_KIND_USAGE
  | typeof LEDGER_KIND_DECISION
  | typeof LEDGER_KIND_VERIFICATION;

/**
 * 决策那一跳的超时上限(毫秒)。独立预算,不与余额/用量查询共享。
 *
 * 3 秒:决策只是「读一遍任务、点个名」,不该拖慢用户等回复。
 * 超了就退回规则选型 —— 慢一拍比选得差一点更糟。
 */
export const DECISION_TIMEOUT_MS = 3000;

/**
 * 客户端没给 max_tokens 时,按这个上限估「最坏能花多少」。
 *
 * 1024:一次正常对话的输出通常远小于它;按上限预扣是宁可多冻结一点
 * (结算时退差退回去),也不能少冻结 —— 少冻结就是并发超支的口子。
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

/**
 * 充值入口的环境变量名(可选)。
 *
 * 设了就给用户一个能点的入口,没设就让用户回客户端充值 ——
 * 两种都要有:绝不把「余额不足」弹成一句「请求失败」,
 * 那等于把「现在该干什么」藏起来。
 */
export const RECHARGE_URL_ENV = 'YUEYA_RECHARGE_URL';

/**
 * 决策那一跳没发出去时,账本里那一行用的**占位模型名**。
 *
 * 它不是一个真实模型 —— 只是「那一跳压根没发」的占位
 * (没有上游密钥时,发过去也注定 401,那一跳直接跳过)。
 * 不拿执行模型的名字冒充决策模型:那会让账本看起来像「决策用的是执行模型」,
 * 而事实是「压根没问过 AI」。
 *
 * 为什么要给它一个常量:单价表里查不到这个名字,isModelPriced 会返回 false。
 * 如果把它算进「这个账号用过的模型」,整个账户的余额会被标成「未定价」——
 * 而同一账户的真实调用其实是已定价的,余额那个数是按官网价算出来的。
 * 所以余额口径要能把它区分出来(见 models.ts 的 isPlaceholderModelName)。
 */
export const DECISION_MODEL_UNAVAILABLE = 'decision-model-unavailable';
