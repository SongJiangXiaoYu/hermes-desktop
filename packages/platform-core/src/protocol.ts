/**
 * 平台 API 的路径常量与响应信封。
 *
 * 路径名只有这一处:控制台拼路径、服务端匹配路径,各写一份的话,
 * 改了一边就是 404,而且没有任何编译期提示。
 */

/** 平台 API 前缀。 */
export const PLATFORM_API_PREFIX = '/api/v1';

/** 统一响应信封:成功。 */
export interface PlatformOk<T> {
  ok: true;
  data: T;
}

/** 统一响应信封:失败。 */
export interface PlatformErr {
  ok: false;
  error: string;
}

/** 平台响应。 */
export type PlatformResponse<T> = PlatformOk<T> | PlatformErr;

/** 平台管理令牌的头名。 */
export const PLATFORM_AUTH_HEADER = 'authorization';

/** 平台服务名。 */
export const PLATFORM_SERVICE_NAME = 'yueya-platform';

/** 平台版本。 */
export const PLATFORM_VERSION = '0.1.2';

/** 总览视图。 */
export interface PlatformOverview {
  accounts: {
    total: number;
    active: number;
    suspended: number;
    quotaUsd: number;
    usedUsd: number;
    remainingUsd: number;
  };
  money: {
    /** 应收(计给用户) */
    billedUsd: number;
    /** 成本(上游实收) */
    costUsd: number;
    /** 毛利 = 应收 − 成本 */
    marginUsd: number;
    /** 毛利率 */
    marginRate: number;
  };
  traffic: {
    requests: number;
    decisions: number;
    executions: number;
    errors: number;
    errorRate: number;
    /** 决策降级率(兜底 / 判得出来的决策) */
    degradeRate: number;
  };
  models: {
    total: number;
    listed: number;
    hidden: number;
  };
  providers: {
    total: number;
    keyed: number;
    cooling: number;
  };
  window: { fromMs: number; toMs: number; hours: number };
}

/** 模型池视图:静态目录 + 平台策略 + 运行态。 */
export interface PlatformModelView {
  id: string;
  provider: string;
  model: string;
  tier: string;
  desc: string;
  source: string;
  currency: 'USD' | 'CNY';
  costIn: number;
  costOut: number;
  cacheReadIn: number | null;
  ctxWindow: number;
  supportsTools: boolean;
  /** 单价是否核对过官网 */
  priced: boolean;
  /** 平台策略 */
  policy: {
    listed: boolean;
    saleMultiplier: number;
    grayPercent: number;
    note: string;
    updatedAt: number;
  };
  /** 按倍率折算后的应收单价(美元) */
  sale: { costIn: number; costOut: number };
  /** 运行态:这一家现在配了密钥吗、在熔断冷却吗 */
  live: { keyed: boolean; cooling: boolean };
}

/** 熔断状态(来自调度服务运行态)。 */
export interface PlatformBreakerView {
  scope: string;
  provider: string;
  state: string;
  failures: number;
  cooldownLeftMs: number;
}

/** 供应商视图。 */
export interface PlatformProviderView {
  provider: string;
  /** managed = 平台托管;env = 来自环境变量;none = 没有密钥 */
  keyStatus: 'managed' | 'env' | 'none';
  /** 掩码,不含明文 */
  masked: string;
  models: number;
  listedModels: number;
  concurrencyLimit: number;
  breakers: PlatformBreakerView[];
  health: {
    status: 'unknown' | 'ok' | 'fail';
    checkedAt: number;
    latencyMs: number;
    message: string;
  };
}

/** 账户视图。 */
export interface PlatformAccountView {
  id: string;
  label: string;
  status: string;
  quotaUsd: number;
  usedUsd: number;
  /** 预扣中(冻结)的额度:钱还在用户名下,只是暂时不能花。 */
  heldUsd: number;
  /** 可用 = 总额 − 已用 − 冻结 */
  remainingUsd: number;
  requests: number;
  /** 这个账号背后出现过的终端用户凭据 */
  uids: string[];
  lastRequestAt: number;
  createdAt: number;
}

/** 流水视图。 */
export interface PlatformLedgerRow {
  id: number;
  accountId: string;
  accountLabel: string;
  requestId: string;
  kind: string;
  kindLabel: string;
  amountUsd: number;
  note: string;
  createdAt: number;
}

/** 看板聚合视图(跨账户)。 */
export interface PlatformMetricsView {
  window: { fromMs: number; toMs: number; hours: number };
  totals: {
    requests: number;
    decisions: number;
    executions: number;
    errors: number;
    errorRate: number;
    /**
     * 成本(上游实收)、应收(计给用户)、毛利 = 应收 − 成本。
     *
     * **这三个金额只反映已定价流量** —— 没核对过官网单价的模型成本按构造是 0
     * (见 router-core 的 costOf),那个 0 的意思是「不按价算」,不是「免费」。
     * 看板要把未定价的那部分单独标出来(见 unpricedRequests)。
     */
    costUsd: number;
    billedUsd: number;
    marginUsd: number;
    marginRate: number;
    /** 未定价流量的请求数(没核对过官网单价) */
    unpricedRequests: number;
    /** 未定价流量的成本(按构造是 0) */
    unpricedCostUsd: number;
  };
  decision: {
    count: number;
    aiCount: number;
    fallbackCount: number;
    degradeRate: number;
    unknownCount: number;
    cacheHitCount: number;
    byFallbackReason: Record<string, number>;
    byDifficulty: Record<string, number>;
    latencyMs: { count: number; p50: number; p95: number; avg: number; max: number };
  };
  execution: {
    count: number;
    errorCount: number;
    byTier: Record<string, number>;
    byProvider: Record<string, number>;
    latencyMs: { count: number; p50: number; p95: number; avg: number; max: number };
  };
  cost: {
    realUsdByKind: Record<string, number>;
    billedUsdByKind: Record<string, number>;
    realUsdTotal: number;
    billedUsdTotal: number;
  };
}

/** 流水类型的展示名。 */
export function ledgerKindLabel(kind: string): string {
  if (kind === 'decision') return '决策';
  if (kind === 'verification') return '验收';
  if (kind === 'usage') return '执行';
  return kind || '未知';
}

/** 档位的展示名。 */
export function tierLabel(tier: string): string {
  if (tier === 'fast') return '快速';
  if (tier === 'balanced') return '均衡';
  if (tier === 'flagship') return '旗舰';
  if (tier === 'batch') return '批量';
  if (tier === 'judge') return '验收';
  return tier || '未知';
}

/** 供应商的展示名。 */
export function providerLabel(provider: string): string {
  const names: Record<string, string> = {
    minimax: 'MiniMax',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    qwen: '通义千问',
    zhipu: '智谱',
    openai: 'OpenAI',
    google: 'Google',
    anthropic: 'Anthropic'
  };
  return names[provider] ?? provider;
}
