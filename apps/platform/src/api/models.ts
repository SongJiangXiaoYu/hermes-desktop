import type { DatabaseSync } from 'node:sqlite';
import { defaultPolicy, salePriceOf, type PlatformModelView } from '@hermes/platform-core';
import { ROUTER_MODELS, isModelPriced, upstreamKey } from '../../../router/src/models.js';
import { CNY_PER_USD } from '../../../../packages/router-core/src/pricing.js';
import { loadPolicies, upsertPolicy, type PolicyPatch } from '../policy.js';
import { loadManagedKeyViews } from '../keyring-bridge.js';
import type { RouterLive } from '../live.js';

/**
 * 模型池:静态目录(调度服务的模型表)+ 平台策略 + 运行态。
 *
 * **静态目录只有一个真源** —— apps/router/src/models.ts 的 ROUTER_MODELS。
 * 这里只读引用它,不抄一份:抄的那份改了,平台就会显示过时的价与错的可用性。
 */

/** 模型表里有没有这个 id(只认启用的那些 —— 退役的型号不在池子里)。 */
export function modelExists(id: string): boolean {
  return ROUTER_MODELS.some((m) => m.enabled && m.id === id);
}

/** 模型池视图。 */
export function listModels(db: DatabaseSync, live: RouterLive): PlatformModelView[] {
  const policies = loadPolicies(db);
  const managed = loadManagedKeyViews(db);
  const cooling = new Set(
    live.breakers.filter((b) => b.state === 'open').map((b) => b.provider)
  );
  return ROUTER_MODELS.filter((m) => m.enabled).map((m) => {
    const policy = policies.get(m.id) ?? defaultPolicy(m.id);
    const keyed = managed.has(m.provider) || upstreamKey(m.provider) !== '';
    const sale = salePriceOf(m.costIn, m.costOut, policy.sale_multiplier, CNY_PER_USD);
    return {
      id: m.id,
      provider: m.provider,
      model: m.model,
      tier: m.tier,
      desc: m.desc,
      source: m.source,
      currency: m.currency,
      costIn: m.costIn,
      costOut: m.costOut,
      cacheReadIn: m.cacheReadIn ?? null,
      ctxWindow: m.ctxWindow,
      supportsTools: m.supportsTools,
      priced: isModelPriced(m.provider, m.model),
      policy: {
        listed: policy.listed === 1,
        saleMultiplier: policy.sale_multiplier,
        grayPercent: policy.gray_percent,
        note: policy.note,
        updatedAt: policy.updated_at
      },
      sale: { costIn: sale.costIn, costOut: sale.costOut },
      live: { keyed, cooling: cooling.has(m.provider) }
    };
  });
}

/**
 * 改模型策略。只认 listed / sale_multiplier / gray_percent / note 四个字段,
 * 别的字段一律忽略(请求里多带字段不该改变行为)。
 */
export function patchModel(
  db: DatabaseSync,
  id: string,
  patch: PolicyPatch,
  live: RouterLive
): PlatformModelView | null {
  if (!modelExists(id)) return null;
  upsertPolicy(db, id, patch);
  return listModels(db, live).find((m) => m.id === id) ?? null;
}
