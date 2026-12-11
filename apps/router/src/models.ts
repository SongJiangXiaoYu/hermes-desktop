import {
  CNY_PER_USD,
  isPriced,
  routerBaseUrlEnv,
  routerKeyEnv,
  tierAllowedFor,
  type DecisionCandidate,
  type ModelSpec,
  type Role,
  type Tier
} from '@hermes/router-core';
import {
  DECISION_MODEL_UNAVAILABLE,
  DEFAULT_UPSTREAM_BASE_URL,
  DEFAULT_UPSTREAM_PROVIDER,
  UPSTREAM_BASE_URL_ENV,
  UPSTREAM_KEY_ENV
} from './constants.js';
import { breakers } from './breaker.js';
import { BREAKER_SCOPE_DECISION, BREAKER_SCOPE_EXECUTION, type BreakerScope } from './constants.js';
import { grayAllowsFor, isPolicyListed } from './policy.js';
import { managedKey } from './keyring.js';

export interface RouterModelSpec extends ModelSpec {
  /** 上游 OpenAI 兼容端点,到 /v1 这一层,不含 /chat/completions */
  baseUrl: string;
}

/**
 * 模型池。
 *
 * 每一条都必须属实:
 * - model 是上游真的认的 model id(拼错 = 404);
 * - baseUrl 是该家的 OpenAI 兼容端点(到 /v1 这一层);
 * - costIn/costOut 跟 source 一起看:source 为空 = 单价没核对过官网,
 *   界面显示「未定价」,绝不当 0 元卖。**查不到就留空,不编数字。**
 *
 * 2026-11-23 的核对结果:
 * - MiniMax —— 国内站价目(元),含长上下文分档(>512k 翻倍)、缓存读取价、优先服务 1.5 倍;
 * - 智谱 —— 官方定价页(元),含缓存命中价;
 * - Kimi —— 官方定价页(元),含缓存命中价(数值经官方文档正文与第三方转录交叉核对);
 * - 通义 —— 百炼价目(元);缓存命中价取自千问平台价目;
 * - DeepSeek —— 官方价目已核对(美元;**按空闲/高峰时段分档**,不是上下文长度),
 *   含缓存命中价;证据见 docs/router/pricing/deepseek-2026-11-23.md;
 * - Anthropic —— 三个型号官方**全部已退役**,在第一方 API 上调会报错 → 全部停用;
 *   适配层保留(它是对的,只是这几个型号下线了);
 * - OpenAI、Google —— 官方价目页没抓到(Cloudflare 挡了 / 域名超时),单价留空。
 *   模型 id 用的是确定存在的那几款,单价未知不影响调用,只影响金额显示。
 *
 * baseUrl 是默认端点(生产用)。测试时用 YUEYA_UPSTREAM_BASE_URL 指向本机假上游 ——
 * 读取时机在 upstreamBaseUrl() 里,是调用时而不是模块加载时,否则测试会打到真实上游。
 */
export const ROUTER_MODELS: RouterModelSpec[] = [
  // ── MiniMax(官网价目用元,取国内站 platform.minimax.cn 的现行价) ────────
  {
    id: 'minimax-m31-flash',
    provider: 'minimax',
    model: 'MiniMax-M3.1-Flash',
    tier: 'fast',
    costIn: 1.0,
    costOut: 4.0,
    // 缓存命中价:命中缓存的输入按这个价记,按标准输入价记就是多收用户的钱。
    cacheReadIn: 0.1,
    currency: 'CNY',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '速度快、价格低,上下文 1M,适合简单与中等任务',
    source:
      'https://platform.minimax.cn/docs/guides/pricing (抄录于 2026-11-23;输入 ¥1.00、输出 ¥4.00、缓存读取 ¥0.10 每百万 tokens)',
    enabled: true,
    baseUrl: DEFAULT_UPSTREAM_BASE_URL
  },
  {
    id: 'minimax-m3',
    provider: 'minimax',
    model: 'MiniMax-M3',
    tier: 'flagship',
    costIn: 2.1,
    costOut: 8.4,
    cacheReadIn: 0.42,
    currency: 'CNY',
    // 输入 >512k 官网价翻倍(缓存价同翻)。
    priceTiers: [
      { minInputTokens: 512001, costIn: 4.2, costOut: 16.8, cacheReadIn: 0.84 }
    ],
    // 优先服务:官网口径是标准价的 1.5 倍(调用时 service_tier 设为 priority)。
    priorityMultiplier: 1.5,
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    source:
      'https://platform.minimax.cn/docs/guides/pricing (抄录于 2026-11-23;输入 ≤512k:¥2.10/¥8.40/缓存 ¥0.42,>512k:¥4.20/¥16.80/缓存 ¥0.84;优先服务按标准价 1.5 倍)',
    enabled: true,
    baseUrl: DEFAULT_UPSTREAM_BASE_URL
  },

  // ── DeepSeek(官网价目已核对,2026-11-23)──────────────────────────────
  //
  // 官方文档明确写着:现在该用 deepseek-flash 这个 model name,
  // deepseek-v4-flash 是已退役的旧名;另有 deepseek-v4-pro。
  //
  // **DeepSeek 的价目按「时段」分档(空闲/高峰),不是按上下文长度分档** ——
  // 它跟 priceTiers(输入 token 越长越贵)是两套机制,不能混用。
  // 这里填**空闲时段**价(厂商定价页上的基准档,覆盖约七成时间);
  // 高峰时段(北京时间工作日 9:00-12:00、14:00-18:00)实收是下面这个数的两倍,
  // 托管模式按这个价记账会少记一半 —— 这是已知的近似,证据见
  // docs/router/pricing/deepseek-2026-11-23.md。
  {
    id: 'deepseek-flash',
    provider: 'deepseek',
    model: 'deepseek-flash',
    tier: 'fast',
    costIn: 0.15,
    costOut: 0.6,
    cacheReadIn: 0.003,
    currency: 'USD',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '速度快、价格低,上下文 1M,适合简单与中等任务',
    priceNote: '空闲时段价,高峰时段翻倍',
    source:
      'https://api-docs.deepseek.com/quick_start/pricing (抄录于 2026-11-23;空闲时段 输入 $0.15、输出 $0.60、缓存命中 $0.003 每百万 tokens;高峰时段翻倍)',
    enabled: true,
    baseUrl: 'https://api.deepseek.com'
  },
  {
    id: 'deepseek-v4-pro',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    tier: 'flagship',
    costIn: 0.66,
    costOut: 1.98,
    cacheReadIn: 0.022,
    currency: 'USD',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    priceNote: '空闲时段价,高峰时段翻倍',
    source:
      'https://api-docs.deepseek.com/quick_start/pricing (抄录于 2026-11-23;空闲时段 输入 $0.66、输出 $1.98、缓存命中 $0.022 每百万 tokens;高峰时段翻倍)',
    enabled: true,
    baseUrl: 'https://api.deepseek.com'
  },

  // ── Kimi(官网价目用元;K3 系列 1,048,576 上下文,缓存按 TTL 计费) ───────
  {
    id: 'kimi-k3',
    provider: 'kimi',
    model: 'kimi-k3',
    tier: 'balanced',
    costIn: 20,
    costOut: 100,
    // 缓存命中的输入按这个价记(命中部分不再重复收缓存写入费)。
    cacheReadIn: 2,
    currency: 'CNY',
    ctxWindow: 1048576,
    supportsTools: true,
    desc: '通用档,上下文 1M,适合中等任务',
    source:
      'https://platform.kimi.com/docs/pricing/chat (抄录于 2026-11-23;输入 ¥20.00、输出 ¥100.00、缓存命中 ¥2.00 每百万 tokens。该页价目表为前端渲染,数值与官方文档正文及第三方转录交叉核对)',
    enabled: true,
    baseUrl: 'https://api.moonshot.cn/v1'
  },
  {
    id: 'kimi-k3.1-pro',
    provider: 'kimi',
    model: 'kimi-k3.1-pro',
    tier: 'flagship',
    costIn: 13,
    costOut: 68,
    cacheReadIn: 1.3,
    currency: 'CNY',
    ctxWindow: 1048576,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    source:
      'https://platform.qianwenai.com/pricing/api (抄录于 2026-11-23;输入 ¥13.00、输出 ¥68.00、缓存命中 ¥1.30 每百万 tokens,与 Kimi 官方定价页一致)',
    enabled: true,
    baseUrl: 'https://api.moonshot.cn/v1'
  },

  // ── 通义千问(官网价目用元) ────────────────────────────────────────────
  {
    id: 'qwen-flash',
    provider: 'qwen',
    model: 'qwen-flash',
    tier: 'fast',
    costIn: 0.15,
    costOut: 1.5,
    currency: 'CNY',
    ctxWindow: 128000,
    supportsTools: true,
    desc: '速度快、价格低,适合简单与中等任务',
    source:
      'https://help.aliyun.com/zh/model-studio/model-pricing (抄录于 2026-11-23;0<Token≤128K 档)',
    enabled: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  },
  {
    id: 'qwen-plus',
    provider: 'qwen',
    model: 'qwen-plus',
    tier: 'balanced',
    costIn: 0.8,
    costOut: 2,
    currency: 'CNY',
    ctxWindow: 128000,
    supportsTools: true,
    desc: '通用档,能力与成本平衡,适合中等任务',
    source:
      'https://help.aliyun.com/zh/model-studio/model-pricing (抄录于 2026-11-23;0<Token≤128K 档)',
    enabled: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  },
  {
    id: 'qwen3.8-max',
    provider: 'qwen',
    model: 'qwen3.8-max',
    tier: 'flagship',
    costIn: 12,
    costOut: 36,
    cacheReadIn: 1.5,
    currency: 'CNY',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    source:
      'https://help.aliyun.com/zh/model-studio/model-pricing + https://platform.qianwenai.com/pricing/api (抄录于 2026-11-23;输入 ¥12、输出 ¥36、缓存命中 ¥1.5 每百万 tokens,0<Token≤1M 档;缓存命中价取自千问平台价目)',
    enabled: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  },

  // ── 智谱 GLM(官网价目用元;计费式 = 未命中缓存的输入 + 缓存命中 + 输出) ──
  {
    id: 'glm-4.7-flash',
    provider: 'zhipu',
    model: 'glm-4.7-flash',
    tier: 'fast',
    costIn: 0,
    costOut: 0,
    // 官方标注缓存命中也免费 —— 真免费,不是未定价(source 非空)。
    cacheReadIn: 0,
    currency: 'CNY',
    ctxWindow: 200000,
    supportsTools: true,
    desc: '官方标注输入输出与缓存命中均免费,适合简单任务',
    source:
      'https://docs.bigmodel.cn/cn/guide/start/pricing (抄录于 2026-11-23;官方标注输入、输出、缓存命中均免费;缓存存储限时免费)',
    enabled: true,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4'
  },
  {
    id: 'glm-5.3-flash',
    provider: 'zhipu',
    model: 'glm-5.3-flash',
    tier: 'balanced',
    costIn: 0.8,
    costOut: 2.8,
    cacheReadIn: 0.23,
    currency: 'CNY',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '原生多模态,上下文 1M,适合中等任务',
    source:
      'https://docs.bigmodel.cn/cn/guide/start/pricing (抄录于 2026-11-23;输入 ¥0.8、输出 ¥2.8、缓存命中 ¥0.23 每百万 tokens;缓存存储限时免费)',
    enabled: true,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4'
  },
  {
    id: 'glm-5.3',
    provider: 'zhipu',
    model: 'glm-5.3',
    tier: 'flagship',
    costIn: 8,
    costOut: 28,
    cacheReadIn: 2,
    currency: 'CNY',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    source:
      'https://docs.bigmodel.cn/cn/guide/start/pricing (抄录于 2026-11-23;输入 ¥8、输出 ¥28、缓存命中 ¥2 每百万 tokens;缓存存储限时免费)',
    enabled: true,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4'
  },

  // ── Anthropic(原生 API,不是 OpenAI 兼容)──────────────────────────────
  //
  // api: 'anthropic' —— 那一档走适配层翻译(请求形状/事件/鉴权头都不同)。
  //
  // **原先那三个型号官方全部已退役(2026-11-23 核对)**:在第一方 API 上调它们
  // 会直接报错。留着可选 = 让 AI 点一个必然失败的模型 → 全部停用,条目保留在下面。
  //
  // 现在这一档放的是**官方在售**的型号(2026-11-24 取价,证据逐条抄在
  // docs/router/pricing/anthropic-2026-11-23.md)。
  {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    tier: 'fast',
    // 官方只对 Haiku 5.5 做了长上下文分档:≤100k 与 >100k 两档,
    // 其余 1M 窗口的型号都按标准价(官方原文:4.6 代及以后除 Haiku 5.5 外
    // 都含完整 1M 窗口且不涨价)。
    costIn: 0.1,
    costOut: 0.5,
    cacheReadIn: 0.01,
    priceTiers: [
      { minInputTokens: 100001, costIn: 0.5, costOut: 2.5, cacheReadIn: 0.05 }
    ],
    currency: 'USD',
    api: 'anthropic',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '速度快、价格低,上下文 1M,适合简单与中等任务',
    source:
      'https://platform.claude.com/docs/en/about-claude/pricing (抄录于 2026-11-24;输入 $0.10、输出 $0.50、缓存命中 $0.01 每百万 tokens;输入超过 100k 后按 $0.50/$2.50/$0.05 计)',
    enabled: true,
    baseUrl: 'https://api.anthropic.com/v1'
  },
  {
    id: 'claude-sonnet-5-5',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    tier: 'balanced',
    costIn: 2,
    costOut: 10,
    cacheReadIn: 0.1,
    currency: 'USD',
    api: 'anthropic',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '通用档,上下文 1M,适合中等任务',
    source:
      'https://platform.claude.com/docs/en/about-claude/pricing (抄录于 2026-11-24;输入 $2、输出 $10、缓存命中 $0.10 每百万 tokens)',
    enabled: true,
    baseUrl: 'https://api.anthropic.com/v1'
  },
  {
    id: 'claude-opus-5-5',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    tier: 'flagship',
    costIn: 4,
    costOut: 20,
    cacheReadIn: 0.2,
    currency: 'USD',
    api: 'anthropic',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    source:
      'https://platform.claude.com/docs/en/about-claude/pricing (抄录于 2026-11-24;输入 $4、输出 $20、缓存命中 $0.20 每百万 tokens)',
    enabled: true,
    baseUrl: 'https://api.anthropic.com/v1'
  },
  // ── 官方已退役的 Anthropic 型号(保留条目、标停用)──────────────────────
  {
    id: 'claude-sonnet-4',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    tier: 'flagship',
    // 官方定价表上这一行还在(输入 $3、输出 $15、缓存命中 $0.30),
    // 行尾标着「retired, except on ... Google Cloud and Bedrock」。
    // 停用的型号价格也是真的 —— 留着不亏。
    costIn: 3,
    costOut: 15,
    cacheReadIn: 0.3,
    currency: 'USD',
    api: 'anthropic',
    ctxWindow: 200000,
    supportsTools: true,
    desc: '通用强档,上下文 200K,适合复杂任务',
    source:
      'https://platform.claude.com/docs/en/about-claude/pricing (抄录于 2026-11-23;输入 $3、输出 $15、缓存命中 $0.30 每百万 tokens。该型号官方已退役:2026-04-14 退役、2026-06-15 停用,故 enabled=false)',
    enabled: false,
    baseUrl: 'https://api.anthropic.com/v1'
  },
  {
    id: 'claude-3-7-sonnet',
    provider: 'anthropic',
    model: 'claude-3-7-sonnet-latest',
    tier: 'balanced',
    // 官方定价表上**没有这一行** → 未定价(不是 0 元)。
    costIn: 0,
    costOut: 0,
    currency: 'USD',
    api: 'anthropic',
    ctxWindow: 200000,
    supportsTools: true,
    desc: '通用档,上下文 200K,适合中等任务',
    source: '',
    // 官方已退役:2025-10-28 退役、2026-02-19 停用(第一方 API 请求会报错)。
    enabled: false,
    baseUrl: 'https://api.anthropic.com/v1'
  },
  {
    id: 'claude-3-5-haiku',
    provider: 'anthropic',
    model: 'claude-3-5-haiku-latest',
    tier: 'fast',
    // 官方定价表上**没有这一行** → 未定价(不是 0 元)。
    costIn: 0,
    costOut: 0,
    currency: 'USD',
    api: 'anthropic',
    ctxWindow: 200000,
    supportsTools: true,
    desc: '速度快、价格低,上下文 200K,适合简单与中等任务',
    source: '',
    // 官方已退役:2025-12-19 退役、2026-02-19 停用(第一方 API 请求会报错)。
    enabled: false,
    baseUrl: 'https://api.anthropic.com/v1'
  },

  // ── OpenAI(单价未核对:官方价目页被 Cloudflare 挡了) ───────────────────
  {
    id: 'gpt-5-mini',
    provider: 'openai',
    model: 'gpt-5-mini',
    tier: 'fast',
    costIn: 0,
    costOut: 0,
    currency: 'USD',
    ctxWindow: 400000,
    supportsTools: true,
    desc: '速度快、价格低,适合简单与中等任务',
    source: '',
    enabled: true,
    baseUrl: 'https://api.openai.com/v1'
  },
  {
    id: 'gpt-5',
    provider: 'openai',
    model: 'gpt-5',
    tier: 'flagship',
    costIn: 0,
    costOut: 0,
    currency: 'USD',
    ctxWindow: 400000,
    supportsTools: true,
    desc: '旗舰档,适合复杂任务',
    source: '',
    enabled: true,
    baseUrl: 'https://api.openai.com/v1'
  },

  // ── Google Gemini(走 OpenAI 兼容端点;单价未核对) ──────────────────────
  {
    id: 'gemini-2.5-flash',
    provider: 'google',
    model: 'gemini-2.5-flash',
    tier: 'fast',
    costIn: 0,
    costOut: 0,
    currency: 'USD',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '速度快、价格低,上下文 1M,适合简单与中等任务',
    source: '',
    enabled: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai'
  },
  {
    id: 'gemini-2.5-pro',
    provider: 'google',
    model: 'gemini-2.5-pro',
    tier: 'flagship',
    costIn: 0,
    costOut: 0,
    currency: 'USD',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: '旗舰档,上下文 1M,适合复杂任务',
    source: '',
    enabled: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai'
  }
];

/**
 * 这个 provider 的上游密钥。
 *
 * **平台托管的密钥优先**:平台在控制台里换过的那把才是当前那把 ——
 * 换完还要人去改环境变量、再重启服务,那不叫平台。
 *
 * 托管没有(自建部署)时退回环境变量:先找按 provider 分的
 * (YUEYA_UPSTREAM_KEY_MINIMAX),没有再退回全局的(YUEYA_UPSTREAM_KEY)——
 * 全局那个是单厂商自建部署的用法,保留它。
 *
 * 明文只在进程内解封使用:不写日志、不返回给调用方。
 */
export function upstreamKey(provider: string): string {
  const managed = managedKey(provider);
  if (managed !== '') return managed;
  const per = process.env[routerKeyEnv(provider)];
  if (per !== undefined && per.trim() !== '') return per.trim();
  // 全局那把只归主厂商 —— 见 DEFAULT_UPSTREAM_PROVIDER 的说明。
  if (provider === DEFAULT_UPSTREAM_PROVIDER) return process.env[UPSTREAM_KEY_ENV] ?? '';
  return '';
}

/** 这个 provider 配了密钥没有。 */
export function hasProviderKey(provider: string): boolean {
  return upstreamKey(provider) !== '';
}

/**
 * 上游端点。
 *
 * 全局覆盖(YUEYA_UPSTREAM_BASE_URL)优先 —— 测试与自建端点用它。
 * 再是按 provider 的覆盖,最后落到模型表里的官方端点。
 */
export function upstreamBaseUrl(spec: RouterModelSpec): string {
  const global = process.env[UPSTREAM_BASE_URL_ENV];
  if (global && global.trim() !== '') return global;
  const per = process.env[routerBaseUrlEnv(spec.provider)];
  if (per && per.trim() !== '') return per;
  return spec.baseUrl;
}

/**
 * 某一跳的「当前可用」模型池。
 *
 * 池子只放**调得通**的模型:AI 点名一个没有密钥的模型,用户拿到的就是 401。
 * 宁可候选少,也不能让 AI 挑一个用不了的。
 *
 * **熔断中的厂商也排除在外**:某家连着挂了两次,它现在正在冷却 ——
 * 让 AI 点它、让规则兜底挑它,都是让用户白等一次必然失败的调用。
 * 冷却期满后它会自动回到池里(下一个真实请求当探针),不另发探活请求。
 *
 * 决策跳与执行跳分开取池(各自的熔断状态互不相干):
 * 决策那一跳成功会把失败计数清零 —— 共用一个计数的话,
 * 「决策跳通、执行跳断」的情况永远攒不够阈值,坏掉的执行路径熔断不了。
 */
function poolFor(scope: BreakerScope): RouterModelSpec[] {
  return ROUTER_MODELS.filter(
    (m) =>
      m.enabled &&
      hasProviderKey(m.provider) &&
      !breakers.isBlocked(scope, m.provider) &&
      // 平台把它下架了 → 不进候选池:决策、规则兜底、AI 点名都选不到它。
      isPolicyListed(m.id)
  );
}

/**
 * 执行跳可用的模型 —— AI 的候选池与规则兜底都从这里挑。
 */
export function availableModels(): RouterModelSpec[] {
  return poolFor(BREAKER_SCOPE_EXECUTION);
}

/**
 * 决策跳可用的模型。
 *
 * 与执行跳分开:决策模型是「拿来问一句」的便宜模型,
 * 它那一跳不通不代表这家的执行模型也不通(反过来也一样)。
 */
export function decisionPoolModels(): RouterModelSpec[] {
  return poolFor(BREAKER_SCOPE_DECISION);
}

/**
 * 配了密钥、且有**启用**模型的厂商。
 *
 * 用于「这家现在能不能进候选池」这类判断。
 */
export function keyedProviders(): string[] {
  const out: string[] = [];
  for (const m of ROUTER_MODELS) {
    if (!m.enabled) continue;
    if (!hasProviderKey(m.provider)) continue;
    if (!out.includes(m.provider)) out.push(m.provider);
  }
  return out;
}

/**
 * 配了密钥的厂商(**不论型号有没有被停用**)。
 *
 * 为什么要有这一个:「没配密钥」与「配了密钥但型号全被停用」是两件事,
 * 说成同一句就是**假话** —— 用户会去改一个根本没坏的设置。
 * 官方把型号全部退役之后(见 docs/router/pricing/anthropic-2026-11-23.md),
 * 配了 Anthropic 密钥的用户拿到的会是「没配密钥」—— 那不对。
 */
export function configuredProviders(): string[] {
  const out: string[] = [];
  for (const m of ROUTER_MODELS) {
    if (!hasProviderKey(m.provider)) continue;
    if (!out.includes(m.provider)) out.push(m.provider);
  }
  return out;
}

/**
 * 正处在熔断冷却期里的厂商(有密钥、但端点连着挂了)。
 *
 * 只算「冷却中」这一种 —— 半开(冷却已过、等探针)不算:
 * 那家已经恢复,只是还没被探针证实。
 */
export function coolingProviders(scope: BreakerScope): string[] {
  return keyedProviders().filter((p) => breakers.isCooling(scope, p));
}

/**
 * 已配密钥的厂商是不是**全**在冷却中。
 *
 * 「一个都没配」和「都配了但全在冷却」是两回事:
 * 前者要用户去配密钥,后者只要等冷却期结束 —— 文案必须分开说,
 * 否则用户会去改一个根本没坏的设置。
 */
export function allProvidersCooling(scope: BreakerScope): boolean {
  const keyed = keyedProviders();
  return keyed.length > 0 && keyed.every((p) => breakers.isCooling(scope, p));
}

/**
 * 某角色能用的候选模型(AI 只能从这里挑)。
 *
 * 池的边界由 tierAllowedFor 决定(唯一真源),这里只是把它投影成候选清单。
 */
export function candidatesFor(role: Role): RouterModelSpec[] {
  const allowed = tierAllowedFor(role);
  return availableModels().filter((m) => allowed.includes(m.tier));
}

/**
 * 上游模型名 → 模型表里的 id。
 *
 * 界面要做「AI 原本想用 vs 实际用了」的对比,两边得是同一个 id 体系:
 * 元数据行里的 decision_model / decision_preferred 是 id,而 model 是
 * 上游模型名(MiniMax-M3.1-Flash)。直接比永远不相等。
 *
 * 查不到就返回空串 —— 不猜。
 */
export function modelIdFor(provider: string, model: string): string {
  const hit = ROUTER_MODELS.find((m) => m.provider === provider && m.model === model);
  return hit ? hit.id : '';
}

/**
 * 按 id 找模型条目。
 *
 * **平台下架的模型查不到** —— 与「型号被停用」一样处理:
 * 客户端钉住它时按「模型不存在」报错(见 chat.ts 的钉住分支),
 * 错误文案与状态码走 router-core/pinned-errors 那份真源,客户端的匹配器才不会失配。
 */
export function modelById(id: string): RouterModelSpec | null {
  return ROUTER_MODELS.find((m) => m.enabled && m.id === id && isPolicyListed(m.id)) ?? null;
}

/**
 * 按档位找模型条目(同档位多家时取**最便宜**的那个)。
 *
 * 同档位就是「能力相当」—— 规则兜底没有 AI 那样挑模型的能力,
 * 那就在同档位里挑最便宜的:省 token 是明确的产品要求。
 *
 * (AI 那一路不受这条限制:它可以在同档位里点名更贵的型号 ——
 *  档位约束的是「能力档」,不是「具体哪个型号」。)
 *
 * 同样只看**调得通**的 —— 规则兜底也不能挑一个没密钥的模型。
 */
export function modelByTier(tier: Tier, accountId = ''): RouterModelSpec | null {
  const same = availableModels().filter((m) => m.tier === tier);
  // 灰度:平台按账号稳定分桶放量,不在本账号灰度内的模型这一跳不给他用。
  // 没有账号(空串)就不过滤 —— 没有分桶对象,按灰度过滤等于把池子清空。
  const allowed = accountId ? same.filter((m) => grayAllowsFor(m.id, accountId)) : same;
  if (allowed.length === 0) return null;
  // 跨币种比价必须先折成美元(见 priceRank)。
  const sorted = [...allowed].sort((a, b) => priceRank(a) - priceRank(b));
  return sorted[0] ?? null;
}

/**
 * 在给定的几个档位里,挑一个**最便宜**的可用模型(按顺序取第一个有的)。
 *
 * 给「验收」这类配角用:它要的是「够用且便宜」,不是「最强」。
 * 拿旗舰去验收是浪费 —— 验收的结论对不对,主要取决于提问清不清楚,
 * 不取决于模型多贵。
 */
export function modelForTier(
  tiers: readonly Tier[],
  accountId = ''
): RouterModelSpec | null {
  for (const tier of tiers) {
    const hit = modelByTier(tier, accountId);
    if (hit) return hit;
  }
  return null;
}

/**
 * 灰度判定之后的结果。
 *
 * excluded 与 substituted 分开:「这个模型被灰度挡住了」与
 * 「已经换成同档位的另一个模型」是两件事 —— 前者要告诉运营方
 * 灰度起作用了,后者要告诉用户他实际用的是哪个。
 */
export interface GrayResolution {
  /** 实际要用的模型;null = 灰度内没有可用模型 */
  spec: RouterModelSpec | null;
  /** 原来选中的模型不在本账号的灰度里 */
  excluded: boolean;
  /** 换成了同档位的另一个模型 */
  substituted: boolean;
  /** 原来选中的模型 id */
  originalId: string;
}

/**
 * 灰度:选中的模型不在本账号的灰度内 → 换同档位里命中最便宜的可用模型。
 *
 * 换不到就返回 spec = null —— 调用方据此回 503 并说清原因。
 * 换的时候只在**同档位**里换:档位是「能力相当」的意思,
 * 拿便宜档顶旗舰档会把难活做砸,拿旗舰档顶便宜档是白花钱。
 *
 * 替代模型自己也要在这个账号的灰度内 —— 否则换了个等于没换。
 */
export function resolveGrayFallback(
  spec: RouterModelSpec,
  accountId: string
): GrayResolution {
  if (grayAllowsFor(spec.id, accountId)) {
    return { spec, excluded: false, substituted: false, originalId: spec.id };
  }
  const alt = modelByTier(spec.tier, accountId);
  if (!alt) {
    return { spec: null, excluded: true, substituted: false, originalId: spec.id };
  }
  return { spec: alt, excluded: true, substituted: true, originalId: spec.id };
}

/**
 * 折成美元后的「输入+输出单价之和」,用来**跨币种**比价。
 *
 * 必须先折:拿「¥0.8/M tokens」和「$0.15/M tokens」直接比大小,
 * 会把人民币的模型当成比美元的贵好几倍,决策模型就被挑到贵的那家去了。
 */
function priceRank(spec: RouterModelSpec): number {
  const sum = spec.costIn + spec.costOut;
  return spec.currency === 'CNY' ? sum / CNY_PER_USD : sum;
}

/**
 * 决策模型:用哪一档来判。
 *
 * 决策本身也要花钱 —— 拿旗舰档去判一个简单任务,等于每次都付旗舰价。
 * 所以口径是:**fast 档里单价最低的**(规格 §11「决策模型自己被决策」那条 R1 口径)。
 *
 * 旗舰档**不参与**决策:拿旗舰价去判一个可能只用 fast 价执行的任务,
 * 决策费比执行费还贵,这一跳就白花钱了。
 *
 * fast 档一个都没有时退 balanced —— 有些厂商(Kimi)在池里只有 balanced 与 flagship,
 * 只配了它一把 key 的用户不该因此彻底失去 AI 决策。
 *
 * 比价先折成美元(见 priceRank):跨币种直接比大小会挑错家。
 *
 * 单价都没核对过时退回该档第一个:宁可不知道谁便宜,也不能挑个明显更贵的。
 */
export function decisionModel(accountId = ''): RouterModelSpec | null {
  const pool = decisionPoolModels();
  // Anthropic 原生那一档**不做裁判**:决策那一跳要的是「非流式 + 严格的 JSON」,
  // 而 Anthropic 的原生接口只有流式 —— 拿它做裁判要另写一套收流解析,
  // 收益不抵那点复杂度。规则兜底照旧兜得住。
  const openaiOnly = pool.filter((m) => m.api !== 'anthropic');
  // 候选档位:fast → batch → balanced。
  //
  // **batch 档也参与**:那一档是「量大但不难」的活(官方标注免费),
  // 拿它判难度最合适 —— 只配了它一把 key 的用户不该失去 AI 决策。
  const cheap = openaiOnly.filter((m) => m.tier === 'fast' || m.tier === 'batch');
  const ordered = cheap.length > 0 ? cheap : openaiOnly.filter((m) => m.tier === 'balanced');
  if (ordered.length === 0) return null;
  // 灰度:判难度的模型也按账号分桶放量 —— 账号不在灰度里就不用它判,
  // 换一个同档位的可用模型;一个都没有就不判(退规则兜底),
  // 而不是硬用一个运营方没打算放量的模型。
  const allowed = accountId ? ordered.filter((m) => grayAllowsFor(m.id, accountId)) : ordered;
  if (allowed.length === 0) return null;
  const priced = allowed.filter((m) => isPriced(m));
  if (priced.length > 0) {
    const sorted = [...priced].sort((a, b) => priceRank(a) - priceRank(b));
    return sorted[0] ?? null;
  }
  return allowed[0] ?? null;
}

/**
 * 某个 provider/model 组合有没有核对过单价。
 *
 * 没核对过 = 显示「未定价」,不是「免费」——
 * 消费方(设置页的用量列表)要靠这个标志显示「未定价」,
 * 不能把 0 美元渲染成 "$0.0000" 让人以为白嫖。
 */
export function isModelPriced(provider: string, model: string): boolean {
  const spec = ROUTER_MODELS.find((m) => m.provider === provider && m.model === model);
  return spec ? isPriced(spec) : false;
}

/**
 * 这个模型的单价口径说明(没有就是空串)。
 *
 * 有些厂商的价不是一个数 —— 比如按「空闲/高峰时段」分档,
 * 表里只能记一档。金额是按那一档算的,界面要写出来,
 * 否则读的人会以为那就是厂商的实收。
 */
export function priceNoteFor(provider: string, model: string): string {
  const spec = ROUTER_MODELS.find((m) => m.provider === provider && m.model === model);
  return spec?.priceNote ?? '';
}

/**
 * 这个模型名是不是「合成占位名」—— 决策那一跳没发出去时用的那个。
 *
 * 它不是真实模型,单价表里当然查不到。所以它**不能**参与「这个账号用过的模型
 * 是不是都算已定价」的判断:
 * 没有上游密钥时,账本里会落一行 model='decision-model-unavailable' 的决策行
 * (那一跳主动没发,金额 0)。把它算进去 → isModelPriced 返回 false →
 * 整个账户的余额被标成「未定价」,而同一账户的执行行其实是已定价的真实用量。
 * 那时余额里的「已用」是按官网价算出来的,标「未定价」就是冤枉它。
 *
 * 真的用过某个未定价模型(不是占位名)照样会被判成未定价 —— 这两件事必须分得开。
 */
export function isPlaceholderModelName(model: string): boolean {
  return model === DECISION_MODEL_UNAVAILABLE;
}

/**
 * 账本里出现过的这些模型,是不是都算已定价。
 *
 * 判据只用 isModelPriced(它走 router-core 的 isPriced,共享契约里唯一那一份),
 * 这里不自己再看 source —— 免得出现两个判定口径。
 * 空账本返回 true:没有少算的东西,余额是可信的。
 */
export function areModelsPriced(models: Array<{ provider: string; model: string }>): boolean {
  return models
    .filter((m) => !isPlaceholderModelName(m.model))
    .every((m) => isModelPriced(m.provider, m.model));
}
