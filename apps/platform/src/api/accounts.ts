import type { DatabaseSync } from 'node:sqlite';
import type { PlatformAccountView } from '@hermes/platform-core';
import { createAccount, getAccount, rotateToken } from '../../../router/src/ledger.js';
import { balanceOf, rechargeCredits } from '../../../router/src/credits.js';
import type { SqlValue } from '../db.js';

/**
 * 账户视图与操作。
 *
 * 令牌只在**创建**与**轮换**那一次以明文出现 —— 库里只存 sha256 摘要
 * (hashToken 在 apps/router/src/ledger.ts,这里是同一份口径)。
 */

/** 账户列表:额度、已用、请求数、UID、最后调用时间。 */
export function listAccounts(db: DatabaseSync): PlatformAccountView[] {
  const accounts = db
    .prepare(
      'SELECT id, label, status, quota_usd, used_usd, held_usd, created_at FROM accounts ORDER BY created_at DESC, rowid DESC'
    )
    .all() as Array<Record<string, unknown>>;
  const counts = db
    .prepare(
      'SELECT account_id, COUNT(*) AS n, MAX(created_at) AS last_at FROM requests GROUP BY account_id'
    )
    .all() as Array<Record<string, unknown>>;
  const uids = db
    .prepare("SELECT DISTINCT account_id, uid FROM requests WHERE uid <> '' ORDER BY uid")
    .all() as Array<Record<string, unknown>>;

  const countMap = new Map<string, { n: number; lastAt: number }>();
  for (const row of counts) {
    countMap.set(String(row['account_id']), {
      n: Number(row['n'] ?? 0),
      lastAt: Number(row['last_at'] ?? 0)
    });
  }
  const uidMap = new Map<string, string[]>();
  for (const row of uids) {
    const accountId = String(row['account_id']);
    const uid = String(row['uid']);
    const list = uidMap.get(accountId) ?? [];
    list.push(uid);
    uidMap.set(accountId, list);
  }

  return accounts.map((row) => {
    const id = String(row['id']);
    const quotaUsd = Number(row['quota_usd'] ?? 0);
    const usedUsd = Number(row['used_usd'] ?? 0);
    const heldUsd = Number(row['held_usd'] ?? 0);
    const stat = countMap.get(id);
    return {
      id,
      label: String(row['label'] ?? ''),
      status: String(row['status'] ?? 'active'),
      quotaUsd,
      usedUsd,
      // 可用 = 总额 − 已用 − 冻结(冻结的那部分还在用户名下,只是暂时不能花)。
      remainingUsd:
        Math.round(Math.max(quotaUsd - usedUsd - heldUsd, 0) * 1e6) / 1e6,
      heldUsd,
      requests: stat?.n ?? 0,
      uids: uidMap.get(id) ?? [],
      lastRequestAt: stat?.lastAt ?? 0,
      createdAt: Number(row['created_at'] ?? 0)
    };
  });
}

/**
 * 充值入账 —— **支付对账验签之后**调它给账户加钱。
 *
 * 这一层只管「账加对了」,**不管钱怎么来的**:支付渠道、回调验签、
 * 对账清算那是支付对账那族的事。它们验完签、把订单号给我们,
 * 我们按订单号幂等地入账。
 *
 * 幂等按 (ref, requestId) 查:同一个订单重复回调,只入账一次。
 * 不幂等就是最典型的重复入账 —— 用户付一次钱到账两次。
 */
export function creditAccount(
  db: DatabaseSync,
  id: string,
  input: { amountUsd: number; ref: string; requestId: string }
): { ok: true; amountUsd: number; balanceAfter: number; replayed: boolean } | { ok: false; error: string } {
  const account = getAccount(db, id);
  if (!account) return { ok: false, error: '账户不存在:' + id };
  // 幂等:同一笔订单已经入过账,就别再加一次。
  if (input.ref !== '' || input.requestId !== '') {
    const row = db
      .prepare(
        'SELECT amount_usd, balance_after FROM credit_ledger' +
          " WHERE account_id = ? AND type = 'recharge' AND ref = ? AND request_id = ? LIMIT 1"
      )
      .get(id, input.ref, input.requestId) as Record<string, unknown> | undefined;
    if (row) {
      return {
        ok: true,
        // 充值行记在 amount_usd(charged_usd 对充值行恒为 0):
        // 读错列会让「重复请求返回同一结果」变成返回 0 元。
        amountUsd: Number(row['amount_usd'] ?? 0),
        balanceAfter: Number(row['balance_after'] ?? 0),
        replayed: true
      };
    }
  }
  const credited = rechargeCredits(db, {
    accountId: id,
    amountUsd: input.amountUsd,
    ref: input.ref,
    requestId: input.requestId
  });
  if (!credited.ok) return { ok: false, error: credited.error };
  return {
    ok: true,
    amountUsd: credited.amountUsd,
    balanceAfter: credited.balanceAfter,
    replayed: false
  };
}

/** 账户当前的余额四件套(总额/已用/冻结/可用)。 */
export function accountBalance(db: DatabaseSync, id: string): ReturnType<typeof balanceOf> | null {
  if (!getAccount(db, id)) return null;
  return balanceOf(db, id);
}

/** 新建账户。返回明文令牌(只此一次)。 */
export function createPlatformAccount(
  db: DatabaseSync,
  label: string,
  quotaUsd: number
): { account: PlatformAccountView; token: string } {
  const created = createAccount(db, { label, quotaUsd });
  const view = listAccounts(db).find((a) => a.id === created.account.id);
  if (!view) throw new Error('账户创建后读不出来');
  return { account: view, token: created.token };
}

/** 改账户:标签 / 额度 / 状态。 */
export function patchAccount(
  db: DatabaseSync,
  id: string,
  patch: { label?: string; quotaUsd?: number; status?: 'active' | 'suspended' }
): PlatformAccountView | null {
  const existing = db.prepare('SELECT id FROM accounts WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!existing) return null;
  const sets: string[] = [];
  const params: SqlValue[] = [];
  if (patch.label !== undefined) {
    sets.push('label = ?');
    params.push(patch.label);
  }
  if (patch.quotaUsd !== undefined) {
    sets.push('quota_usd = ?');
    params.push(patch.quotaUsd);
  }
  if (patch.status !== undefined) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  if (sets.length === 0) {
    return listAccounts(db).find((a) => a.id === id) ?? null;
  }
  sets.push('updated_at = ?');
  params.push(Date.now());
  params.push(id);
  db.prepare('UPDATE accounts SET ' + sets.join(', ') + ' WHERE id = ?').run(...params);
  return listAccounts(db).find((a) => a.id === id) ?? null;
}

/** 轮换令牌。返回新的明文令牌(只此一次,旧的立刻作废)。 */
export function rotateAccountToken(
  db: DatabaseSync,
  id: string
): { account: PlatformAccountView; token: string } {
  const token = rotateToken(db, id);
  const view = listAccounts(db).find((a) => a.id === id);
  if (!view) throw new Error('账户不存在,令牌没换成功: ' + id);
  return { account: view, token };
}
