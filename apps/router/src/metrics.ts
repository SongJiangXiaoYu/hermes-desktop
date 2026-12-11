/**
 * 调度指标的聚合(纯函数,零 IO)。
 *
 * 为什么要这个端点:账本里一行一行都是明细,运营方要看的却是
 * 「降级率多少、决策慢不慢、钱花在哪一跳」。
 * 没有聚合,这些数只能靠人翻几千行流水去数 —— 数出来的数还会与界面上的不一致。
 *
 * 口径写在数据里,不许消费方自己再算一遍(那是两个口径的开始)。
 */

import { LEDGER_KIND_DECISION, LEDGER_KIND_USAGE } from './constants.js';
import { isModelPriced, isPlaceholderModelName } from './models.js';

/** 账本里的一行(只取聚合要用的字段)。 */
export interface MetricsRow {
  kind: string;
  tier: string;
  provider: string;
  status: string;
  latencyMs: number;
  costUsd: number;
  createdAt: number;
  /** 决策记录 JSON;只有决策行有 */
  decision: string;
  /**
   * 上游模型名(上游认的那个 model id)。
   *
   * 用来判「这一行是不是按官网价算的」:没核对过官网单价的模型,
   * 成本按构造是 0 —— 那个 0 的意思是「这次不按价算」,不是「这次免费」。
   *
   * 可选:没有模型名的行(老库、别的调用方)判不了,按「不知道」处理 ——
   * 把「不知道」说成「未定价」是另一种乱报。
   */
  model?: string;
}

/**
 * 这一行是不是「未定价流量」。
 *
 * 判据只有一份:模型表的 isPriced(经 models.ts 的 isModelPriced)。
 * 这里不自己再看 source —— 两处各判一次,迟早有一天对不上。
 *
 * 占位模型名(决策跳没发出去时落的那一行)不算未定价:
 * 它压根没调用上游,金额 0 是「没花钱」,不是「没核对过单价」。
 * 把它算成未定价,整个账户的用量都会被标成「未定价」—— 冤枉。
 */
export function isUnpricedRow(row: { provider: string; model?: string }): boolean {
  const model = row.model ?? '';
  if (model === '') return false;
  if (isPlaceholderModelName(model)) return false;
  return !isModelPriced(row.provider, model);
}

/** 流水里的一行(用于「计给用户多少钱」这一口径)。 */
export interface LedgerRow {
  kind: string;
  amountUsd: number;
}

/** 延迟分位。 */
export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  avg: number;
  max: number;
}

/**
 * 一个分位数(最近秩法,nearest-rank)。
 *
 * 不用「插值」:插值出来的 p95 是一个**没发生过的**延迟,
 * 报出去像实测值,其实是算出来的。
 * 最近秩给的是真实出现过的那个数 —— 慢的那个。
 *
 * 样本为空时返回 0:没有样本就没有延迟,不是「延迟 0ms」。
 * 调用方靠 count 区分这两种 0。
 */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[idx] ?? 0;
}

/** 一组延迟的分位统计。 */
export function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) {
    return { count: 0, p50: 0, p95: 0, avg: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    avg: Math.round((sum / sorted.length) * 1000) / 1000,
    max: sorted[sorted.length - 1] ?? 0
  };
}

/** 决策记录里我们关心的那几个字段(读不到就是读不到,不猜)。 */
interface DecisionRecordView {
  source?: string;
  fallbackReason?: string;
  difficulty?: string;
  cached?: boolean;
}

/** 解析决策记录 JSON。读不出来就返回 null —— 不拿空对象冒充「有记录」。 */
function parseDecision(raw: string): DecisionRecordView | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v !== 'object') return null;
    return {
      source: typeof v['source'] === 'string' ? v['source'] : undefined,
      fallbackReason: typeof v['fallbackReason'] === 'string' ? v['fallbackReason'] : undefined,
      difficulty: typeof v['difficulty'] === 'string' ? v['difficulty'] : undefined,
      cached: v['cached'] === true
    };
  } catch {
    return null;
  }
}

/** 聚合结果的形状。 */
export interface RouterMetrics {
  /** 统计窗口(毫秒时间戳)。hours=0 表示不限。 */
  window: { fromMs: number; toMs: number; hours: number };
  totals: {
    requests: number;
    decisions: number;
    executions: number;
    errors: number;
    /**
     * 成本(上游实收)。
     *
     * **只反映已定价流量**:没核对过官网单价的模型成本按构造是 0
     * (见 router-core 的 costOf —— 没核对过单价就不产出金额),
     * 所以加不加它数字都一样。口径写在这里,是为了不让下一个人
     * 把那个 0 读成「免费」。
     */
    costUsd: number;
    /** 应收(计给用户);同样只反映已定价流量 */
    billedUsd: number;
    /**
     * 未定价流量的请求数。
     *
     * 这些请求是真的发生了,只是**没按官网价算**。
     * 不单独报出来,看板就看不出「有一部分流量根本没有金额」。
     */
    unpricedRequests: number;
    /**
     * 未定价流量的成本。
     *
     * 正常情况下是 0(没核对过单价就不产出金额)——
     * 这个 0 的意思是「不按价算」,不是「这次免费」。
     */
    unpricedCostUsd: number;
  };
  decision: {
    count: number;
    /** AI 判出来的次数 */
    aiCount: number;
    /** 走规则兜底的次数(降级) */
    fallbackCount: number;
    /**
     * 降级率 = 兜底次数 / **判得出来的**决策次数。
     *
     * 分母不是全部决策行:决策记录读不出来的那些行,
     * 我们不知道它是 AI 判的还是兜底的 —— 把它们塞进分母、
     * 却不进分子,降级率会被**系统性低估**。
     * 读不出来的行单独计数(readable=false),不参与这个比率。
     */
    degradeRate: number;
    /** 决策记录读不出来的行数(不知道是 AI 判的还是兜底的) */
    unknownCount: number;
    /** 命中决策缓存的次数(那一跳压根没发) */
    cacheHitCount: number;
    /** 按降级原因分:ai_timeout / ai_unreachable / ... */
    byFallbackReason: Record<string, number>;
    /** 按难度分:easy / normal / hard */
    byDifficulty: Record<string, number>;
    latencyMs: LatencyStats;
  };
  execution: {
    count: number;
    errorCount: number;
    /** 按档位分:fast / balanced / flagship ... */
    byTier: Record<string, number>;
    byProvider: Record<string, number>;
    latencyMs: LatencyStats;
  };
  /**
   * 金额。
   *
   * 两套口径都在,不合成一个:
   *   realUsd   —— requests.cost_usd,这次调用**实际**花了多少(上游实收)。
   *   billedUsd —— ledger.amount_usd,真正**计给用户**多少。
   * 托管模式下两者不相等:决策开销由服务方承担(见规格 §14.1.3),
   * 决策跳 realUsd > 0 而 billedUsd = 0。合成一个数就看不出这件事了。
   */
  cost: {
    realUsdByKind: Record<string, number>;
    billedUsdByKind: Record<string, number>;
    realUsdTotal: number;
    billedUsdTotal: number;
  };
}

/**
 * 聚合账本与流水。
 *
 * rows 与 ledgerRows 要来自**同一个窗口** —— 拿窗口内的明细配全量流水,
 * 金额口径就错位了(明细是近一小时的,流水是三个月的)。
 */
export function aggregateMetrics(args: {
  rows: MetricsRow[];
  ledgerRows: LedgerRow[];
  /** 窗口起点(毫秒);0 = 不限 */
  fromMs?: number;
  /** 窗口终点(毫秒);0 = 现在 */
  toMs?: number;
  /** 窗口长度(小时);0 = 不限 */
  hours?: number;
}): RouterMetrics {
  const fromMs = args.fromMs ?? 0;
  const toMs = args.toMs ?? 0;
  const hours = args.hours ?? 0;

  const decisionRows = args.rows.filter((r) => r.kind === LEDGER_KIND_DECISION);
  const executionRows = args.rows.filter((r) => r.kind === LEDGER_KIND_USAGE);

  // ── 决策 ────────────────────────────────────────────────────────────
  let aiCount = 0;
  let fallbackCount = 0;
  let cacheHitCount = 0;
  let unknownCount = 0;
  const byFallbackReason: Record<string, number> = {};
  const byDifficulty: Record<string, number> = {};
  const decisionLatencies: number[] = [];

  for (const row of decisionRows) {
    const rec = parseDecision(row.decision);
    // 决策记录的耗时就是那一跳的耗时(记录里没有别的耗时来源)。
    decisionLatencies.push(row.latencyMs);
    // 记录读不出来 = 不知道是 AI 判的还是兜底的 → 不进分子也不进分母,单独计数。
    if (!rec) {
      unknownCount++;
      continue;
    }
    if (rec.cached) cacheHitCount++;
    if (rec.source === 'ai') {
      aiCount++;
    } else {
      fallbackCount++;
    }
    if (rec.fallbackReason) {
      byFallbackReason[rec.fallbackReason] = (byFallbackReason[rec.fallbackReason] ?? 0) + 1;
    }
    if (rec.difficulty) {
      byDifficulty[rec.difficulty] = (byDifficulty[rec.difficulty] ?? 0) + 1;
    }
  }

  // ── 执行 ────────────────────────────────────────────────────────────
  const byTier: Record<string, number> = {};
  const byProvider: Record<string, number> = {};
  const executionLatencies: number[] = [];
  let executionErrorCount = 0;
  for (const row of executionRows) {
    byTier[row.tier] = (byTier[row.tier] ?? 0) + 1;
    byProvider[row.provider] = (byProvider[row.provider] ?? 0) + 1;
    executionLatencies.push(row.latencyMs);
    if (row.status === 'error') executionErrorCount++;
  }

  // ── 金额 ────────────────────────────────────────────────────────────
  const realUsdByKind: Record<string, number> = {};
  const billedUsdByKind: Record<string, number> = {};
  for (const row of args.rows) {
    realUsdByKind[row.kind] = round10((realUsdByKind[row.kind] ?? 0) + row.costUsd);
  }
  for (const row of args.ledgerRows) {
    billedUsdByKind[row.kind] = round10((billedUsdByKind[row.kind] ?? 0) + row.amountUsd);
  }

  const realUsdTotal = round10(
    args.rows.reduce((sum, r) => sum + r.costUsd, 0)
  );
  const billedUsdTotal = round10(
    args.ledgerRows.reduce((sum, r) => sum + r.amountUsd, 0)
  );

  // ── 未定价流量 ────────────────────────────────────────────────────
  //
  // 没核对过官网单价的模型,成本按构造是 0。这些行照样是真实发生的请求,
  // 但它们**没有金额** —— 混在「消费统计」里,看板会以为这部分流量白嫖。
  // 所以单独数出来(判定见 isUnpricedRow:口径只有模型表那一份)。
  let unpricedRequests = 0;
  let unpricedCostUsd = 0;
  for (const row of args.rows) {
    if (!isUnpricedRow(row)) continue;
    unpricedRequests++;
    unpricedCostUsd = round10(unpricedCostUsd + row.costUsd);
  }

  const decisionCount = decisionRows.length;
  // 降级率的分母:判得出来的那些决策行(读不出来的不知道算不算降级,不算进去)。
  const readableCount = decisionCount - unknownCount;
  return {
    window: { fromMs, toMs, hours },
    totals: {
      requests: args.rows.length,
      decisions: decisionCount,
      executions: executionRows.length,
      errors: args.rows.filter((r) => r.status === 'error').length,
      costUsd: realUsdTotal,
      billedUsd: billedUsdTotal,
      unpricedRequests,
      unpricedCostUsd
    },
    decision: {
      count: decisionCount,
      aiCount,
      fallbackCount,
      // 分母是「判得出来的决策次数」。分母为 0 时降级率是 0(没决策就没有降级),不是 NaN。
      degradeRate: readableCount === 0 ? 0 : round4(fallbackCount / readableCount),
      unknownCount,
      cacheHitCount,
      byFallbackReason,
      byDifficulty,
      latencyMs: latencyStats(decisionLatencies)
    },
    execution: {
      count: executionRows.length,
      errorCount: executionErrorCount,
      byTier,
      byProvider,
      latencyMs: latencyStats(executionLatencies)
    },
    cost: {
      realUsdByKind,
      billedUsdByKind,
      realUsdTotal,
      billedUsdTotal
    }
  };
}

/** 保留 10 位小数 —— 一次决策才 $0.0000033,6 位会差 9%。 */
function round10(v: number): number {
  return Math.round(v * 1e10) / 1e10;
}

/** 保留 4 位小数(比率)。 */
function round4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}