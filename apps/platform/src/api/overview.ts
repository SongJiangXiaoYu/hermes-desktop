import type { DatabaseSync } from 'node:sqlite';
import { marginOf, marginRateOf, type PlatformOverview } from '@hermes/platform-core';
import { aggregateMetrics } from '../../../router/src/metrics.js';
import { listModels } from './models.js';
import { listProviders } from './providers.js';
import type { RouterLive } from '../live.js';

/**
 * 总览:账户、金额、流量、模型、供应商。
 *
 * 金额两套口径分列(成本 / 应收),毛利 = 应收 − 成本。
 * 流量口径与 apps/router/src/metrics.ts 的 aggregateMetrics 一致(直接复用)。
 */
export function buildOverview(db: DatabaseSync, live: RouterLive): PlatformOverview {
  const accounts = db
    .prepare('SELECT status, quota_usd, used_usd FROM accounts')
    .all() as Array<Record<string, unknown>>;
  let quotaUsd = 0;
  let usedUsd = 0;
  let active = 0;
  let suspended = 0;
  for (const row of accounts) {
    quotaUsd += Number(row['quota_usd'] ?? 0);
    usedUsd += Number(row['used_usd'] ?? 0);
    if (String(row['status'] ?? 'active') === 'active') active++;
    else suspended++;
  }

  const costRows = db
    .prepare('SELECT cost_usd FROM requests')
    .all() as Array<Record<string, unknown>>;
  const billedRows = db
    .prepare('SELECT amount_usd FROM ledger')
    .all() as Array<Record<string, unknown>>;
  const costUsd = round10(costRows.reduce((sum, r) => sum + Number(r['cost_usd'] ?? 0), 0));
  const billedUsd = round10(billedRows.reduce((sum, r) => sum + Number(r['amount_usd'] ?? 0), 0));

  const metricRows = db
    .prepare(
      'SELECT kind, tier, provider, model, status, latency_ms, cost_usd, created_at, decision FROM requests'
    )
    .all() as Array<Record<string, unknown>>;
  const metricLedger = db
    .prepare('SELECT kind, amount_usd FROM ledger')
    .all() as Array<Record<string, unknown>>;
  const metrics = aggregateMetrics({
    rows: metricRows.map((r) => ({
      kind: String(r['kind'] ?? ''),
      tier: String(r['tier'] ?? ''),
      provider: String(r['provider'] ?? ''),
      // model 要带上:没有模型名就判不出「这一跳有没有按价算」。
      model: String(r['model'] ?? ''),
      status: String(r['status'] ?? ''),
      latencyMs: Number(r['latency_ms'] ?? 0),
      costUsd: Number(r['cost_usd'] ?? 0),
      createdAt: Number(r['created_at'] ?? 0),
      decision: String(r['decision'] ?? '')
    })),
    ledgerRows: metricLedger.map((r) => ({
      kind: String(r['kind'] ?? ''),
      amountUsd: Number(r['amount_usd'] ?? 0)
    })),
    fromMs: 0,
    toMs: Date.now(),
    hours: 0
  });

  const requests = metrics.totals.requests;
  const models = listModels(db, live);
  const providers = listProviders(db, live);

  return {
    accounts: {
      total: accounts.length,
      active,
      suspended,
      quotaUsd: round10(quotaUsd),
      usedUsd: round10(usedUsd),
      remainingUsd: round10(quotaUsd - usedUsd)
    },
    money: {
      billedUsd,
      costUsd,
      marginUsd: marginOf(billedUsd, costUsd),
      marginRate: marginRateOf(billedUsd, costUsd)
    },
    traffic: {
      requests,
      decisions: metrics.totals.decisions,
      executions: metrics.totals.executions,
      errors: metrics.totals.errors,
      errorRate: requests > 0 ? round4(metrics.totals.errors / requests) : 0,
      degradeRate: metrics.decision.degradeRate
    },
    models: {
      total: models.length,
      listed: models.filter((m) => m.policy.listed).length,
      hidden: models.filter((m) => !m.policy.listed).length
    },
    providers: {
      total: providers.length,
      keyed: providers.filter((p) => p.keyStatus !== 'none').length,
      cooling: providers.filter((p) => p.breakers.some((b) => b.state === 'open')).length
    },
    window: { fromMs: 0, toMs: Date.now(), hours: 0 }
  };
}

function round10(v: number): number {
  return Math.round(v * 1e10) / 1e10;
}

function round4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}
