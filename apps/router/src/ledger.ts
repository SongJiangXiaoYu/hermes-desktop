import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Role, Tier } from '@hermes/router-core';
import { saleAmountOf } from '@hermes/platform-core';
import { ACCOUNT_STATUS_ACTIVE, TOKEN_PREFIX, type LedgerKind } from './constants.js';
import { modelIdFor } from './models.js';
import { applyDirectCharge, applyRelease, applySettle } from './credits.js';
import { getPolicy } from './policy.js';

export interface AccountRow {
  id: string;
  label: string;
  token_hash: string;
  quota_usd: number;
  used_usd: number;
  /** 预扣中(冻结)的额度:钱还在用户名下,只是暂时不能花。 */
  held_usd: number;
  status: string;
}

export interface RequestInput {
  accountId: string;
  taskId: string;
  /**
   * 终端用户的 UID(客户端带来的那一个)。
   *
   * 平台侧按用户对账的唯一凭据:没有它,账本只能按账户聚合。
   * 没带就是空串 —— **不猜、不补**。
   */
  uid?: string;
  role: Role;
  tier: Tier;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  status: string;
  usageEstimated: boolean;
  /** 这一行是决策调用还是执行调用 —— 决定账本里怎么分类 */
  kind: LedgerKind;
  /** 执行行指向它依据的那次决策行;决策行本身是空串 */
  parentRequestId?: string;
  /** 决策元数据 JSON;只有决策行有 */
  decision?: string;
  /**
   * 命中缓存的输入 token 数(上游报了才记)。
   *
   * 留着它是为了将来能重算:没核对过官网缓存价时,命中部分按标准输入价记,
   * 那是多收用户的钱 —— 补上价格后可以按这一列重算,不用把历史账作废。
   */
  cacheReadTokens?: number;
  /**
   * 这次用的服务档:'standard' / 'priority'。
   *
   * 优先服务(官网口径:标准价的 1.5 倍)用一个独立的字段记着,
   * 金额本身已经是乘过倍率之后的数 —— 这一列是为了账本里看得见。
   */
  priorityTier?: string;
  /**
   * 这一次调用要不要计入用户的账。
   *
   * **不计的话**:明细里照实记真实成本(requests.cost_usd),
   * 但流水那一行记 0、余额也不涨 —— 那是服务方承担的成本
   * (托管模式下由服务方承担的决策开销,见规格 §14.1.3)。
   *
   * 不计也不能把明细里的成本改成 0:那是事实,不是账。
   */
  billToAccount?: boolean;
  error?: string;
  /**
   * 请求明细的行 id。不给就自己生成一个。
   *
   * 给它是为了让**预扣单**能指回这一行:预扣在发上游之前就写好了,
   * 结算/解冻时要能对上「这是哪一次调用的钱」。
   */
  requestId?: string;
  /**
   * 这次调用对应的预扣单(发上游之前占住的那一笔)。
   *
   * 给了就说明钱已经**冻结**着:记账时把它结掉 ——
   * 实扣就结算(退差退回去),没花钱就整笔解冻。
   * 结算与请求明细、应收流水、已用金额在**同一个事务**里。
   */
  holdId?: string;
}

/** 令牌只存摘要 —— 数据库被读走也换不出可用令牌。 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function mapAccount(row: Record<string, unknown>): AccountRow {
  return {
    id: String(row['id']),
    label: String(row['label'] ?? ''),
    token_hash: String(row['token_hash']),
    quota_usd: Number(row['quota_usd'] ?? 0),
    used_usd: Number(row['used_usd'] ?? 0),
    held_usd: Number(row['held_usd'] ?? 0),
    status: String(row['status'] ?? ACCOUNT_STATUS_ACTIVE)
  };
}

export function getAccount(db: DatabaseSync, id: string): AccountRow | null {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapAccount(row) : null;
}

export function findAccountByToken(db: DatabaseSync, token: string): AccountRow | null {
  const row = db.prepare('SELECT * FROM accounts WHERE token_hash = ?').get(hashToken(token)) as
    | Record<string, unknown>
    | undefined;
  return row ? mapAccount(row) : null;
}

/**
 * 按标签找账号(本地模式复用同一个账号用)。
 *
 * 取**最新的一个**:同一个标签可能有好几个(老版本建的、迁移过来的),
 * 复用最新的那个,别把用量记在一个早就弃用的账号上。
 */
export function findAccountByLabel(db: DatabaseSync, label: string): AccountRow | null {
  const row = db.prepare(
    'SELECT * FROM accounts WHERE label = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
  ).get(label) as Record<string, unknown> | undefined;
  return row ? mapAccount(row) : null;
}

/**
 * 给已有账号换一个新令牌,返回明文。
 *
 * 为什么需要这个:本地模式的宿主(桌面应用)每次启动都要一个能用的令牌,
 * 但令牌在库里**只存摘要** —— 存不下「上次那个令牌」。
 *
 * 所以做法是:复用同一个账号,每次启动轮换令牌。
 * 旧的令牌立刻作废 —— 上一轮那个令牌从别人手里流出去,这一轮已经用不了了。
 */
export function rotateToken(db: DatabaseSync, accountId: string): string {
  const token = TOKEN_PREFIX + randomUUID().replace(/-/g, '');
  const now = Date.now();
  const updated = db.prepare(
    'UPDATE accounts SET token_hash = ?, updated_at = ? WHERE id = ?'
  ).run(hashToken(token), now, accountId);
  if (Number(updated.changes) !== 1) {
    throw new Error('账号不存在,令牌没换成功: ' + accountId);
  }
  return token;
}

/** 建账号并发一个令牌。令牌只在返回值里出现一次,没有找回入口。 */
export function createAccount(
  db: DatabaseSync,
  opts: { label: string; quotaUsd: number }
): { account: AccountRow; token: string } {
  const id = randomUUID();
  const token = TOKEN_PREFIX + randomUUID().replace(/-/g, '');
  const now = Date.now();
  db.prepare(
    'INSERT INTO accounts(id,label,token_hash,quota_usd,used_usd,status,created_at,updated_at)' +
      ' VALUES(?,?,?,?,0,?,?,?)'
  ).run(id, opts.label, hashToken(token), opts.quotaUsd, ACCOUNT_STATUS_ACTIVE, now, now);
  const account = getAccount(db, id);
  if (!account) throw new Error('账号创建后读不出来');
  return { account, token };
}

/**
 * 记一次上游调用:requests 存明细,ledger 存流水,accounts.used_usd 累加。
 *
 * 决策那一跳也是一次上游调用 —— 走同一个 recordRequest,靠 kind 分开记账:
 * 决策费自己一行、自己一份金额,不并进执行费。
 *
 * 三处必须一起写 —— 只写 requests 就没法算「这个账号一共花了多少」。
 * 所以包在一个事务里:中途崩了要么全写进去,要么全没写,
 * 不能留下「有明细、没流水、用量没涨」这种对不上的账。
 */
export function recordRequest(
  db: DatabaseSync,
  account: AccountRow,
  input: Omit<RequestInput, 'accountId'>
): string {
  // 请求 id:调用方给了就用它(预扣单要指回这一行),没给就自己生成。
  const id = input.requestId ?? randomUUID();
  const now = Date.now();
  // 这次调用按哪个**售价倍率**算应收(平台策略)。
  //
  // **在这里算一次**:recordRequest 是记账的唯一入口,倍率在这里生效一次就够 ——
  // 散在别处各算一遍,迟早有一处忘了乘,账就静默地对不上。
  //
  // 倍率按**模型 id** 查策略(账本行里存的是上游模型名,要换算一次),
  // 换算与缺失兜底见下面 billed 那处。
  const modelId = modelIdFor(input.provider, input.model);
  const multiplier = modelId ? getPolicy(modelId, db).sale_multiplier : 1;
  db.exec('BEGIN');
  try {
    db.prepare(
      'INSERT INTO requests(id,account_id,task_id,uid,role,tier,provider,model,input_tokens,' +
        'output_tokens,cost_usd,sale_multiplier,latency_ms,usage_estimated,status,error,kind,' +
        'parent_request_id,decision,cache_read_tokens,priority_tier,created_at)' +
        ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(
      id,
      account.id,
      input.taskId,
      input.uid ?? '',
      input.role,
      input.tier,
      input.provider,
      input.model,
      input.inputTokens,
      input.outputTokens,
      // 成本:上游实收。**永远不乘倍率** —— 成本是事实,改了就没法对账。
      input.costUsd,
      // 这一行按哪个倍率算的应收(快照):平台之后改倍率,改的是以后的账。
      multiplier,
      input.latencyMs,
      input.usageEstimated ? 1 : 0,
      input.status,
      input.error ?? '',
      input.kind,
      input.parentRequestId ?? '',
      input.decision ?? '',
      input.cacheReadTokens ?? 0,
      input.priorityTier ?? '',
      now
    );
    // 计不计入用户的账:不计的话,流水记 0、余额不涨。
    // 明细里仍然是真实成本 —— 那是事实,不能因为不收就改成 0。
    //
    // **应收 = 成本 × 售价倍率**:倍率是平台定的价,只改「计给用户的钱」。
    // 成本那一列不碰 —— 成本是上游实收,乘了它就再也对不上上游账单,
    // 毛利(应收 − 成本)也就没法算了。
    //
    // 账本行里存的是**上游模型名**(MiniMax-M3.1-Flash),策略表的主键是
    // **模型 id**(minimax-m3)—— 要换算一次。modelIdFor 是唯一那份映射,
    // 这里不另写一遍;映射查不到(模型不在表里)→ 没有策略 → 倍率 1。
    const billed =
      input.billToAccount === false ? 0 : saleAmountOf(input.costUsd, multiplier);
    // 流水按 kind 分类:决策那一跳自己一行、自己一份金额,不并进执行费。
    db.prepare(
      'INSERT INTO ledger(account_id,request_id,kind,amount_usd,note,created_at) VALUES(?,?,?,?,?,?)'
    ).run(account.id, id, input.kind, billed, input.model, now);
    // 有预扣:那笔钱已经**冻结**着,现在把它结掉。
    //
    // **同一个事务**:请求明细 + 应收流水 + 已用金额 + 预扣结算,一起写。
    // 中途崩了要么全写进去、要么全没写 —— 不能留下
    // 「明细写了一半、冻结的钱没解开」这种对不上的账。
    if (input.holdId) {
      if (billed > 0) {
        // 真花了钱(哪怕是断流那半截):按实扣结算,多占的退回去(退差)。
        applySettle(db, { holdId: input.holdId, chargedUsd: billed, now });
      } else {
        // 一分钱没花(压根没跑起来):整笔解冻,用户的钱一分不少地回去。
        //
        // 托管模式下 billed 也会是 0(那一跳由服务方承担)——
        // 那也不该冻结用户的钱:用户没被收钱,冻结就该退。
        applyRelease(db, {
          holdId: input.holdId,
          reason: input.error || '本次调用未产生费用',
          now
        });
      }
    } else {
      const updated = db.prepare('UPDATE accounts SET used_usd = used_usd + ?, updated_at = ? WHERE id = ?')
        .run(billed, now, account.id);
      // 账号不存在却没报错,说明账已经对不上 —— 直接抛,别静默吞掉
      if (Number(updated.changes) !== 1) {
        throw new Error('账号不存在,用量没记上: ' + account.id);
      }
      // 没有预扣的直接扣款(比如决策那一跳)也要在**用户侧流水**里留一行:
      // 余额扣了钱、流水里却没有这一笔,用户看到的账就是假的。
      if (billed > 0) {
        applyDirectCharge(db, {
          accountId: account.id,
          chargedUsd: billed,
          ref: input.model,
          requestId: id,
          now
        });
      }
    }
    db.exec('COMMIT');
    return id;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 已经回滚过了 */ }
    throw err;
  }
}
