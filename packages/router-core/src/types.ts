/**
 * 共享类型:客户端与服务端都用这一份。
 *
 * 铁律:router-core 里不许出现任何 IO(不读文件、不发请求、不读环境变量)。
 * 纯逻辑才能被两端共用,才能被单测覆盖。
 */

/** 调度角色:决定用哪个模型池。这是硬规则,不受难度影响。 */
export type Role = 'commander' | 'batch' | 'escalate' | 'judge';

/** 模型档位:池内的价格与能力分层。 */
export type Tier = 'fast' | 'balanced' | 'flagship' | 'batch' | 'judge';

/** 难度分级。R0 不实现分级,R1 再用。 */
export type Difficulty = 'easy' | 'normal' | 'hard';

/**
 * 模型名即角色:客户端把角色编码进 model 字段,服务端按前缀解析。
 *
 * 不用自定义请求头,是因为 ProviderConfig 只有 id/apiKey/baseUrl/model 四个字段,
 * 加一个 header 字段要动 ProviderConfig 与所有适配器;而模型名本来就是自由字符串。
 */
export function parseRole(model: string): Role | null {
  switch (model) {
    case 'yueya/auto': return 'commander';
    case 'yueya/batch': return 'batch';
    case 'yueya/escalate': return 'escalate';
    case 'yueya/judge': return 'judge';
    default: return null;
  }
}

/**
 * 某个角色允许用哪些档位(**唯一真源**)。
 *
 * 「档位」是**能力档**,不是「用途」:一个 fast 档的模型,总指挥能用、
 * 批量也能用 —— 差别在于选型时**挑哪个**:规则兜底在同档位里挑最便宜的,
 * 而 AI 可以点名同档位里更贵的那个。
 *
 * - `commander`(总指挥):三档都可用,档位由**难度**决定 —— 简单任务用便宜的,
 *   难任务上旗舰。
 * - `batch`(批量):**恒定用 fast 档**。批量/子任务是「量大但不难」的活,
 *   难度再高也不该烧旗舰的钱 —— 那是钱的问题,不是能力的问题。
 * - `escalate`(升级):恒定用旗舰档。
 * - `judge`(验收):恒定用 balanced 档 —— 验收要的是「判断力够、别太贵」:
 *   拿旗舰去验收是浪费,拿 fast 档去验收是看不住。
 *
 * 这三个恒定角色都只允许一个档位 → 难度不参与选择
 * (见 decision.ts 的 tierForDifficulty)。
 */
export function tierAllowedFor(role: Role): Tier[] {
  switch (role) {
    case 'commander': return ['fast', 'balanced', 'flagship'];
    case 'batch': return ['fast'];
    case 'escalate': return ['flagship'];
    case 'judge': return ['balanced'];
  }
}

/**
 * 长上下文分档的一档。
 *
 * 官网按输入长度分档定价时用:输入 token 越多,单价越高。
 */
export interface PriceTier {
  /** 这一档的门槛:输入 token 数达到它就按这一档的价记 */
  minInputTokens: number;
  costIn: number;
  costOut: number;
  /**
   * 这一档的缓存命中价(每百万 token)。
   *
   * 分档时缓存价也跟着变(输入价翻倍,缓存价通常也翻倍)——
   * 所以缓存价要能跟着档走,不能只挂在模型上。
   */
  cacheReadIn?: number;
}

/** 一个可被调度的模型。 */
export interface ModelSpec {
  id: string;
  provider: string;
  /** 上游真正的 model id */
  model: string;
  tier: Tier;
  /** 输入单价(每百万 token),单位见 currency */
  costIn: number;
  /** 输出单价(每百万 token),单位见 currency */
  costOut: number;
  /**
   * 长上下文分档:输入 token 越长,单价可能越高。
   *
   * 例:MiniMax-M3 输入 ≤512k 是 ¥2.10/M,>512k 官网价翻倍:
   *   costIn/costOut = 2.1 / 8.4            (基础档,≤512k)
   *   priceTiers = [{ minInputTokens: 512001, costIn: 4.2, costOut: 16.8 }]
   *
   * 没有分档的模型就留空 —— 那一对单价对所有输入长度都成立。
   */
  priceTiers?: PriceTier[];
  /**
   * 缓存命中的输入单价(每百万 token),单位见 currency。
   *
   * 命中缓存的输入按这个价记 —— 按标准输入价记就是**多收用户的钱**。
   *
   * 没填 = 没核对过官网的缓存价:这时命中部分按当前档的输入价记,
   * 但 token 数照样落进账本(cache_read_tokens),将来补上价格能重算。
   */
  cacheReadIn?: number;
  /**
   * 优先服务的倍率(标准服务是 1)。
   *
   * 官网口径:MiniMax 的优先服务按标准价的 1.5 倍计费(调用时
   * `service_tier` 设为 priority)。
   *
   * **倍率只能由服务端定** —— 客户端能自报倍率就等于能自报少付钱。
   * 客户端只能选择「要不要优先服务」,倍率一律取模型表里这一份。
   */
  priorityMultiplier?: number;
  /**
   * 单价用的货币。
   *
   * 国内厂商(通义/智谱)官网价目用元,国际厂商用美元 —— 账本统一记美元,
   * 换算在 router-core 的 costOf 里做(见 CNY_PER_USD)。
   */
  currency: 'USD' | 'CNY';
  ctxWindow: number;
  supportsTools: boolean;
  /**
   * 一句属实的说明,给 AI 决策模型看。
   *
   * 只准写事实(擅长什么、上下文多大、支不支持工具),
   * 不准写营销词 —— AI 会照着它选模型。空串就当没有这一句。
   *
   * **不要在这里写具体价格**:价格有 costIn/costOut 与 currency 三处真源,
   * 在 desc 里再抄一遍就是两份真源,改了一处另一处就成了谎话。
   * (desc 会进决策载荷,写长了也是钱 —— 规格 §14.1。)
   */
  desc: string;
  /**
   * 上游用的是哪种 API 形态。
   *
   * 'openai'(默认)= OpenAI 兼容,请求原样转发;
   * 'anthropic' = Anthropic 原生 —— 请求形状、SSE 事件、鉴权头都不一样,
   * 路由器要翻译(见 apps/router/src/anthropic.ts)。
   */
  api?: 'openai' | 'anthropic';
  /**
   * 单价来源(官网价目页 URL + 抄录日期)。
   * 为空 = 单价未核对,成本显示「未定价」,不能当成 0 元卖。
   */
  source: string;
  /**
   * 单价的**口径说明**(可选)。
   *
   * 有些厂商的价不是一个数 —— 比如按「空闲/高峰时段」分档,
   * 表里只能记一档。记哪一档、另一档差多少,写在这里,
   * 界面要显示出来:金额是按这个口径算的,不是厂商的实收。
   *
   * 例:「空闲时段价,高峰时段翻倍」。
   */
  priceNote?: string;
  enabled: boolean;
}
/**
 * 钉住某个模型的模型名前缀。
 *
 * 形式:yueya/model/<模型表里的 id>
 */
export const PINNED_MODEL_PREFIX = 'yueya/model/';

/**
 * 解析「钉住的模型 id」;不是钉住形式就返回 null。
 *
 * 钉住形式只能带一个 id(不含斜杠):yueya/model/a/b 不是合法形式。
 */
export function parsePinnedModel(model: string): string | null {
  if (!model.startsWith(PINNED_MODEL_PREFIX)) return null;
  const id = model.slice(PINNED_MODEL_PREFIX.length);
  if (!id || id.includes('/')) return null;
  return id;
}

/**
 * 档位对应的角色标签 —— 钉住模型时账本要记「这笔钱花在什么档上」。
 *
 * 钉住的一跳没有角色可言(是客户端直接点的名),所以按档位推断:
 * 快档/批量档 → 批量;中档/旗舰档 → 总指挥;验收档 → 验收。
 *
 * ⚠ **这是有损映射,不是双射**:balanced 档被记成「总指挥」,而
 * `tierAllowedFor('judge')` 拿到的也是 balanced —— 也就是说
 * 「一个验收档模型被钉住时,账本里的角色记成总指挥」。
 * 角色→档位是硬规则(tierAllowedFor 是唯一真源),反向只能挑一个代表,
 * 所以这个损失是必然的 —— 别让下一个人以为它能一一还原。
 */
export function roleForTier(tier: Tier): Role {
  switch (tier) {
    case 'fast': return 'batch';
    case 'batch': return 'batch';
    case 'judge': return 'judge';
    case 'balanced': return 'commander';
    case 'flagship': return 'commander';
  }
}
