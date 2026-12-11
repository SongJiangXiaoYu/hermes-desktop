/** 设置页的纯逻辑,单独抽出便于自动化测试(不依赖 DOM)。 */
import type { CoreEvent } from '@hermes/shared';
import type { DecisionParamReason } from '@hermes/router-core';
/** 应用级设置(与 Core 的 config/settings.ts 对齐) */
export interface AppSettings {
  defaultProvider: string;
  defaultModel: string;
  fallbackProvider: string;
  safeMode: boolean;
  fontScale: number;
  theme: 'system' | 'dark' | 'light';
  workspaceRoot: string;
  dangerousAllowlist: string[];
  disabledTools: string[];
  /** 发布者公钥(PEM):验证更新清单的签名 */
  updatePublicKey: string;
  /** 卸载时保留什么 */
  uninstallMode: 'keep' | 'keep-credentials' | 'clean';
  /** 技能市场索引地址:留空 = 不启用市场 */
  skillMarketUrl: string;
  /** 技能市场受信公钥(PEM 列表) */
  skillTrustedKeys: string[];
  /** 辅助模型 · 上下文摘要 */
  auxSummaryProvider: string;
  auxSummaryModel: string;
  /** 辅助模型 · 会话标题 */
  auxTitleProvider: string;
  auxTitleModel: string;
  /** 辅助模型 · 技能自生成 */
  auxSkillProvider: string;
  auxSkillModel: string;
  /** 单次模型请求超时(毫秒);0 = 用默认值 */
  requestTimeoutMs: number;
  /** 模型失败后的重试次数;0 = 用默认值 */
  modelRetryCount: number;
  /** 连续失败多少次熔断;0 = 用默认值 */
  circuitBreakerThreshold: number;
  /** 对话背景图:数据目录里的文件名,空串 = 未设置 */
  backgroundImage: string;
  /** 背景图的调整方式:自动 / 手动 */
  backgroundAdjust: 'auto' | 'manual';
  /** 手动模糊度(px) */
  backgroundBlur: number;
  /** 手动遮罩浓度(0~1) */
  backgroundScrim: number;
  /** 选图时测得的平均亮度(0~1) */
  backgroundLuma: number;
  /** 选图时测得的繁简度(0~1) */
  backgroundContrast: number;
  /** 用户显示名(用户中心 / 头像 / 问候语) */
  userName: string;
  /** 用户头像文件名(数据目录 appearance/ 下);空串 = 未设置 */
  avatarImage: string;
  /** 是否已注册本地账户 */
  accountRegistered: boolean;
  /** 是否已完成首启向导 */
  onboarded: boolean;
  /** 权限角色 */
  permissionRole: 'careful' | 'standard' | 'developer';
  /** 是否做答案验收(关掉就一律不验) */
  verificationEnabled: boolean;
  /** 是否做输出安全审核(本地规则检查;关掉就不检查、不发事件) */
  outputSafetyEnabled: boolean;
  /**
   * 终端用户的 UID —— 平台侧按用户对账的唯一凭据。
   * 空串 = 用本机自动生成的那一个。
   */
  uid: string;
  /**
   * 充值入口(链接)—— 额度用完时给用户一个**能点的下一步**。
   * 空串 = 没设:那时界面说「请在客户端充值后重试」。
   */
  rechargeUrl: string;
}

/** 数据导出的结果(与 Core 的 /api/data/export 对齐) */
export interface DataExportResult {
  ok: boolean;
  path?: string;
  entries?: number;
  bytes?: number;
  included?: string[];
  reason?: string;
}

/** 数据清理的结果(与 Core 的 /api/data/clean 对齐) */
export interface DataCleanResult {
  ok: boolean;
  removed?: string[];
  kept?: string[];
  reason?: string;
}

/** 工具清单的一行 */
export interface ToolRow {
  name: string;
  description: string;
  tier: string;
  enabled: boolean;
}

/** 数据目录位置 */
export interface AppPaths {
  dataDir: string;
  skillsDir: string;
  notesDir: string;
  /** Core 当前实际使用的工作区绝对路径 */
  workspaceRoot: string;
}

export interface EnvToolResult {
  id: string;
  label: string;
  available: boolean;
  version?: string;
  source?: string;
  hint?: string;
  usedBy: string;
  severity: 'core' | 'optional';
}

export interface EnvironmentReport {
  os: { platform: string; arch: string; release: string };
  runtime: { name: string; version: string };
  tools: EnvToolResult[];
  summary: { total: number; available: number };
  browserReady: boolean;
}

/** 权限档位的中文说明 */
export const TIER_LABELS: Record<string, string> = {
  safe: '安全档',
  ask: '需确认档',
  dangerous: '危险档'
};

/** 权限档位的规则说明(与内核 describeTiers 对齐,UI 只读展示) */
export const TIER_DESCRIPTIONS: Array<{ tier: string; label: string; behavior: string }> = [
  { tier: 'safe', label: '安全', behavior: '自动执行。只读、无外部副作用。' },
  { tier: 'ask', label: '需确认', behavior: '弹窗确认。有副作用但可逆或影响局部。' },
  { tier: 'dangerous', label: '危险', behavior: '确认 + 强警告。不可逆或系统级,永不被批量放行。' }
];


export interface ProviderInfo {
  id: string;
  configured: boolean;
  encrypted: boolean;
  /** 用户自定义的上游端点,空串表示用官方端点 */
  baseUrl?: string;
}

/** 更新检查的结果(与 Core 的 /api/app/update-check 对齐) */
export interface UpdateResult {
  ok: boolean;
  current: string;
  latest?: string;
  hasUpdate: boolean;
  url?: string;
  /** 安装包的 sha256 */
  sha256?: string;
  notes?: string;
  channel?: string;
  checkedAt: number;
  source?: string;
  error?: string;
  /** 清单签名校验结果 */
  signature?: { verified: boolean; reason: string };
  /** 下载并校验 sha256 的结果 */
  download?: {
    ok: boolean;
    path?: string;
    expected?: string;
    actual?: string;
    reason?: string;
  };
}

const LABELS: Record<string, string> = {
  minimax: 'MiniMax',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  compatible: 'OpenAI 兼容',
  google: 'Google Gemini',
  yueya: '月牙调度',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  qwen: '通义千问',
  zhipu: '智谱 GLM'
};

const HINTS: Record<string, string> = {
  minimax: '在 platform.minimaxi.com 的「API Key」页面创建,复制以 sk- 开头的密钥',
  anthropic: '在 console.anthropic.com 的 Settings → API Keys 创建',
  openai: '在 platform.openai.com 的 API keys 页面创建',
  compatible: '硅基流动 / OpenRouter 等其余 OpenAI 兼容厂商走这一项,配好端点再用',
  google: '在 aistudio.google.com 的 Get API key 创建',
  yueya: '向调度服务管理员申请内测令牌,填在这里',
  deepseek: '在 platform.deepseek.com 的 API keys 页面创建',
  kimi: '在 platform.moonshot.cn 的 API keys 页面创建(国内站)',
  qwen: '在阿里云百炼( bailian.console.aliyun.com )的 API key 页面创建',
  zhipu: '在 open.bigmodel.cn 的 API keys 页面创建'
};

/** 官方端点提示,填错比不填更容易出事 */
const ENDPOINT_HINTS: Record<string, string> = {
  minimax: '留空用国内官方端点 https://api.minimax.cn/anthropic。在国际站用 Key 的,端点改成 https://api.minimax.io/anthropic',
  anthropic: '留空用官方端点',
  openai: '留空用官方端点,需要带 /v1',
  compatible: '留空用官方端点。其余厂商请填各自的完整地址',
  google: '留空用官方端点',
  yueya: '留空用本机 http://127.0.0.1:8787;远端部署时填完整地址',
  deepseek: '留空用官方端点 https://api.deepseek.com/v1',
  kimi: '留空用官方端点 https://api.moonshot.cn/v1',
  qwen: '留空用百炼的 OpenAI 兼容端点 https://dashscope.aliyuncs.com/compatible-mode/v1',
  zhipu: '留空用官方端点 https://open.bigmodel.cn/api/paas/v4'
};

/** provider id → 展示名,未知 id 原样回显 */
export function providerLabel(id: string): string {
  return LABELS[id] ?? id;
}

/** provider id → 去哪里拿 Key */
export function providerHint(id: string): string {
  return HINTS[id] ?? '请到对应服务商的开发者控制台创建 API Key';
}

/** provider id → 自定义端点该怎么填 */
export function endpointHint(id: string): string {
  return ENDPOINT_HINTS[id] ?? '留空用官方端点';
}

/** 校验 API Key 输入,返回错误文案;通过则返回 null */
export function validateApiKey(raw: string): string | null {
  const key = raw.trim();
  if (!key) return 'API Key 不能为空';
  if (/\s/.test(key)) return 'API Key 中不能包含空格,请检查是否粘贴完整';
  if (key.length < 8) return 'API Key 太短,请确认复制完整';
  return null;
}

/**
 * 校验自定义端点,返回错误文案;通过则返回 null。
 * 空串是合法的 —— 表示"用官方端点"。
 */
export function validateEndpoint(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) return '端点要以 http:// 或 https:// 开头';
  try {
    const u = new URL(v);
    if (!u.hostname) return '端点缺少主机名';
  } catch {
    return '端点不是合法的 URL';
  }
  return null;
}

/**
 * 从一段文本里切出所有 PEM 公钥。
 *
 * 用户可能一次贴好几把(官方市场 + 朋友自己的),按 PEM 边界切开就行 ——
 * 让用户自己分隔反而容易出错。
 */
export function parseTrustedKeys(raw: string): string[] {
  const out: string[] = [];
  const m = (raw ?? '').match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g);
  if (m) for (const k of m) {
    const t = k.trim();
    if (t) out.push(t);
  }
  return out;
}

/** 掩码显示,只露头尾各 4 位 */
export function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 10) return key.slice(0, 2) + '****';
  return key.slice(0, 4) + '****' + key.slice(-4);
}

/**
 * 模型标签(参考 Kimi 的模型选择:给每个模型一句人话定位)。
 * 命中不了就用 provider 前缀兜底,不空着。
 */
export function modelTag(model: string): string {
  const m = model.toLowerCase();
  if (/flash|mini|haiku|gpt-4o-mini|gpt-4.1-mini|turbo|2\.0-flash|1-8k|moonshot-v1-8k/.test(m)) return '快速';
  if (/reasoner|r1|o1|o3|thinking|m3\.1-pro|pro/.test(m)) return '深度思考';
  if (/opus|ultra|max|2\.5|glm-4-plus|1-128k|long/.test(m)) return '强能力 · 长文本';
  if (/vision|image/.test(m)) return '多模态';
  return '通用';
}

/** 按模型名匹配的简要说明(Kimi 式) */
export function modelHint(model: string): string {
  const m = model.toLowerCase();
  if (/flash/.test(m)) return '响应快、成本低，适合高频问答';
  if (/mini/.test(m)) return '轻量、性价比高';
  if (/reasoner|r1|o1|o3/.test(m)) return '深度推理，慢但更严谨';
  if (/pro/.test(m)) return '更强能力，处理复杂任务';
  if (/vision/.test(m)) return '支持图像输入';
  if (/128k|long|opus|ultra|max/.test(m)) return '长上下文，适合大段材料';
  return '通用对话';
}

/**
 * 调度成本的中文显示。
 *
 * 未定价就说未定价 —— 把没核对过的价显示成 0 元，等于骗用户。
 */
export function routerCostLabel(costUsd: number, priced: boolean): string {
  if (!priced) return '未定价';
  // NaN 走到 toFixed 会变成 '$NaN' —— 那不是金额，按未定价处理
  if (!Number.isFinite(costUsd)) return '未定价';
  if (costUsd <= 0) return '$0.0000';
  if (costUsd < 0.01) return '$' + costUsd.toFixed(6);
  return '$' + costUsd.toFixed(4);
}

/**
 * 决策那一跳的金额标签。
 *
 * 三种状态,不能混:
 *   · **金额未知** —— 那一跳真的发出去了,但没拿到用量(超时/连不上/上游报错)。
 *     那个 0 元的意思是「不知道」,**不是「免费」**:
 *     那一跳可能已经花了钱,显示成 $0.0000 就是撒谎。
 *   · **未定价** —— 这个模型的价没核对过官网(与上面那件事无关)。
 *   · **金额** —— 算得出来。用量是估的就标一句「(用量为估算)」:
 *     拿猜出来的数当实测的数显示,就是拿猜测冒充结论。
 *
 * ⚠ 「压根没发出去」的那一跳走的是「未定价」那一支(它真的没花钱),
 *   不能与「金额未知」混成一种。
 */
export function decisionCostLabel(
  costUsd: number,
  priced: boolean,
  usageEstimated: boolean,
  costUnknown: boolean
): string {
  if (costUnknown) return '金额未知';
  if (!priced) return '未定价';
  const label = routerCostLabel(costUsd, true);
  return usageEstimated ? label + '(用量为估算)' : label;
}

/**
 * 调度余额区(额度/已用/剩余)的显示。
 *
 * 这三个数是美元金额。没核对过官网单价的模型记不出钱 ——
 * 那时的 0 不是「没花钱」,是「没按价算」,所以未定价时显示「未定价」,
 * 不能显示 0 USD。
 *
 * 口径与行内的 routerCostLabel 一致:priced 说的是「这些数字算不算按官网价算的」。
 * 标志缺失(老版本调度服务没这个字段)按未定价处理 —— 宁可说「不知道」,
 * 也不要把 0 当成钱。
 */
export function routerBalanceLabel(amountUsd: number, priced: boolean | undefined): string {
  if (priced !== true) return '未定价';
  if (!Number.isFinite(amountUsd)) return '未定价';
  return amountUsd + ' USD';
}

/** 调度 provider 的展示名 */
export function routerProviderLabel(id: string): string {
  return id === 'yueya' ? '月牙调度' : providerLabel(id);
}

/**
 * 角色的展示名。
 *
 * 角色说的是「这个角色干什么」,界面上写英文代号等于让用户去翻文档。
 */
export function routerRoleLabel(role: string): string {
  switch (role) {
    case 'commander': return '总指挥';
    case 'batch': return '批量';
    case 'escalate': return '升级';
    case 'judge': return '验收';
    default: return role || '未知角色';
  }
}

/** 首启向导里「模型来源」的文案。 */
export function routerModeLabel(mode: string): string {
  if (mode === 'ownKey') return '自带 API Key';
  if (mode === 'router') return '月牙调度';
  return mode;
}

/**
 * 走月牙调度时写进设置的默认模型。
 *
 * 模型 id 必须带前缀:调度服务只认 yueya/auto|batch|escalate|judge,
 * 裸名(auto)会被服务端 400 拒掉。
 */
export const ROUTER_DEFAULT_SETTINGS = {
  defaultProvider: 'yueya',
  defaultModel: 'yueya/auto'
} as const;

/**
 * 调度回执:这次实际用了哪个模型、花了多少钱,以及**这次是怎么选出来的**。
 *
 * 决策那七个字段是从 router_usage 事件原样带来的 —— 界面要靠它们
 * 说清楚「这次是 AI 判的还是规则兜底的」。
 */
export interface RouterReceipt {
  requestId: string;
  provider: string;
  model: string;
  tier: string;
  costUsd: number;
  priced: boolean;
  usageEstimated: boolean;
  /** 判出来的难度:easy / normal / hard */
  difficulty: string;
  /** 结论从哪来:ai / rule_fallback / pinned(客户端点的名) */
  decisionSource: string;
  /** 决策模型 id(那一跳压根没发出去时是空串) */
  decisionModel: string;
  /** AI 点名的首选模型 id */
  decisionPreferred: string;
  /** AI 给的理由 */
  decisionReason: string;
  /** AI 给的把握 */
  decisionConfidence: number;
  /** 决策那一跳的耗时(毫秒) */
  decisionLatencyMs: number;
  /**
   * 这一次的批量分工(JSON 数组字符串;没有分工就是 '[]')。
   *
   * **它是字符串,而且是宽松的**:它不校验模型是否还在候选池里
   * (那是服务端 parseWorkers 的事)—— 界面拿它**展示**编排可以,
   * 但**不得据此派活**:要派活就得重新过一次严格校验。
   */
  decisionWorkers: string;
  /**
   * 分工被丢弃的原因;没丢就是空串。
   *
   * 光看 decisionWorkers('[]') 分不清「AI 本来就没给分工」与
   * 「AI 给了但被丢弃」—— 丢弃是必须如实告知的一类降级。
   */
  decisionWorkersReason: string;
  /**
   * 参数被丢弃的原因;没丢就是空串。
   *
   * 与 decisionWorkersReason 是**同一类降级**:填了但没用上,必须如实告知。
   */
  decisionParamsReason: string;
}

/**
 * router_usage 事件 → 状态栏要显示的那份回执。
 *
 * 不是调度回执的事件一律返回 null —— 没有回执就不显示,
 * 拿「未知模型」这种看着像真值的占位文案补位。
 *
 * 位置从 App.tsx 挪到这里(R0 的 deferred minor):这是个纯函数,
 * 组件模块不该当纯逻辑的落脚点;UI 与测试都从这儿 import。
 */
export function routerUsageFromEvent(ev: CoreEvent): RouterReceipt | null {
  if (ev.kind !== 'router_usage') return null;
  return {
    requestId: ev.requestId,
    provider: ev.provider,
    model: ev.model,
    tier: ev.tier,
    costUsd: ev.costUsd,
    priced: ev.priced,
    usageEstimated: ev.usageEstimated,
    difficulty: ev.difficulty,
    decisionSource: ev.decisionSource,
    decisionModel: ev.decisionModel,
    decisionPreferred: ev.decisionPreferred,
    decisionReason: ev.decisionReason,
    decisionConfidence: ev.decisionConfidence,
    decisionLatencyMs: ev.decisionLatencyMs,
    decisionWorkers: ev.decisionWorkers,
    decisionWorkersReason: ev.decisionWorkersReason,
    decisionParamsReason: ev.decisionParamsReason
  };
}

/**
 * 调度回执在收到一个事件后变成什么。
 *
 * 三条口径:
 *   · **router_usage 事件** → 换成这一跳的回执;
 *   · **编排事件** → **清空**。编排事件**每一轮都发**(连「这一轮不需要编排」
 *     也有)⇒ 它是「新一轮开始了」最可靠的标记。这一轮不走调度服务
 *     (或者回执丢了)时,状态栏不能继续挂着**上一轮**的模型与金额 ——
 *     那是在显示别人的账;
 *   · 其它事件 → 不动。
 */
export function routerUsageAfterEvent(
  prev: RouterReceipt | null,
  ev: CoreEvent
): RouterReceipt | null {
  if (ev.kind === 'router_usage') return routerUsageFromEvent(ev);
  if (ev.kind === 'orchestration') return null;
  return prev;
}

/**
 * 难度的中文说法。
 *
 * 合法值只有三种(easy / normal / hard)。别的值 —— 包括空串 —— 一律「未识别」:
 * 服务端只写这三种,但界面不能把读不懂的值猜成「中等」。
 * 猜出来的难度看起来跟真的一样,那是拿猜的数据冒充结论。
 */
export function routerDifficultyLabel(difficulty: string): string {
  if (difficulty === 'easy') return '简单';
  if (difficulty === 'normal') return '中等';
  if (difficulty === 'hard') return '偏难';
  return '未识别';
}

/**
 * 决策来源的一行文案。
 *
 * rule_fallback 必须说清楚「不是 AI 判的」—— 降级要如实告知,
 * 不能让人以为 AI 判过。
 *
 * pinned 是「客户端点名要这个模型」:这一跳压根没有决策跳,
 * 难度也没判过(空串 → 「未识别」)。
 */
export function routerDecisionLabel(source: string, difficulty: string): string {
  const diff = routerDifficultyLabel(difficulty);
  if (source === 'ai') return 'AI 判 ' + diff;
  // **别让 pinned 落进「规则兜底」那一支** —— 那是在说假话:
  // 这次压根不是规则选的,是客户端自己点的名。
  if (source === 'pinned') return '指定模型(' + diff + ')';
  return '规则兜底(' + diff + ')';
}

/**
 * 降级原因的中文说明。
 *
 * 十四个降级原因一个都不能漏(真源:packages/router-core/src/decision.ts 的
 * DECISION_FALLBACK_REASONS)—— 少一个就有一类降级显示成裸标签。
 *
 * **这十四个分属两个字段**(语义不同,别混):
 *   fallbackReason —— 这次决策**整体**退化了(退回规则兜底):十二个;
 *   workersReason  —— 总指挥**仍然被采纳**,只是**分工那部分**被丢弃:
 *                    ai_invalid_workers / ai_too_many_workers。
 * 两个字段共用这一份中文说法 —— 同一个词只在这里定义一次,
 * 两处说法不会打架。
 */
export function routerDecisionFallbackLabel(reason: string): string {
  switch (reason) {
    case 'ai_timeout': return '决策超时';
    case 'ai_unreachable': return '决策服务连不上，或它返回了错误';
    case 'ai_unparseable': return '决策输出无法解析';
    case 'ai_violated_pool': return 'AI 点名了不在候选池里的模型';
    case 'ai_invalid_difficulty': return 'AI 给的难度不合法';
    case 'ai_invalid_confidence': return 'AI 给的置信度不合法';
    case 'ai_tier_mismatch': return 'AI 选的档位与难度不符';
    case 'no_upstream_key': return '没有上游密钥,决策那一跳压根没发出去';
    case 'no_decision_model': return '没有可用的决策模型';
    case 'no_candidates': return '这个角色没有候选模型';
    case 'upstream_cooling': return '所有上游都在熔断冷却中,稍后自动恢复';
    case 'model_not_found': return '选中的模型在模型表里找不到';
    case 'ai_invalid_workers': return 'AI 给的分工不合法';
    case 'ai_too_many_workers': return 'AI 给的分工超过上限';
    default: return reason ? reason : '未知原因';
  }
}

/**
 * 参数被丢弃的原因 → 中文说法。
 *
 * **与 routerDecisionFallbackLabel 分开**:那一份说的是「整轮决策退化了」
 * (DECISION_FALLBACK_REASONS),这一份说的是「参数这一项被丢了,其余照旧」
 * (DECISION_PARAM_REASONS)—— 代价方向不同,修的地方也不同,别混成一句。
 *
 * **取值清单只有 DECISION_PARAM_REASONS 一处(真源在 @hermes/router-core)。**
 * 下面的表用 `Record<DecisionParamReason, string>` 写死:
 * 服务端加一个新码,这里**编译不过** —— 少一个中文说法就有一类降级显示成裸标签。
 *
 * 原因串里可能有**多个**码(多项被丢时用 ';' 连开)—— 逐个换成人话。
 */
const DECISION_PARAM_LABELS: Record<DecisionParamReason, string> = {
  params_invalid: 'AI 给的参数不是一个对象',
  temperature_invalid: 'AI 给的 temperature 不是数字',
  temperature_out_of_range: 'AI 给的 temperature 超出允许范围',
  max_tokens_invalid: 'AI 给的 max_tokens 不合法',
  effort_invalid: 'AI 给的 effort 不是允许的取值'
};

/**
 * 参数被丢弃的原因的中文说明(多项用 ';' 连开)。
 *
 * 没丢就是空串 —— 调用方拿空串当「没丢过」。
 * 不认识的码原样回显(不猜),但绝不留空。
 */
export function routerDecisionParamLabel(reason: string): string {
  if (!reason) return '';
  return reason
    .split(';')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => DECISION_PARAM_LABELS[r as DecisionParamReason] ?? r)
    .join(';');
}

/**
 * 这一类降级,决策那一跳到底有没有花钱。
 *
 * 两类必须分开说(真源同上):
 *   no_upstream_key / no_decision_model / no_candidates / upstream_cooling
 *     —— 「主动没发」,那一跳没有 token、没有钱。
 *   其余十个(整轮降级的八个 + 分工被丢的两个)
 *     —— 「发了但没拿到可用结论」,那一跳可能已经花了钱。
 * 不知道是哪一类时返回空串:不猜这一跳有没有花钱。
 */
export function routerDecisionFallbackCostHint(reason: string): string {
  switch (reason) {
    case 'no_upstream_key':
    case 'no_decision_model':
    case 'no_candidates':
    case 'upstream_cooling':
      return '那一跳没有发出去,没有 token 消耗,没有费用';
    case 'ai_timeout':
    case 'ai_unreachable':
    case 'ai_unparseable':
    case 'ai_violated_pool':
    case 'ai_invalid_difficulty':
    case 'ai_invalid_confidence':
    case 'ai_tier_mismatch':
    case 'model_not_found':
    case 'ai_invalid_workers':
    case 'ai_too_many_workers':
      return '那一跳已经发出去了,可能已经产生了费用';
    default:
      return '';
  }
}

/**
 * 把握(置信度)的显示文案。
 *
 * 合法的把握值是 [0,1] 内的有限数,按百分比显示。
 * **非法值(比如 5)绝不能被夹逼成「100%」** —— 那会让用户读成
 * 「AI 有 100% 把握」,而 AI 实际给的是一个非法值。宁可写「非法」。
 *
 * 三种口径:
 *   AI 判的        → 「把握:85%」/ 非法时「把握:非法」
 *   兜底但 AI 给过  → 「AI 给的把握:85%(未采纳)」/ 非法时「AI 给的把握:非法(未采纳)」
 *   AI 压根没给出结论 → 不显示 —— 那时的 0 是「没有结论」,不是「AI 没把握」
 *
 * confidence 传 null = 记录里没有这个字段(读不到):那一项不显示。
 * 不拿 0 补位 —— 补零值会把「读不到」伪装成「真的是 0」。
 *
 * **兜底路径上记成 0 的把握值,一律不当成「AI 给过 0%」**:
 * 服务端在 AI 没给把握值(缺字段 / 非有限数)时会补一个 0 记进账本
 * (真源:apps/router/src/decision.ts 的 confidenceOf)。
 * 那个 0 的意思是「压根没有把握值」,不是「AI 有 0% 把握」。
 * 分不清这个 0 是 AI 给的还是补出来的,就不显示 —— 宁可少说,也不说错。
 */
export function routerDecisionConfidenceLabel(
  source: string,
  fallbackReason: string,
  confidence: number | null
): string {
  if (confidence === null) return '';
  if (source === 'ai') return '把握:' + routerDecisionConfidenceText(confidence);
  switch (fallbackReason) {
    case 'ai_invalid_confidence':
      // 这条路径下 AI 的把握值没过 [0,1] 的校验(真源:router-core 的 validateDecision)。
      // AI 给 0 是合法的、走不到这条路径 —— 所以这里记着的 0 必定是服务端补的:
      // AI 压根没给过把握值。写「AI 给的把握:0%」等于替 AI 说话。
      if (confidence === 0) return 'AI 没给过把握值(未采纳)';
      // 给的是非法值(5、-1 这类):写「非法」,不夹逼成百分比。
      return 'AI 给的把握:非法(未采纳)';
    case 'ai_violated_pool':
    case 'ai_invalid_difficulty':
    case 'ai_tier_mismatch':
    case 'model_not_found':
      // 这些降级原因下 AI 可能给过一个把握值,但结论没被采纳。
      // 值非法时写「非法」,不夹逼成「100%」。
      // 记成 0 的那个数分不清是 AI 给的还是服务端补的 —— 不显示。
      if (confidence === 0) return '';
      return 'AI 给的把握:' + routerDecisionConfidenceText(confidence) + '(未采纳)';
    default:
      // 其余降级原因,两类:
      //   1. AI 压根没给出可用结论(超时/连不上/没法解析/压根没发);
      //   2. **分工那部分被否决、总指挥仍被采纳**(ai_invalid_workers /
      //      ai_too_many_workers)—— 那时 source 仍然是 'ai',上面那一支就返回了,
      //      走不到这里;真走到这里(如按 fallbackReason 单独传)也不显示把握值:
      //      分不清那个 0 是 AI 给的还是服务端补的。
      // 两种情况都**不显示把握值**:显示空串是安全的,显示 0 才是假话。
      return '';
  }
}

/**
 * 把握值的文字:合法值按百分比,非法值一律说「非法」。
 *
 * 这里**不做夹逼** —— 夹逼是把非法值伪装成合法值的手段:
 * 把握值 5 夹逼成 100%,用户读到的是「AI 有 100% 把握」,
 * 而 AI 实际给的是一个非法值(服务端校验先看池子、后看把握,
 * 池子被否决时把握值压根没被查过,原样记进账本)。
 */
function routerDecisionConfidenceText(confidence: number): string {
  if (!isLegalConfidence(confidence)) return '非法';
  return Math.round(confidence * 100) + '%';
}

/** 把握值合法吗?必须是 [0,1] 内的有限数。 */
function isLegalConfidence(confidence: number): boolean {
  return Number.isFinite(confidence) && confidence >= 0 && confidence <= 1;
}

/**
 * 「AI 原本想用 vs 实际用了」那一行。
 *
 * 必须在**同一个 id 体系**里比:decisionPreferred 是模型 id,
 * 行上的 model 是上游模型名 —— 拿模型名去比 id 永远不相等,
 * 那行就会每次都显示,等于没说话。
 * 实际用的是哪个模型 id 由调度服务按自己的模型表给出(usage 行上的 modelId);
 * 拿不到就不说「实际用了」—— 不知道就别猜。
 *
 * 决策行上没有「实际用了」这回事:决策行记的是决策模型自己,
 * 执行用的模型记在执行行上。
 */
export function routerDecisionPreferredLabel(args: {
  /** AI 点名的首选模型 id */
  preferred: string;
  /** 实际用的模型 id;空串 = 不知道 */
  usedModelId: string;
  /** 这一行是决策行还是执行行 */
  kind: string;
  /** 结论来源:ai / rule_fallback */
  source: string;
}): string {
  const preferred = args.preferred;
  if (!preferred) return '';
  if (args.kind === 'decision') return 'AI 原本想用:' + preferred;
  if (args.usedModelId && args.usedModelId !== preferred) {
    return 'AI 原本想用:' + preferred + '(实际用了 ' + args.usedModelId + ')';
  }
  // 兜底但没比出差异:AI 点过名,只是结果跟它不一样 —— 只说事实,不说差异。
  if (args.source === 'rule_fallback') return 'AI 原本想用:' + preferred;
  return '';
}

/**
 * 账本一行的状态标签。
 *
 * status 只有两种读法:'ok'(成功)、'error'(失败),外加不认识的值。
 * 不认识的一律写「状态未知」—— 服务端只写前两个,但界面不能把读不懂的值
 * 猜成「正常」。
 *
 * 失败行要把原因带出来:只写一个「失败」等于把错误咽下去 ——
 * 「不静默吞错」这条底线在界面上就靠这一行字守着。
 */
export function routerUsageStatusLabel(status: string, error: string): string {
  if (status === 'ok') return '正常';
  if (status === 'error') {
    const detail = routerUsageErrorLabel(error);
    return detail ? '失败:' + detail : '失败';
  }
  return '状态未知';
}

/**
 * 账本一行的失败原因(摘要)。
 *
 * 空串 = 这一行没有失败原因(成功的行就是空串)。
 * 有内容就带出来 —— 失败要看得见原因。
 * 太长的截断:账本的 error 列可能存着整段上游错误页,列表一行放不下。
 */
export function routerUsageErrorLabel(error: string): string {
  const text = (error ?? '').trim();
  if (!text) return '';
  const MAX = 120;
  return text.length > MAX ? text.slice(0, MAX) + '…' : text;
}

/**
 * 账本一行的金额标签。
 *
 * **失败行不能显示成 '$0.0000'** —— 那读起来像「这次是免费的」,
 * 而失败的那一跳要么压根没发出去,要么挂了:两者都不是白嫖。
 *
 * 两种失败要分得清:
 * - 压根没产生(连不上、上游直接报错)→ 账本里是 0 → 说「未计费」;
 * - **半截调用**(上游中途断流,已经产出了一部分)→ 按已产出的 token 计了钱
 *   (规格 §14.3)→ 照实写「已计费 $X」。说「未计费」是撒谎。
 *
 * 成功行一个字都不改,照旧走 routerCostLabel。
 */
export function routerUsageCostLabel(
  status: string,
  costUsd: number,
  priced: boolean,
  opts?: { billed?: boolean }
): string {
  // 不计入账的那一跳(托管模式下的路由开销):写清楚「不计入账单」。
  // 不能显示成 $0.0000 —— 那读着像免费。
  if (opts?.billed === false) return '不计入账单';
  if (status !== 'error') return routerCostLabel(costUsd, priced);
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '未计费';
  return priced ? '已计费 ' + routerCostLabel(costUsd, priced) : '未定价';
}

/**
 * 状态栏里的决策耗时。
 *
 * 那一跳压根没发出去时(没有上游密钥 → 直接走规则选型),账本里那个耗时是
 * **算规则兜底**花的,不是「判了一次」花的 —— 显示成「决策 0.0s」读着像
 * 「判了一次、用了 0 秒」。所以那一跳没发过时写「未发起决策」。
 *
 * 判断依据是决策模型 id(decision_model):那一跳没发出去时是空串;
 * 发过就一定有 —— 哪怕超时、哪怕结论被规则否决。
 */
export function routerDecisionLatencyLabel(decisionModel: string, latencyMs: number): string {
  if (!decisionModel) return '未发起决策';
  if (!Number.isFinite(latencyMs)) return '决策耗时未知';
  return '决策 ' + (latencyMs / 1000).toFixed(1) + 's';
}
