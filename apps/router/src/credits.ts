/**
 * 积分账本核心 —— 预扣 → 结算 → 退差 → 解冻。
 *
 * **这一份是唯一的实现**:调度服务(自己调上游)与平台用户接口
 * (用户端自己调上游、来平台报用量)都走它。两处各写一套,
 * 迟早有一处算错 —— 而算错的那处就是用户的账。
 *
 * 钱的四个数:
 *   quota_usd  总额度(授予/充值的)
 *   used_usd   已结算花掉的
 *   held_usd   预扣中、还没结算的
 *   可用 = quota − used − held
 *
 * 预扣的钱**还在用户名下**:它只是被占住了。结算才真正扣掉,
 * 失败时整笔退回。所以「可用」不能把冻结的部分算进来,
 * 也不能把它当成花掉了。
 *
 * 流水(credit_ledger)记的是**每一次钱包变动**,带符号:
 *   recharge +X         充值入账
 *   hold    −X          预扣(占住)
 *   settle  +(冻结 − 实扣)  结算:退差的部分回到可用
 *   release +X          解冻(全额退回)
 *   refund  +X          退款
 * 「预扣 + 结算」两行合起来 = −实扣;「预扣 + 解冻」合起来 = 0。
 *
 * ⚠ 与 platform 的**应收账本**(ledger 表 / requests 表)是**两本账**:
 *   - 那一本记平台内部的应收(成本 × 倍率),毛利看板读它;
 *   - 这一本记用户的钱包变动,用户界面读它。
 *   两本账各有各的用途,不要合并 —— 合了就没法分别回答
 *   「平台赚了多少」与「用户钱包现在什么样」。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  CREDIT_KIND_HOLD,
  CREDIT_KIND_RECHARGE,
  CREDIT_KIND_REFUND,
  CREDIT_KIND_RELEASE,
  CREDIT_KIND_SETTLE,
  availableUsdOf,
  roundUsd
} from '@hermes/platform-core';

/** 预扣单状态:还占着。 */
export const HOLD_STATUS_HELD = 'held';
/** 预扣单状态:已结算(冻结转实扣)。 */
export const HOLD_STATUS_SETTLED = 'settled';
/** 预扣单状态:已解冻(钱整笔退回)。 */
export const HOLD_STATUS_RELEASED = 'released';

/**
 * 预扣单的有效期(毫秒)。
 *
 * 15 分钟:一次模型调用(决策 3 秒 + 执行)用不了这么久;
 * 超时没结算的预扣会被自动解冻 —— 不能把用户的钱永久锁住,
 * 锁住的表现就是「明明有余额却说余额不足」。
 */
export const HOLD_TTL_MS = 15 * 60 * 1000;

/** 积分账本两张表的 DDL。真源只有这一处(调度服务与平台进程建的是同一个库)。 */
export const CREDIT_TABLE_STATEMENTS: string[] = [
  "CREATE TABLE IF NOT EXISTS holds (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '', ref TEXT NOT NULL DEFAULT '', amount_usd REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'held', actual_usd REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, settled_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS credit_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, type TEXT NOT NULL, amount_usd REAL NOT NULL DEFAULT 0, charged_usd REAL NOT NULL DEFAULT 0, refunded_usd REAL NOT NULL DEFAULT 0, balance_after REAL NOT NULL DEFAULT 0, ref TEXT NOT NULL DEFAULT '', hold_id TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)"
];

/** 积分账本的索引。 */
export const CREDIT_INDEXES: Array<{ name: string; table: string; columns: string[] }> = [
  { name: 'idx_holds_account', table: 'holds', columns: ['account_id', 'created_at'] },
  { name: 'idx_credit_ledger_account', table: 'credit_ledger', columns: ['account_id', 'created_at'] }
];

/** 账户的余额四件套。 */
export interface AccountBalance {
  quotaUsd: number;
  usedUsd: number;
  heldUsd: number;
  /** 可用 = 总额 − 已用 − 冻结 */
  availableUsd: number;
}

/** 一行积分流水。 */
export interface CreditLedgerRow {
  id: number;
  accountId: string;
  type: string;
  /** 钱包变化(带符号) */
  amountUsd: number;
  /** 实扣(结算行才有) */
  chargedUsd: number;
  /** 退回(结算行的退差) */
  refundedUsd: number;
  /** 这一笔之后的可用余额 */
  balanceAfter: number;
  ref: string;
  holdId: string;
  requestId: string;
  note: string;
  createdAt: number;
}

/** 预扣结果:成了 / 没成。 */
export type HoldResult =
  | {
      ok: true;
      /** 预扣单 id;金额为 0 时是空串(没占住钱,也就没有单) */
      holdId: string;
      amountUsd: number;
      balanceAfter: number;
      expiresAt: number;
    }
  | {
      ok: false;
      code: 'insufficient_balance' | 'invalid_amount';
      error: string;
      requiredUsd: number;
      availableUsd: number;
    };

/** 结算结果。 */
export type SettleResult =
  | { ok: true; holdId: string; chargedUsd: number; refundedUsd: number; balanceAfter: number }
  | { ok: false; code: 'hold_not_found' | 'hold_state' | 'invalid_amount'; error: string };

/** 解冻结果。 */
export type ReleaseResult =
  | { ok: true; holdId: string; releasedUsd: number; balanceAfter: number }
  | { ok: false; code: 'hold_not_found' | 'hold_state' | 'invalid_amount'; error: string };

/** 在一个事务里跑一段写操作;出错回滚,不让账停在半截。 */
function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已经回滚过了 */
    }
    throw err;
  }
}

/** 读账户的余额四件套。 */
export function balanceOf(db: DatabaseSync, accountId: string): AccountBalance {
  const row = db
    .prepare('SELECT quota_usd, used_usd, held_usd FROM accounts WHERE id = ?')
    .get(accountId) as Record<string, unknown> | undefined;
  const quotaUsd = Number(row?.['quota_usd'] ?? 0);
  const usedUsd = Number(row?.['used_usd'] ?? 0);
  const heldUsd = Number(row?.['held_usd'] ?? 0);
  return { quotaUsd, usedUsd, heldUsd, availableUsd: availableUsdOf({ quotaUsd, usedUsd, heldUsd }) };
}

interface HoldRow {
  id: string;
  account_id: string;
  request_id: string;
  ref: string;
  amount_usd: number;
  status: string;
}

function getHold(db: DatabaseSync, holdId: string): HoldRow | null {
  if (!holdId) return null;
  const row = db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    id: String(row['id']),
    account_id: String(row['account_id']),
    request_id: String(row['request_id'] ?? ''),
    ref: String(row['ref'] ?? ''),
    amount_usd: Number(row['amount_usd'] ?? 0),
    status: String(row['status'] ?? HOLD_STATUS_HELD)
  };
}

/**
 * 写一笔预扣。**调用方必须已经开着事务。**
 *
 * 为什么要拆成「低层 + 高层」两层:
 * 调度服务那一路要把「请求明细 + 应收流水 + 已用金额 + 这次预扣的结算」
 * 放在**同一个事务**里(账不能对不上),所以它需要能塞进自己事务的版本。
 * 平台用户接口那一路是一次独立操作,用自己开事务的高层版本。
 * 规则只有这一份,事务边界按调用场景分。
 */
export function applyHold(
  db: DatabaseSync,
  input: {
    accountId: string;
    amountUsd: number;
    ref: string;
    requestId: string;
    ttlMs: number;
    now: number;
  }
): { holdId: string; expiresAt: number } {
  const holdId = randomUUID();
  const amount = roundUsd(input.amountUsd);
  const expiresAt = input.now + input.ttlMs;
  db.prepare(
    'INSERT INTO holds(id,account_id,request_id,ref,amount_usd,status,actual_usd,created_at,expires_at,settled_at)' +
      " VALUES(?,?,?,?,?,?,0,?,?,0)"
  ).run(
    holdId,
    input.accountId,
    input.requestId,
    input.ref,
    amount,
    HOLD_STATUS_HELD,
    input.now,
    expiresAt
  );
  db.prepare('UPDATE accounts SET held_usd = held_usd + ?, updated_at = ? WHERE id = ?').run(
    amount,
    input.now,
    input.accountId
  );
  const bal = balanceOf(db, input.accountId);
  db.prepare(
    'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
      'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    input.accountId,
    CREDIT_KIND_HOLD,
    -amount,
    0,
    0,
    bal.availableUsd,
    input.ref,
    holdId,
    input.requestId,
    '',
    input.now
  );
  return { holdId, expiresAt };
}

/**
 * 写一笔结算。**调用方必须已经开着事务。**
 *
 * 实扣 charged 从「冻结」转到「已用」:冻结 −X、已用 +charged。
 * 退差 = 冻结 − 实扣(实扣超过冻结时退差为 0,超支那一部分照实记)。
 */
export function applySettle(
  db: DatabaseSync,
  input: { holdId: string; chargedUsd: number; note?: string; now: number }
): { chargedUsd: number; refundedUsd: number } {
  const hold = getHold(db, input.holdId);
  if (!hold) throw new Error('预扣单不存在:' + input.holdId);
  if (hold.status !== HOLD_STATUS_HELD) {
    throw new Error('预扣单已经' + hold.status + '过了,不能重复结算:' + input.holdId);
  }
  const held = roundUsd(hold.amount_usd);
  const charged = roundUsd(Math.max(Number(input.chargedUsd) || 0, 0));
  const refunded = charged < held ? roundUsd(held - charged) : 0;
  db.prepare(
    'UPDATE accounts SET used_usd = used_usd + ?, held_usd = held_usd - ?, updated_at = ? WHERE id = ?'
  ).run(charged, held, input.now, hold.account_id);
  db.prepare('UPDATE holds SET status = ?, actual_usd = ?, settled_at = ? WHERE id = ?').run(
    HOLD_STATUS_SETTLED,
    charged,
    input.now,
    hold.id
  );
  const bal = balanceOf(db, hold.account_id);
  db.prepare(
    'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
      'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    hold.account_id,
    CREDIT_KIND_SETTLE,
    refunded,
    charged,
    refunded,
    bal.availableUsd,
    hold.ref,
    hold.id,
    hold.request_id,
    input.note ?? '',
    input.now
  );
  return { chargedUsd: charged, refundedUsd: refunded };
}

/**
 * 写一笔解冻。**调用方必须已经开着事务。**
 *
 * released 是退回去的额度:不传就是整笔退回(失败兜底走这条)。
 */
export function applyRelease(
  db: DatabaseSync,
  input: { holdId: string; releasedUsd?: number; reason?: string; now: number }
): { releasedUsd: number } {
  const hold = getHold(db, input.holdId);
  if (!hold) throw new Error('预扣单不存在:' + input.holdId);
  if (hold.status !== HOLD_STATUS_HELD) {
    throw new Error('预扣单已经' + hold.status + '过了,不能重复解冻:' + input.holdId);
  }
  const held = roundUsd(hold.amount_usd);
  const released =
    input.releasedUsd === undefined ? held : roundUsd(Math.min(input.releasedUsd, held));
  db.prepare('UPDATE accounts SET held_usd = held_usd - ?, updated_at = ? WHERE id = ?').run(
    released,
    input.now,
    hold.account_id
  );
  db.prepare('UPDATE holds SET status = ?, settled_at = ? WHERE id = ?').run(
    HOLD_STATUS_RELEASED,
    input.now,
    hold.id
  );
  const bal = balanceOf(db, hold.account_id);
  db.prepare(
    'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
      'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    hold.account_id,
    CREDIT_KIND_RELEASE,
    released,
    0,
    released,
    bal.availableUsd,
    hold.ref,
    hold.id,
    hold.request_id,
    input.reason ?? '',
    input.now
  );
  return { releasedUsd: released };
}

/**
 * 预扣一笔(自己开事务)。
 *
 * 余额不够就**拒绝**,不留半截账:拒绝的理由是这一类失败最常见的成因
 * (用户没充值),但界面必须显示「可用余额 + 需要多少」,而不是一句「失败」。
 */
export function holdCredits(
  db: DatabaseSync,
  input: { accountId: string; amountUsd: number; ref?: string; requestId?: string; ttlMs?: number }
): HoldResult {
  const amount = roundUsd(Number(input.amountUsd));
  if (!Number.isFinite(amount) || amount < 0) {
    return {
      ok: false,
      code: 'invalid_amount',
      error: '预扣金额必须是一个非负数字',
      requiredUsd: 0,
      availableUsd: balanceOf(db, input.accountId).availableUsd
    };
  }
  // 金额为 0 = 这一跳不按价算(未定价的模型):不占钱,也就没有单。
  if (amount === 0) {
    return {
      ok: true,
      holdId: '',
      amountUsd: 0,
      balanceAfter: balanceOf(db, input.accountId).availableUsd,
      expiresAt: 0
    };
  }
  // 先把过期没结算的预扣解冻:不然用户明明有钱却看着像余额不足。
  expireStaleHolds(db);
  const bal = balanceOf(db, input.accountId);
  if (amount > bal.availableUsd + 1e-12) {
    return {
      ok: false,
      code: 'insufficient_balance',
      error:
        '可用余额不足:可用 ' +
        bal.availableUsd.toFixed(10) +
        ' USD,本次需要 ' +
        amount.toFixed(10) +
        ' USD',
      requiredUsd: amount,
      availableUsd: bal.availableUsd
    };
  }
  const now = Date.now();
  return inTransaction(db, () => {
    const applied = applyHold(db, {
      accountId: input.accountId,
      amountUsd: amount,
      ref: input.ref ?? '',
      requestId: input.requestId ?? '',
      ttlMs: input.ttlMs ?? HOLD_TTL_MS,
      now
    });
    return {
      ok: true,
      holdId: applied.holdId,
      amountUsd: amount,
      balanceAfter: balanceOf(db, input.accountId).availableUsd,
      expiresAt: applied.expiresAt
    };
  });
}

/**
 * 结算一笔预扣(自己开事务)。
 *
 * 同一个预扣单只能结算一次 —— 第二次调用会拿到 hold_state,
 * 不会重复扣钱(一次调用扣两次钱,是最难查的那种账错)。
 */
export function settleHold(
  db: DatabaseSync,
  input: { holdId: string; actualUsd: number }
): SettleResult {
  const amount = Number(input.actualUsd);
  if (!Number.isFinite(amount) || amount < 0) {
    return { ok: false, code: 'invalid_amount', error: '结算金额必须是一个非负数字' };
  }
  const hold = getHold(db, input.holdId);
  if (!hold) {
    return { ok: false, code: 'hold_not_found', error: '预扣单不存在:' + input.holdId };
  }
  if (hold.status !== HOLD_STATUS_HELD) {
    return {
      ok: false,
      code: 'hold_state',
      error: '预扣单已经' + hold.status + '过了,不能重复结算'
    };
  }
  return inTransaction(db, () => {
    const applied = applySettle(db, { holdId: input.holdId, chargedUsd: amount, now: Date.now() });
    return {
      ok: true,
      holdId: input.holdId,
      chargedUsd: applied.chargedUsd,
      refundedUsd: applied.refundedUsd,
      balanceAfter: balanceOf(db, hold.account_id).availableUsd
    };
  });
}

/** 解冻一笔预扣(自己开事务)。失败兜底走这里:钱整笔退回。 */
export function releaseHold(
  db: DatabaseSync,
  input: { holdId: string; amountUsd?: number; reason?: string }
): ReleaseResult {
  const hold = getHold(db, input.holdId);
  if (!hold) {
    return { ok: false, code: 'hold_not_found', error: '预扣单不存在:' + input.holdId };
  }
  if (hold.status !== HOLD_STATUS_HELD) {
    return {
      ok: false,
      code: 'hold_state',
      error: '预扣单已经' + hold.status + '过了,不能重复解冻'
    };
  }
  return inTransaction(db, () => {
    const applied = applyRelease(db, {
      holdId: input.holdId,
      ...(input.amountUsd === undefined ? {} : { releasedUsd: input.amountUsd }),
      reason: input.reason ?? '',
      now: Date.now()
    });
    return {
      ok: true,
      holdId: input.holdId,
      releasedUsd: applied.releasedUsd,
      balanceAfter: balanceOf(db, hold.account_id).availableUsd
    };
  });
}
/**
 * 充值入账(自己开事务)。
 *
 * 总额度增加,流水记一笔入账。幂等由调用方保证(按订单号去重),
 * 这一层只管账不错。
 */
export function rechargeCredits(
  db: DatabaseSync,
  input: { accountId: string; amountUsd: number; ref?: string; requestId?: string }
): { ok: true; amountUsd: number; balanceAfter: number } | { ok: false; error: string } {
  const amount = roundUsd(Number(input.amountUsd));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, error: '充值金额必须是一个大于 0 的数字' };
  }
  const now = Date.now();
  return inTransaction(db, () => {
    db.prepare('UPDATE accounts SET quota_usd = quota_usd + ?, updated_at = ? WHERE id = ?').run(
      amount,
      now,
      input.accountId
    );
    const bal = balanceOf(db, input.accountId);
    db.prepare(
      'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
        'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      input.accountId,
      CREDIT_KIND_RECHARGE,
      amount,
      0,
      0,
      bal.availableUsd,
      input.ref ?? '',
      '',
      input.requestId ?? '',
      '',
      now
    );
    return { ok: true, amountUsd: amount, balanceAfter: bal.availableUsd };
  });
}

/**
 * 解冻所有超时没结算的预扣,返回解冻了几笔。
 *
 * 不做这件事的后果:用户的钱被锁在「冻结」里,界面上显示余额不足,
 * 用户以为自己没钱了 —— 其实那笔钱还是他的,只是没人来结算。
 */
export function expireStaleHolds(db: DatabaseSync, nowMs?: number): number {
  const now = nowMs ?? Date.now();
  const rows = db
    .prepare('SELECT id FROM holds WHERE status = ? AND expires_at <= ?')
    .all(HOLD_STATUS_HELD, now) as Array<{ id: string }>;
  let released = 0;
  for (const row of rows) {
    try {
      const r = releaseHold(db, { holdId: String(row['id']), reason: '预扣超时自动解冻' });
      if (r.ok) released++;
    } catch {
      // 单笔解冻失败不影响其它笔:下一轮再来。
    }
  }
  return released;
}

/**
 * 积分流水(按时间正序)。
 *
 * 正序而不是倒序:流水是给人看的账,从头读到尾才对得上
 * 「充了多少、花了多少、现在还剩多少」。
 */
export function listCreditLedger(
  db: DatabaseSync,
  opts: { accountId?: string; limit?: number } = {}
): CreditLedgerRow[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.accountId) {
    where.push('account_id = ?');
    params.push(opts.accountId);
  }
  const clause = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : 200;
  const rows = db
    .prepare(
      'SELECT id,account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,ref,hold_id,' +
        'request_id,note,created_at FROM credit_ledger' +
        clause +
        ' ORDER BY id ASC LIMIT ?'
    )
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: Number(row['id']),
    accountId: String(row['account_id']),
    type: String(row['type']),
    amountUsd: Number(row['amount_usd'] ?? 0),
    chargedUsd: Number(row['charged_usd'] ?? 0),
    refundedUsd: Number(row['refunded_usd'] ?? 0),
    balanceAfter: Number(row['balance_after'] ?? 0),
    ref: String(row['ref'] ?? ''),
    holdId: String(row['hold_id'] ?? ''),
    requestId: String(row['request_id'] ?? ''),
    note: String(row['note'] ?? ''),
    createdAt: Number(row['created_at'] ?? 0)
  }));
}


/**
 * 写一笔**没有预扣**的直接扣款。**调用方必须已经开着事务,并且已经
 * 把 used_usd 加上了**(否则 balance_after 会是扣款前的值)。
 *
 * 什么时候会走到这里:决策那一跳(它在选型之前,还不知道用哪个模型,
 * 没法预扣)、以及任何「直接调用、没有占位」的扣款。
 *
 * 为什么它也要写一行:用户侧流水必须能解释用户的余额 ——
 * 余额扣了钱、流水里却没有这一笔,用户看到的账就是假的。
 *
 * 金额是负的:这是一笔直接支出,不是「退差」。
 */
export function applyDirectCharge(
  db: DatabaseSync,
  input: {
    accountId: string;
    chargedUsd: number;
    ref?: string;
    requestId?: string;
    note?: string;
    now: number;
  }
): { chargedUsd: number } {
  const charged = roundUsd(Math.max(Number(input.chargedUsd) || 0, 0));
  const bal = balanceOf(db, input.accountId);
  db.prepare(
    'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
      'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    input.accountId,
    CREDIT_KIND_SETTLE,
    -charged,
    charged,
    0,
    bal.availableUsd,
    input.ref ?? '',
    '',
    input.requestId ?? '',
    input.note ?? '',
    input.now
  );
  return { chargedUsd: charged };
}

/**
 * 写一笔退款。**调用方必须已经开着事务。**
 *
 * 钱包方向:回补(credit)=给用户加回去;扣回(debit)=把这笔充值发放的积分收回。
 *
 * 两种方向都会在 credit_ledger 留下一行 type='refund',流水金额带符号:
 * 回补是正、扣回是负。
 *
 * 为什么记账行号要返回去:退款单(support_refund)要指回账本那一行,
 * 客服跟用户对账时能直接查那一行 —— 「退了多少」有据可查,
 * 而不是客服自己说退了多少。
 */
export function applyRefund(
  db: DatabaseSync,
  input: {
    accountId: string;
    amountUsd: number;
    direction: 'credit' | 'debit';
    ref?: string;
    requestId?: string;
    reason?: string;
    now: number;
  }
): { amountUsd: number; balanceAfter: number; ledgerId: number } {
  const amount = roundUsd(Math.max(Number(input.amountUsd) || 0, 0));
  if (input.direction === 'credit') {
    db.prepare('UPDATE accounts SET quota_usd = quota_usd + ?, updated_at = ? WHERE id = ?').run(
      amount,
      input.now,
      input.accountId
    );
  } else {
    db.prepare('UPDATE accounts SET quota_usd = quota_usd - ?, updated_at = ? WHERE id = ?').run(
      amount,
      input.now,
      input.accountId
    );
  }
  const bal = balanceOf(db, input.accountId);
  const info = db
    .prepare(
      'INSERT INTO credit_ledger(account_id,type,amount_usd,charged_usd,refunded_usd,balance_after,' +
        'ref,hold_id,request_id,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      input.accountId,
      CREDIT_KIND_REFUND,
      input.direction === 'credit' ? amount : -amount,
      0,
      0,
      bal.availableUsd,
      input.ref ?? '',
      '',
      input.requestId ?? '',
      input.reason ?? '',
      input.now
    );
  return { amountUsd: amount, balanceAfter: bal.availableUsd, ledgerId: Number(info.lastInsertRowid) };
}

/** 退款结果。 */
export type RefundResult =
  | {
      ok: true;
      amountUsd: number;
      balanceAfter: number;
      ledgerId: number;
      /** 这次是不是重复请求(幂等重放)。 */
      replayed: boolean;
    }
  | {
      ok: false;
      code: 'invalid_amount' | 'insufficient_balance' | 'account_missing';
      error: string;
      requiredUsd?: number;
      availableUsd?: number;
    };

/**
 * 退款(自己开事务)。
 *
 * 幂等:同一个 requestId 再来一次,返回当初那一笔,**不重复退**。
 * 重复退款是真金白银的损失 —— 用户点两次「申请退款」就到账两次。
 *
 * 扣回(recharge 退款)会检查可用余额:积分已经被花掉了还照样把钱退出去,
 * 平台就亏了。所以余额不够时**拒绝并说清还差多少**,不硬扣成负数。
 */
export function refundCredits(
  db: DatabaseSync,
  input: {
    accountId: string;
    amountUsd: number;
    direction: 'credit' | 'debit';
    ref?: string;
    requestId?: string;
    reason?: string;
  }
): RefundResult {
  const amount = roundUsd(Number(input.amountUsd));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, code: 'invalid_amount', error: '退款金额必须是一个大于 0 的数字' };
  }
  const account = db.prepare('SELECT id FROM accounts WHERE id = ?').get(input.accountId) as
    | Record<string, unknown>
    | undefined;
  if (!account) {
    return { ok: false, code: 'account_missing', error: '账户不存在:' + input.accountId };
  }
  // 幂等:同一 requestId 已经退过,返回当初那一笔。
  if (input.requestId) {
    const prior = db
      .prepare(
        'SELECT id, amount_usd, balance_after FROM credit_ledger WHERE account_id = ? AND type = ? AND request_id = ? LIMIT 1'
      )
      .get(input.accountId, CREDIT_KIND_REFUND, input.requestId) as
      | Record<string, unknown>
      | undefined;
    if (prior) {
      return {
        ok: true,
        amountUsd: Math.abs(Number(prior['amount_usd'] ?? 0)),
        balanceAfter: Number(prior['balance_after'] ?? 0),
        ledgerId: Number(prior['id'] ?? 0),
        replayed: true
      };
    }
  }
  if (input.direction === 'debit') {
    const bal = balanceOf(db, input.accountId);
    if (bal.availableUsd < amount) {
      return {
        ok: false,
        code: 'insufficient_balance',
        error:
          '可用余额不足,扣回 ' +
          amount +
          ' 需要账户里有这笔未消费的积分(当前可用 ' +
          bal.availableUsd +
          ')',
        requiredUsd: amount,
        availableUsd: bal.availableUsd
      };
    }
  }
  const now = Date.now();
  return inTransaction(db, () => {
    const written = applyRefund(db, {
      accountId: input.accountId,
      amountUsd: amount,
      direction: input.direction,
      ...(input.ref === undefined ? {} : { ref: input.ref }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      now
    });
    return {
      ok: true as const,
      amountUsd: written.amountUsd,
      balanceAfter: written.balanceAfter,
      ledgerId: written.ledgerId,
      replayed: false
    };
  });
}
/** 积分流水类型的展示名。 */
export function creditKindLabel(kind: string): string {
  if (kind === CREDIT_KIND_RECHARGE) return '充值';
  if (kind === CREDIT_KIND_HOLD) return '预扣';
  if (kind === CREDIT_KIND_SETTLE) return '结算';
  if (kind === CREDIT_KIND_RELEASE) return '解冻';
  if (kind === 'refund') return '退款';
  return kind || '未知';
}

