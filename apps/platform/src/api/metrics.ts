import type { DatabaseSync } from 'node:sqlite';
import { marginOf, marginRateOf, type PlatformMetricsView } from '@hermes/platform-core';
import {
  aggregateMetrics,
  isUnpricedRow,
  latencyStats,
  type LedgerRow,
  type MetricsRow
} from '../../../router/src/metrics.js';
import type { SqlValue } from '../db.js';

/**
 * 跨账户聚合看板。
 *
 * **口径只有一套**:aggregateMetrics(apps/router/src/metrics.ts)——
 * 平台直接复用这个纯函数,自己不另算一套。
 * 自己另算一套就会出现「同一个数在两个页面上不一样」,那是最难查的一类 bug。
 *
 * 两套金额口径严格分开:
 *   成本 = requests.cost_usd(上游实收,事实,永不乘倍率)
 *   应收 = ledger.amount_usd(计给用户,= 成本 × 售价倍率)
 *   毛利 = 应收 − 成本
 */

export interface DayPoint {
  day: string;
  requests: number;
  errors: number;
  decisions: number;
  fallbacks: number;
  costUsd: number;
  billedUsd: number;
  marginUsd: number;
  errorRate: number;
  degradeRate: number;
  p50: number;
  p95: number;
  /**
   * 这一天里「没核对过官网单价」的请求数。
   *
   * 它们的成本是 0 —— 那个 0 的意思是「不按价算」,不是「免费」。
   * 不数出来的话,看板上「成本 0 元」会被读成「这天白嫖」。
   */
  unpricedRequests: number;
}

export interface MetricsResult extends PlatformMetricsView {
  /** 按天的序列(看板画趋势用)。由同一批明细算出,与 totals 同源。 */
  series: DayPoint[];
}

function dayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

/** 明细行(与 aggregateMetrics 要的形状一致)。 */
interface RequestRow extends MetricsRow {
  day: string;
}

/** 流水行(带时间,用于按天汇总)。 */
interface LedgerDayRow extends LedgerRow {
  createdAt: number;
}

export function buildMetrics(
  db: DatabaseSync,
  opts: { hours?: number; accountId?: string }
): MetricsResult {
  const hours = opts.hours && opts.hours > 0 ? opts.hours : 0;
  const toMs = Date.now();
  const fromMs = hours > 0 ? toMs - hours * 3600_000 : 0;
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (opts.accountId) {
    where.push('account_id = ?');
    params.push(opts.accountId);
  }
  if (fromMs > 0) {
    where.push('created_at >= ?');
    params.push(fromMs);
  }
  const clause = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';

  const rawRows = db
    .prepare(
      'SELECT kind, tier, provider, status, latency_ms, cost_usd, created_at, decision, model' +
        ' FROM requests' + clause
    )
    .all(...params) as Array<Record<string, unknown>>;
  const rawLedger = db
    .prepare('SELECT kind, amount_usd, created_at FROM ledger' + clause)
    .all(...params) as Array<Record<string, unknown>>;

  const rows: RequestRow[] = rawRows.map((r) => ({
    kind: String(r['kind'] ?? ''),
    tier: String(r['tier'] ?? ''),
    provider: String(r['provider'] ?? ''),
    status: String(r['status'] ?? ''),
    latencyMs: Number(r['latency_ms'] ?? 0),
    costUsd: Number(r['cost_usd'] ?? 0),
    createdAt: Number(r['created_at'] ?? 0),
    decision: String(r['decision'] ?? ''),
    model: String(r['model'] ?? ''),
    day: dayKey(Number(r['created_at'] ?? 0))
  }));
  const ledgerRows: LedgerDayRow[] = rawLedger.map((r) => ({
    kind: String(r['kind'] ?? ''),
    amountUsd: Number(r['amount_usd'] ?? 0),
    createdAt: Number(r['created_at'] ?? 0)
  }));

  const metrics = aggregateMetrics({
    rows,
    ledgerRows,
    fromMs,
    toMs,
    hours
  });

  // ── 按天序列 ───────────────────────────────────────────────────────
  const days = new Map<string, DayPoint>();
  const dayLatency = new Map<string, number[]>();
  const dayDecisions = new Map<string, { ai: number; fallback: number; readable: number }>();
  for (const row of rows) {
    let point = days.get(row.day);
    if (!point) {
      point = {
        day: row.day,
        requests: 0,
        errors: 0,
        decisions: 0,
        fallbacks: 0,
        costUsd: 0,
        billedUsd: 0,
        marginUsd: 0,
        errorRate: 0,
        degradeRate: 0,
        p50: 0,
        p95: 0,
        unpricedRequests: 0
      };
      days.set(row.day, point);
      dayLatency.set(row.day, []);
      dayDecisions.set(row.day, { ai: 0, fallback: 0, readable: 0 });
    }
    point.requests++;
    point.costUsd = round10(point.costUsd + row.costUsd);
    if (row.status === 'error') point.errors++;
    // 没核对过官网单价的流量:成本是 0,但它是真实发生的请求 ——
    // 单独数出来,看板才不至于把「不按价算」显示成「消费 0 元」。
    if (isUnpricedRow(row)) point.unpricedRequests++;
    dayLatency.get(row.day)?.push(row.latencyMs);
    if (row.kind === 'decision') {
      point.decisions++;
      const rec = parseDecisionRecord(row.decision);
      const stat = dayDecisions.get(row.day);
      if (stat && rec) {
        stat.readable++;
        if (rec.source === 'ai') stat.ai++;
        else stat.fallback++;
      }
    }
  }
  for (const row of ledgerRows) {
    const key = dayKey(row.createdAt);
    const point = days.get(key);
    if (!point) continue;
    point.billedUsd = round10(point.billedUsd + row.amountUsd);
  }
  for (const [day, point] of days) {
    const stat = dayDecisions.get(day);
    point.fallbacks = stat?.fallback ?? 0;
    point.marginUsd = marginOf(point.billedUsd, point.costUsd);
    point.errorRate = point.requests > 0 ? round4(point.errors / point.requests) : 0;
    point.degradeRate = stat && stat.readable > 0 ? round4(stat.fallback / stat.readable) : 0;
    const lat = dayLatency.get(day) ?? [];
    point.p50 = latencyStats(lat).p50;
    point.p95 = latencyStats(lat).p95;
  }
  const series = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

  const billedUsd = metrics.totals.billedUsd;
  const costUsd = metrics.totals.costUsd;
  const requests = metrics.totals.requests;

  return {
    window: metrics.window,
    totals: {
      requests,
      decisions: metrics.totals.decisions,
      executions: metrics.totals.executions,
      errors: metrics.totals.errors,
      errorRate: requests > 0 ? round4(metrics.totals.errors / requests) : 0,
      costUsd,
      billedUsd,
      marginUsd: marginOf(billedUsd, costUsd),
      marginRate: marginRateOf(billedUsd, costUsd),
      // 金额三件套只反映已定价流量(未定价流量的成本按构造是 0),
      // 未定价的那部分单独报出来 —— 别让人把「不按价算」读成「白嫖」。
      unpricedRequests: metrics.totals.unpricedRequests,
      unpricedCostUsd: metrics.totals.unpricedCostUsd
    },
    decision: {
      count: metrics.decision.count,
      aiCount: metrics.decision.aiCount,
      fallbackCount: metrics.decision.fallbackCount,
      degradeRate: metrics.decision.degradeRate,
      unknownCount: metrics.decision.unknownCount,
      cacheHitCount: metrics.decision.cacheHitCount,
      byFallbackReason: metrics.decision.byFallbackReason,
      byDifficulty: metrics.decision.byDifficulty,
      latencyMs: metrics.decision.latencyMs
    },
    execution: {
      count: metrics.execution.count,
      errorCount: metrics.execution.errorCount,
      byTier: metrics.execution.byTier,
      byProvider: metrics.execution.byProvider,
      latencyMs: metrics.execution.latencyMs
    },
    cost: {
      realUsdByKind: metrics.cost.realUsdByKind,
      billedUsdByKind: metrics.cost.billedUsdByKind,
      realUsdTotal: metrics.cost.realUsdTotal,
      billedUsdTotal: metrics.cost.billedUsdTotal
    },
    series
  };
}

interface DecisionRecordView {
  source?: string;
}

function parseDecisionRecord(raw: string): DecisionRecordView | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v !== 'object') return null;
    return { source: typeof v['source'] === 'string' ? v.source : undefined };
  } catch {
    return null;
  }
}

function round10(v: number): number {
  return Math.round(v * 1e10) / 1e10;
}

function round4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}
