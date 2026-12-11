import type { DatabaseSync } from 'node:sqlite';
import {
  defaultPolicy,
  validateGrayPercent,
  validateSaleMultiplier,
  type PlatformPolicyRow
} from '@hermes/platform-core';

/**
 * 平台策略行的读写。
 *
 * 策略表里**没有这一行 = 默认行为**(上架、倍率 1.0、灰度 100%)。
 * 平台不跑、策略表为空时,调度服务的行为与上线前逐字节一致 —— 这是首版最重要的安全性质。
 */

const SELECT_COLUMNS =
  'model_id, listed, sale_multiplier, gray_percent, note, updated_at';

function mapRow(row: Record<string, unknown>): PlatformPolicyRow {
  const modelId = String(row['model_id']);
  return {
    model_id: modelId,
    listed: Number(row['listed'] ?? 1),
    sale_multiplier: Number(row['sale_multiplier'] ?? 1),
    gray_percent: Number(row['gray_percent'] ?? 100),
    note: String(row['note'] ?? ''),
    updated_at: Number(row['updated_at'] ?? 0)
  };
}

/** 读全部策略行(按 model_id 索引)。 */
export function loadPolicies(db: DatabaseSync): Map<string, PlatformPolicyRow> {
  const rows = db
    .prepare('SELECT ' + SELECT_COLUMNS + ' FROM platform_policy')
    .all() as Array<Record<string, unknown>>;
  const out = new Map<string, PlatformPolicyRow>();
  for (const row of rows) {
    const policy = mapRow(row);
    out.set(policy.model_id, policy);
  }
  return out;
}

/** 读一行策略;没有就用默认值兜底。 */
export function getPolicy(db: DatabaseSync, modelId: string): PlatformPolicyRow {
  const row = db
    .prepare('SELECT ' + SELECT_COLUMNS + ' FROM platform_policy WHERE model_id = ?')
    .get(modelId) as Record<string, unknown> | undefined;
  if (!row) return defaultPolicy(modelId);
  return mapRow(row);
}

/** 策略的可改字段。只认这四个 —— 别的字段一律忽略。 */
export interface PolicyPatch {
  listed?: boolean;
  saleMultiplier?: number;
  grayPercent?: number;
  note?: string;
}

/**
 * 策略写错了 —— 调用方要**拒绝**,不要默默写进去。
 *
 * 为什么值得专门一个类型:售价倍率 ≤ 0 时,应收会变成 0(白送),
 * 一次误操作就是实打实的漏钱。灰度百分比写 150 也没意义 ——
 * 那不是「放量 150%」,那是写错了。
 *
 * 错在这里要**报错**,不能夹逼:夹成合法值等于把「你写错了」
 * 伪装成「你写对了」,运营不会知道自己改出了什么问题。
 */
export type PolicyValidationError = { ok: false; error: string };
export type PolicyValidation = { ok: true } | PolicyValidationError;

/**
 * 售价倍率的合法范围 —— **真源在 @hermes/platform-core**。
 *
 * 这里不再另写一份:平台服务与平台契约包各写一份的话,
 * 改了一边另一边就成了漏钱口子(下限被放宽 → 白送;上限被放宽 → 999 倍)。
 */
export { MAX_SALE_MULTIPLIER, MIN_SALE_MULTIPLIER } from '@hermes/platform-core';

/**
 * 校验一份策略补丁。
 *
 * 只校验**这次真的要改的字段**:没带的字段不参与 ——
 * 否则「只改备注」也会因为库里存着历史脏值而写不进去。
 */
export function validatePolicyPatch(patch: PolicyPatch): PolicyValidation {
  if (patch.saleMultiplier !== undefined) {
    // 范围判定只有一份(platform-core 的 validateSaleMultiplier):
    // 平台服务、平台契约包、这里 —— 三处各判一次,迟早有一处把下限放宽了。
    const checked = validateSaleMultiplier(patch.saleMultiplier);
    if (!checked.ok) return { ok: false, error: checked.error };
  }
  if (patch.grayPercent !== undefined) {
    // 灰度范围也走同一份口径(platform-core)。
    const checked = validateGrayPercent(patch.grayPercent);
    if (!checked.ok) return { ok: false, error: checked.error };
  }
  if (patch.note !== undefined && patch.note.length > 200) {
    return { ok: false, error: '备注最多 200 字' };
  }
  return { ok: true };
}

/** 写一行策略(不存在就建)。返回落库后的那一行。 */
export function upsertPolicy(db: DatabaseSync, modelId: string, patch: PolicyPatch): PlatformPolicyRow {
  const cur = getPolicy(db, modelId);
  const next: PlatformPolicyRow = {
    model_id: modelId,
    listed: patch.listed === undefined ? cur.listed : patch.listed ? 1 : 0,
    sale_multiplier: patch.saleMultiplier === undefined ? cur.sale_multiplier : patch.saleMultiplier,
    gray_percent: patch.grayPercent === undefined ? cur.gray_percent : patch.grayPercent,
    note: patch.note === undefined ? cur.note : patch.note,
    updated_at: Date.now()
  };
  db.prepare(
    'INSERT INTO platform_policy(model_id, listed, sale_multiplier, gray_percent, note, updated_at)' +
      ' VALUES(?,?,?,?,?,?)' +
      ' ON CONFLICT(model_id) DO UPDATE SET' +
      ' listed=excluded.listed, sale_multiplier=excluded.sale_multiplier,' +
      ' gray_percent=excluded.gray_percent, note=excluded.note, updated_at=excluded.updated_at'
  ).run(
    next.model_id,
    next.listed,
    next.sale_multiplier,
    next.gray_percent,
    next.note,
    next.updated_at
  );
  return next;
}

/** 供应商策略行(并发上限)。 */
export function loadProviderConcurrency(db: DatabaseSync): Map<string, number> {
  const rows = db
    .prepare('SELECT provider, max_concurrency FROM platform_provider')
    .all() as Array<Record<string, unknown>>;
  const out = new Map<string, number>();
  for (const row of rows) out.set(String(row['provider']), Number(row['max_concurrency'] ?? 0));
  return out;
}
