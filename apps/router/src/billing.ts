/**
 * 决策费（路由开销）的计费口径。
 *
 * **拍板（2026-11-23,规格 §14.1.3）**：**决策开销不向用户单独收费** ——
 * 路由决策是服务本身,把它单独列成一项收费 = 对内部实现收费;
 * 而且短问答时它比执行费还贵(实测 $0.000043 vs $0.000027),账单结构是反的。
 *
 * 但成本要**如实记**:决策那一跳真实花了多少 token、多少钱,明细里照实写
 * (运营方看得到真实成本),不做假账。
 *
 * 两种模式的差别只在「算不算进用户的账」:
 *   local  —— 用户自己的 key:那笔钱已经从他口袋里出去了 → 计入额度(防跑飞);
 *   hosted —— 运营方的 key:是服务方的成本 → 不计入用户的账。
 */
import {
  BILLING_MODE_HOSTED,
  BILLING_MODE_LOCAL,
  DEFAULT_BILLING_MODE,
  DEFAULT_MAX_OUTPUT_TOKENS,
  LEDGER_KIND_DECISION,
  type LedgerKind
} from './constants.js';
import { costOf, type ModelSpec } from '@hermes/router-core';
import { saleAmountOf } from '@hermes/platform-core';

export type BillingMode = typeof BILLING_MODE_LOCAL | typeof BILLING_MODE_HOSTED;

/**
 * 这一次调用要不要计入用户的账。
 *
 * 托管模式下,决策那一跳由服务方承担 —— 不进用户的账。
 * 其余情况都进:本地模式它花的是用户自己的钱。
 */
export function isBillable(kind: LedgerKind, mode: BillingMode): boolean {
  if (mode === BILLING_MODE_HOSTED && kind === LEDGER_KIND_DECISION) return false;
  return true;
}

export type BillingModeResult =
  | { ok: true; value: BillingMode }
  | { ok: false; error: string };

/**
 * 额度校验的结果。
 *
 * 超额就拒:托管模式下花的是**运营方的钱**,不拒就是直接漏钱。
 */
export interface QuotaStatus {
  /** 还能不能花 */
  ok: boolean;
  quotaUsd: number;
  usedUsd: number;
  /** 还能花多少(不会算成负数) */
  remainingUsd: number;
  /** 不能花的原因(能花时是空串) */
  reason: string;
}

/**
 * 这个账号还能不能花钱。
 *
 * 查的是**计入用户账的花费** —— 托管模式下决策开销由服务方承担,
 * 那一部分不算用户的额度(账本里已经这么记了,这里跟它对齐)。
 *
 * 额度用完或超出就拒:哪怕还差 0.000001 美元,也拒 —— 剩下的这点钱
 * 连一次调用都不够,放过去只是让用户拿到一次半截的失败。
 */
export function checkQuota(account: { quota_usd: number; used_usd: number }): QuotaStatus {
  const quotaUsd = Number(account.quota_usd);
  const usedUsd = Number(account.used_usd);
  const remaining = quotaUsd - usedUsd;
  // 余量不到 1e-9 美元就当用完了:那点钱连一次调用都不够,
  // 放过去只是让用户拿到一次半截的失败。账上的数保留 10 位小数,
  // 所以比较时留一点容差,免得浮点噪声决定生死。
  if (usedUsd + 1e-9 >= quotaUsd) {
    return {
      ok: false,
      quotaUsd,
      usedUsd,
      remainingUsd: Math.max(remaining, 0),
      reason: '额度已用完'
    };
  }
  return {
    ok: true,
    quotaUsd,
    usedUsd,
    remainingUsd: Math.max(remaining, 0),
    reason: ''
  };
}

/**
 * 这次调用**最坏情况下**要花多少钱(按应收口径)。
 *
 * 预扣要的是上限:输入按实际估算,输出按客户端要的 max_tokens 上限
 * (没给就按默认上限)。少预扣了就可能并发超支 —— 那是漏钱口子。
 *
 * 按**应收**口径(成本 × 售价倍率)冻结:冻结的和最后扣的是同一笔钱,
 * 口径必须一致,不然退差会算错(冻结的是成本、扣的是应收,退差就成负的)。
 */
export function estimateHoldUsd(
  spec: ModelSpec,
  usage: { inputTokens: number; maxOutputTokens: number; priority?: boolean },
  multiplier: number
): number {
  const cost = costOf(spec, {
    inputTokens: usage.inputTokens,
    outputTokens: usage.maxOutputTokens,
    priority: usage.priority ?? false
  });
  return saleAmountOf(cost, multiplier);
}

/**
 * 输入 token 的估算口径。
 *
 * 全仓只有这一份:上游没报 usage 时的兜底估算也用它 ——
 * 两处各估一遍,预扣的数与结算的数就对不上。
 */
export function estimateInputTokens(messages: unknown): number {
  return Math.ceil(JSON.stringify(messages ?? []).length / 4);
}

/**
 * 这次最多能输出多少 token:客户端给了 max_tokens 就按它,没给按默认上限。
 */
export function maxOutputTokensOf(body: unknown): number {
  const raw = (body as { max_tokens?: unknown } | undefined)?.max_tokens;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * 解析计费模式。
 *
 * 只认 local / hosted;写错的一律报错退出 ——
 * 默默当成默认模式,可能让该由服务方承担的决策开销被算到用户头上。
 */
export function parseBillingMode(raw: string | undefined): BillingModeResult {
  if (raw === undefined || raw.trim() === '') {
    return { ok: true, value: DEFAULT_BILLING_MODE };
  }
  const v = raw.trim().toLowerCase();
  if (v === BILLING_MODE_LOCAL) return { ok: true, value: BILLING_MODE_LOCAL };
  if (v === BILLING_MODE_HOSTED) return { ok: true, value: BILLING_MODE_HOSTED };
  return {
    ok: false,
    error: '--billing-mode 只接受 ' + BILLING_MODE_LOCAL + ' 或 ' + BILLING_MODE_HOSTED +
      ',当前是: ' + raw
  };
}
