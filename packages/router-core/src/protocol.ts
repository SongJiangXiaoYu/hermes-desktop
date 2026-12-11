/**
 * 客户端与服务端之间的调度协议契约。
 *
 * 放在 router-core 里,因为两边都要用:
 * 服务端按它写响应头、塞元数据行;客户端按它读。
 * 头名或字段名只要有一边改了,另一边就静默失效 —— 所以只能有这一处。
 */

/** 调度元数据的响应头 */
export const ROUTER_HEADERS = {
  requestId: 'x-yueya-request-id',
  provider: 'x-yueya-provider',
  model: 'x-yueya-model',
  tier: 'x-yueya-tier',
  priced: 'x-yueya-priced',
  /**
   * 结论从哪来:'ai'(模型判的)、'rule_fallback'(规则兜底选的)
   * 或 'pinned'(客户端点名要这个模型,那一跳压根没有决策跳)。
   *
   * 降级必须如实告知 —— 客户端要靠它显示「这次不是 AI 判的」。
   */
  decisionSource: 'x-yueya-decision-source',
  /** 难度:easy / normal / hard */
  difficulty: 'x-yueya-difficulty',
  /** 决策那一跳耗时(毫秒) */
  decisionLatencyMs: 'x-yueya-decision-latency-ms',
  /**
   * 参数被丢弃的原因;没丢就是空串。
   *
   * 降级必须如实告知 —— 客户端要靠它显示「填了但没用上」。
   */
  decisionParamsReason: 'x-yueya-decision-params-reason'
} as const;

/** 流末尾那条元数据行里的顶层字段名 */
export const ROUTER_META_FIELD = 'xueya';

/**
 * 元数据行的字段清单:键 = 线上字段名,值 = 类型标记。
 *
 * 为什么要有这份运行时可见的清单:类型在编译期会消失,
 * 而「客户端读的字段名 == RouterMeta 的键集合」这条防漂移断言需要拿到键。
 *
 * 字段名只有这一处 —— 服务端按它写(satisfies RouterMeta),
 * 客户端按它读(Partial<RouterMeta>),测试按它比。
 * 在这里改名/加字段:服务端与客户端一起编译不过,而不是两边都编译通过、
 * 客户端静默读不到值(priced 变 false,界面把已定价的调用显示成「未定价」)。
 */
const META_FIELD_TYPES = {
  request_id: 'string',
  provider: 'string',
  model: 'string',
  tier: 'string',
  cost_usd: 'number',
  /** false = 单价还没核对官网,界面要显示「未定价」而不是 0 元 */
  priced: 'boolean',
  usage_estimated: 'boolean',
  /**
   * 这次判出来的难度:easy / normal / hard。
   *
   * **没有决策跳时是空串**(钉住的那一跳压根没判过难度)——
   * 空串是「没判」的事实,不是「数据丢了」。
   */
  difficulty: 'string',
  /**
   * 决策来源:ai = AI 判的;rule_fallback = 规则兜底(降级要如实告知);
   * pinned = 客户端点名要这个模型(那一跳没有决策跳)。
   */
  decision_source: 'string',
  /** 决策那一跳用的模型 id;那一跳没发出去时是空串 */
  decision_model: 'string',
  /** AI 点名的首选模型(被规则否决时也如实回传);没点名时是空串 */
  decision_preferred: 'string',
  /** AI 给的理由;规则兜底(没问过 AI)时是空串 */
  decision_reason: 'string',
  /**
   * AI 的把握,0~1。
   *
   * 两种「不是 AI 判的」要分清 —— 它们的 confidence 语义完全不同:
   *   - 压根没问过 AI(那一跳压根没发出去):0。
   *     那个 0 的意思是「没有把握值」,**不是**「AI 有 0% 把握」。
   *   - 问了 AI 但被规则否决:是 AI 原样给的那个数(可能是 0.9)。
   *     那是 AI 的真话,界面标「未采纳」,不能改写成 0。
   */
  decision_confidence: 'number',
  /** 决策那一跳耗时(毫秒) */
  decision_latency_ms: 'number',
  /**
   * 这一次的批量分工(JSON 数组字符串)。
   *
   * 约定:永远是字符串(没有分工就是 '[]')—— 客户端读它不用做类型判断。
   * 字段名只有这一处:服务端写、客户端读,两边改名会一起编译不过。
   */
  decision_workers: 'string',
  /**
   * 分工被丢弃的原因;没丢就是空串。
   *
   * **为什么要有它**:只有 decision_workers 的话,客户端读到 '[]' 时
   * 分不清「AI 本来就没给分工」与「AI 给了但被丢弃」——
   * 而丢弃是必须如实告知的一类降级(降级要如实体现)。
   *
   * 与 decision_workers 同一个命名空间(都是线上契约的 snake_case),
   * 字段名只有 META_FIELD_TYPES 这一处。
   */
  decision_workers_reason: 'string',
  /**
   * 参数被丢弃的原因;没丢就是空串。
   *
   * **为什么要有它**:决策填的参数里越界的那几项**被丢掉了**
   * (不会发给上游)—— 丢了必须如实告知(与 decision_workers_reason 同一口径)。
   * 没有它,客户端会说成「决策给的参数生效了」,实际是「填了但没用上」。
   *
   * 与 decision_workers 同一个命名空间(都是线上契约的 snake_case),
   * 字段名只有 META_FIELD_TYPES 这一处。
   */
  decision_params_reason: 'string'
} as const;

/** 类型标记 → TS 类型 */
type MetaFieldValue<T extends 'string' | 'number' | 'boolean'> =
  T extends 'string' ? string
  : T extends 'number' ? number
  : T extends 'boolean' ? boolean
  : never;

/** 元数据行的内容:字段与类型都从 META_FIELD_TYPES 推出来,不再手抄一遍。 */
export type RouterMeta = {
  [K in keyof typeof META_FIELD_TYPES]: MetaFieldValue<(typeof META_FIELD_TYPES)[K]>;
};

/** 元数据行的键集合(运行时可见):防漂移断言拿它跟客户端读的字段名比。 */
export const ROUTER_META_KEYS = Object.keys(META_FIELD_TYPES) as Array<keyof RouterMeta>;

/**
 * 调度服务认识的厂商 id。
 *
 * 模型表里每条模型的 provider 字段就是它;环境变量名也由它派生
 * (见 routerKeyEnv / routerBaseUrlEnv)。
 *
 * 放在这里是因为**两边都要用**:调度服务按它认模型与读环境变量,
 * 桌面端按它把用户凭据翻译成环境变量。两边各写一份字符串表,
 * 改了一边另一边就会静默失配(桌面端传了 key,调度服务那边读不到)。
 */
export const ROUTER_PROVIDERS = [
  'minimax',
  'deepseek',
  'kimi',
  'qwen',
  'zhipu',
  'openai',
  'google'
] as const;

export type RouterProvider = (typeof ROUTER_PROVIDERS)[number];

/**
 * 这个厂商的上游密钥环境变量名:形如 YUEYA_UPSTREAM_KEY_MINIMAX。
 *
 * 一把厂商一把 key,互不串味 —— 桌面端把用户自己的各家 key 映射进来就靠它。
 */
export function routerKeyEnv(provider: string): string {
  return 'YUEYA_UPSTREAM_KEY_' + provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/**
 * 这个厂商的上游端点环境变量名:形如 YUEYA_UPSTREAM_BASE_URL_DEEPSEEK。
 *
 * 配了它就用这个端点,没配就用模型表里的官方端点。
 */
export function routerBaseUrlEnv(provider: string): string {
  return 'YUEYA_UPSTREAM_BASE_URL_' + provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/**
 * 握手类型标记。
 *
 * 只有这一处 —— 调度服务打印它、桌面端核对它。两边各写一个字符串字面量,
 * 改了一边另一边就会静默地当成「不认识这个握手」,然后一直等一个永远不来的
 * 就绪通知。
 */
export const ROUTER_HANDSHAKE_TYPE = 'yueya-router-handshake';

/**
 * 调度服务启动时交给宿主进程(桌面应用)的握手信息。
 *
 * 走 stdout 首行 JSON —— 与 Core 启动握手同一套路。宿主进程 spawn 调度服务,
 * 读首行就拿到端口与令牌:不用人工复制粘贴令牌,也不用再开一个命令去签。
 *
 * 放 router-core 里,因为两端都要用:服务端按它打印,宿主按它读。
 */
export interface RouterHandshake {
  type: typeof ROUTER_HANDSHAKE_TYPE;
  /** 监听地址 */
  host: string;
  /** 实际监听的端口(端口传 0 时由系统分配,得回传真实值) */
  port: number;
  /** 本次自签发的令牌明文(库里只存摘要) */
  token: string;
  /** 账本文件路径 */
  db: string;
  /** 调度服务版本 */
  version: string;
}
