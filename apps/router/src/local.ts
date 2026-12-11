/**
 * 本地模式:给宿主进程(桌面应用)一个能直接用的账号与令牌。
 *
 * 要解决的问题:托管调度服务是「另开一个命令签令牌、人工复制粘贴」。
 * 桌面应用内嵌调度服务时这条路走不通 —— 没有人在终端里复制令牌,
 * 用户也不该为了用 AI 去终端里敲命令。
 *
 * 做法:**复用同一个本地账号**,每次启动**轮换令牌**。
 * 明文令牌只出现在启动握手那一行里(宿主进程读完就走),库里始终只有摘要。
 *
 * 为什么每次都轮换:上一轮那个令牌要是流到别人手里,这一轮它已经用不了了。
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  createAccount,
  findAccountByLabel,
  getAccount,
  rotateToken,
  type AccountRow
} from './ledger.js';
import { ACCOUNT_STATUS_ACTIVE, LOCAL_ACCOUNT_LABEL, LOCAL_ACCOUNT_QUOTA_USD } from './constants.js';

export interface LocalAccount {
  account: AccountRow;
  /** 令牌明文 —— 只在这里与握手那一行出现,库里存的是摘要 */
  token: string;
}

/**
 * 拿到本地账号与一个能用的令牌。
 *
 * 已有本地账号 → 复用它并轮换令牌;没有 → 建一个。
 * 已有但被停用的 → 不复用,建一个新的(停用状态不是这里能解释清楚的,
 * 硬复用会拿到一个 403 的令牌,用户看到的是「账号已停用」,却不知道自己做了什么)。
 */
export function ensureLocalAccount(
  db: DatabaseSync,
  opts: { label?: string; quotaUsd?: number } = {}
): LocalAccount {
  const label = opts.label ?? LOCAL_ACCOUNT_LABEL;
  const quotaUsd = opts.quotaUsd ?? LOCAL_ACCOUNT_QUOTA_USD;
  const existing = findAccountByLabel(db, label);
  if (existing && existing.status === ACCOUNT_STATUS_ACTIVE) {
    const token = rotateToken(db, existing.id);
    return { account: getAccount(db, existing.id) ?? existing, token };
  }
  const created = createAccount(db, { label, quotaUsd });
  return { account: created.account, token: created.token };
}
