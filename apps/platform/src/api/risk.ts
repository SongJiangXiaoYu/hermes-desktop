/**
 * 风控 —— 平台侧实现。
 *
 * 这一族回答三个问题:
 *   1. **命中了什么**(kind):越权访问 / 异常刷量 / 连续失败重试 / 支付回调滥用;
 *   2. **怎么处置的**(action):记录放行 / 限流 / 拦截;
 *   3. **误伤了怎么办**(appeal_path):用户能提工单申诉,客服判误伤后恢复。
 *
 * 硬规矩:
 *   · **命中不许静默丢弃** —— 每次命中都落表,原因是人能读懂的中文句子;
 *   · **拦截必须告诉用户怎么办** —— 没有申诉路径的拦截是坏设计:
 *     用户只知道「失败了」,既不知道为什么,也不知道找谁;
 *   · **误伤要留档** —— resolution='dismissed' 的记录不删,它量的是规则准不准;
 *   · **隐私不进风控表** —— 这里只记结构化事实(类型/计数/账号),
 *     不记请求原文、不记用户输入内容。
 *
 * 判定口径在 @hermes/platform-core 的 support.ts(纯函数,可单测),
 * 这里只负责落表与查询。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  RISK_ACTION_LABELS,
  RISK_APPEAL_PATH,
  RISK_KIND_LABELS,
  RISK_RESOLUTION_LABELS,
  RISK_SEVERITY_LABELS,
  SUPPORT_RISK_EVENT_TABLE,
  isRiskKind,
  isRiskResolution,
  type RiskAction,
  type RiskKind,
  type RiskResolution,
  type RiskSeverity,
  type RiskVerdict
} from '@hermes/platform-core';

/** 风控事件视图。 */
export interface RiskEventView {
  id: string;
  accountId: string;
  uid: string;
  kind: RiskKind;
  kindLabel: string;
  severity: RiskSeverity;
  severityLabel: string;
  action: RiskAction;
  actionLabel: string;
  /** 可读原因(给用户看的那一句)。 */
  reason: string;
  /** 恢复路径:误伤了怎么申诉。 */
  appealPath: string;
  resolution: RiskResolution;
  resolutionLabel: string;
  /** 关联的申诉工单号。 */
  ticketId: string;
  blockedUntil: number;
  createdAt: number;
  updatedAt: number;
}

function toRiskView(row: Record<string, unknown>): RiskEventView {
  const rawKind = String(row['kind'] ?? '');
  const kind: RiskKind = isRiskKind(rawKind) ? rawKind : 'abnormal_params';
  const rawAction = String(row['action'] ?? 'log');
  const action: RiskAction =
    rawAction === 'throttle' || rawAction === 'block' ? rawAction : 'log';
  const rawSeverity = String(row['severity'] ?? 'low');
  const severity: RiskSeverity =
    rawSeverity === 'high' || rawSeverity === 'medium' ? rawSeverity : 'low';
  const rawRes = String(row['resolution'] ?? 'open');
  const resolution: RiskResolution = isRiskResolution(rawRes) ? rawRes : 'open';
  return {
    id: String(row['id']),
    accountId: String(row['account_id'] ?? ''),
    uid: String(row['uid'] ?? ''),
    kind,
    kindLabel: RISK_KIND_LABELS[kind],
    severity,
    severityLabel: RISK_SEVERITY_LABELS[severity],
    action,
    actionLabel: RISK_ACTION_LABELS[action],
    reason: String(row['reason'] ?? ''),
    appealPath: String(row['appeal_path'] ?? ''),
    resolution,
    resolutionLabel: RISK_RESOLUTION_LABELS[resolution],
    ticketId: String(row['ticket_id'] ?? ''),
    blockedUntil: Number(row['blocked_until'] ?? 0),
    createdAt: Number(row['created_at'] ?? 0),
    updatedAt: Number(row['updated_at'] ?? 0)
  };
}

/** 落一条风控事件。 */
export function recordRiskEvent(
  db: DatabaseSync,
  input: {
    accountId: string;
    uid: string;
    verdict: RiskVerdict;
    ticketId?: string;
  }
): RiskEventView {
  const now = Date.now();
  const id = 'rk_' + randomUUID().slice(0, 8);
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_RISK_EVENT_TABLE +
      '(id,account_id,uid,kind,severity,action,reason,appeal_path,resolution,ticket_id,blocked_until,created_at,updated_at)' +
      ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id,
    input.accountId,
    input.uid,
    input.verdict.kind,
    input.verdict.severity,
    input.verdict.action,
    input.verdict.reason,
    input.verdict.appealPath || RISK_APPEAL_PATH,
    'open',
    input.ticketId ?? '',
    input.verdict.blockedUntil,
    now,
    now
  );
  const row = db.prepare('SELECT * FROM ' + SUPPORT_RISK_EVENT_TABLE + ' WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return toRiskView(row ?? {});
}

/** 风控事件列表(可按账户/状态过滤)。 */
export function listRiskEvents(
  db: DatabaseSync,
  opts: { accountId?: string; resolution?: string; limit?: number } = {}
): RiskEventView[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.accountId) {
    where.push('account_id = ?');
    params.push(opts.accountId);
  }
  if (opts.resolution) {
    where.push('resolution = ?');
    params.push(opts.resolution);
  }
  const clause = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : 200;
  const rows = db
    .prepare(
      'SELECT * FROM ' + SUPPORT_RISK_EVENT_TABLE + clause + ' ORDER BY created_at DESC LIMIT ?'
    )
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(toRiskView);
}

/** 单条风控事件。 */
export function getRiskEvent(db: DatabaseSync, id: string): RiskEventView | null {
  const row = db.prepare('SELECT * FROM ' + SUPPORT_RISK_EVENT_TABLE + ' WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? toRiskView(row) : null;
}

/**
 * 这个账号现在是不是处于拦截中。
 *
 * 判「拦截中」只看两件事:**action='block' 且还没到 blocked_until**,
 * 以及**resolution 不是 dismissed**(误伤判定了就不该再拦)。
 * resolved(判定风险成立)仍然拦 —— 那说明确实是它。
 */
export function activeBlockOf(
  db: DatabaseSync,
  accountId: string,
  now: number
): RiskEventView | null {
  const rows = db
    .prepare(
      'SELECT * FROM ' +
        SUPPORT_RISK_EVENT_TABLE +
        " WHERE account_id = ? AND action = 'block' AND resolution <> 'dismissed' ORDER BY created_at DESC"
    )
    .all(accountId) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const view = toRiskView(row);
    if (view.blockedUntil > now) return view;
  }
  return null;
}

/**
 * 申诉:用户对某次风控命中提申诉。
 *
 * 动作有两件:把事件标成 appealing,并把关联工单号记上去。
 * 客服在工单里判完,再调 resolveRiskEvent 落最终结论。
 */
export function appealRiskEvent(
  db: DatabaseSync,
  input: { id: string; ticketId: string; actor: string }
): { ok: true; event: RiskEventView } | { ok: false; error: string } {
  const event = getRiskEvent(db, input.id);
  if (!event) return { ok: false, error: '风控事件不存在:' + input.id };
  if (event.resolution === 'dismissed' || event.resolution === 'resolved') {
    return { ok: false, error: '这次命中已经有结论了(' + event.resolutionLabel + '),不需要再申诉' };
  }
  const now = Date.now();
  db.prepare(
    'UPDATE ' +
      SUPPORT_RISK_EVENT_TABLE +
      ' SET resolution = ?, ticket_id = ?, updated_at = ? WHERE id = ?'
  ).run('appealing', input.ticketId, now, input.id);
  const updated = getRiskEvent(db, input.id);
  if (!updated) return { ok: false, error: '风控事件写入后读不出来' };
  return { ok: true, event: updated };
}

/**
 * 判定结论:resolved(确实是风险) / dismissed(误伤,已恢复)。
 *
 * 判 dismissed 时**解除拦截**:把 blocked_until 清零,
 * 之后 activeBlockOf 就不再拦这个账号 —— 这就是误伤的恢复路径。
 */
export function resolveRiskEvent(
  db: DatabaseSync,
  input: { id: string; resolution: string; note: string }
): { ok: true; event: RiskEventView } | { ok: false; error: string } {
  if (input.resolution !== 'resolved' && input.resolution !== 'dismissed') {
    return { ok: false, error: '结论只能是 resolved 或 dismissed' };
  }
  const event = getRiskEvent(db, input.id);
  if (!event) return { ok: false, error: '风控事件不存在:' + input.id };
  const now = Date.now();
  if (input.resolution === 'dismissed') {
    db.prepare(
      'UPDATE ' + SUPPORT_RISK_EVENT_TABLE +
        ' SET resolution = ?, blocked_until = 0, updated_at = ? WHERE id = ?'
    ).run('dismissed', now, input.id);
  } else {
    db.prepare(
      'UPDATE ' + SUPPORT_RISK_EVENT_TABLE + ' SET resolution = ?, updated_at = ? WHERE id = ?'
    ).run('resolved', now, input.id);
  }
  const updated = getRiskEvent(db, input.id);
  if (!updated) return { ok: false, error: '风控事件写入后读不出来' };
  return { ok: true, event: updated };
}
