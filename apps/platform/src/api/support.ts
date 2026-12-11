/**
 * 客服工单 · 退款 · 发票 —— 平台侧实现。
 *
 * 这一层是**运营支撑层**的落点:
 *   · 工单:受理、分类、处理记录、状态流转(状态机在 @hermes/platform-core 的 support.ts);
 *   · 退款:真退积分 —— 写 credit_ledger(type='refund'),账本与额度一起动;
 *   · 发票:按账期聚合账单 + 开票申请与状态流转。
 *
 * 硬规矩(来自运营支撑层的验收口径):
 *   1. **退款必须真退积分**,不能只记一条状态 —— 账本行号要能查。
 *   2. **误伤可申诉**:用户能对某次命中提工单,客服判误伤后恢复。
 *   3. **日志里不许出现用户隐私原文**:工单正文只进工单表,风控事件只记结构化原因。
 *
 * 与其它族的关系:账本写入一律走 apps/router/src/credits.ts(唯一口径),
 * 这里不自己算钱。风控那一族在同目录的 risk.ts。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  INVOICE_STATUS_LABELS,
  REFUND_KIND_LABELS,
  SUPPORT_INVOICE_TABLE,
  SUPPORT_REFUND_TABLE,
  SUPPORT_TICKET_EVENT_TABLE,
  SUPPORT_TICKET_TABLE,
  TICKET_CATEGORY_LABELS,
  TICKET_STATUS_LABELS,
  canTransition,
  isInvoiceStatus,
  isRefundKind,
  isTicketCategory,
  isTicketStatus,
  suggestTicketCategory,
  validateInvoiceRequest,
  validateRefundAmount,
  type InvoiceStatus,
  type RefundKind,
  type TicketCategory,
  type TicketStatus
} from '@hermes/platform-core';
import { balanceOf, refundCredits } from '../../../router/src/credits.js';
/* ── 工单 ─────────────────────────────────────────────────────────── */

/** 工单视图(给用户与客服看的同一份形状)。 */
export interface SupportTicketView {
  id: string;
  /** 所属账户 —— 运营侧退款要按它找账本。 */
  accountId: string;
  category: TicketCategory;
  categoryLabel: string;
  status: TicketStatus;
  statusLabel: string;
  priority: string;
  subject: string;
  body: string;
  reply: string;
  ref: string;
  refunded: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number;
  /** 处理记录(时间线)。 */
  events: Array<{
    kind: string;
    fromStatus: string;
    toStatus: string;
    actor: string;
    message: string;
    createdAt: number;
  }>;
}

/** 读一行工单。 */
export function ticketRow(db: DatabaseSync, id: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM ' + SUPPORT_TICKET_TABLE + ' WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
}

/** 工单的处理记录(时间线,正序)。 */
export function ticketEvents(db: DatabaseSync, ticketId: string): SupportTicketView['events'] {
  const rows = db
    .prepare(
      'SELECT kind, from_status, to_status, actor, message, created_at FROM ' +
        SUPPORT_TICKET_EVENT_TABLE + ' WHERE ticket_id = ? ORDER BY id ASC'
    )
    .all(ticketId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    kind: String(r['kind'] ?? ''),
    fromStatus: String(r['from_status'] ?? ''),
    toStatus: String(r['to_status'] ?? ''),
    actor: String(r['actor'] ?? ''),
    message: String(r['message'] ?? ''),
    createdAt: Number(r['created_at'] ?? 0)
  }));
}

/** 行 → 视图。 */
export function toTicketView(db: DatabaseSync, row: Record<string, unknown>): SupportTicketView {
  const rawCategory = String(row['category'] ?? 'other');
  const rawStatus = String(row['status'] ?? 'open');
  const category: TicketCategory = isTicketCategory(rawCategory) ? rawCategory : 'other';
  const status: TicketStatus = isTicketStatus(rawStatus) ? rawStatus : 'open';
  return {
    id: String(row['id']),
    accountId: String(row['account_id'] ?? ''),
    category,
    categoryLabel: TICKET_CATEGORY_LABELS[category],
    status,
    statusLabel: TICKET_STATUS_LABELS[status],
    priority: String(row['priority'] ?? 'normal'),
    subject: String(row['subject'] ?? ''),
    body: String(row['body'] ?? ''),
    reply: String(row['reply'] ?? ''),
    ref: String(row['ref'] ?? ''),
    refunded: Number(row['refunded'] ?? 0),
    createdAt: Number(row['created_at'] ?? 0),
    updatedAt: Number(row['updated_at'] ?? 0),
    closedAt: Number(row['closed_at'] ?? 0),
    events: ticketEvents(db, String(row['id']))
  };
}

/** 工单列表(按账户过滤 —— 用户只看自己的)。 */
export function listSupportTickets(
  db: DatabaseSync,
  opts: { accountId?: string; status?: string; limit?: number } = {}
): SupportTicketView[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.accountId) {
    where.push('account_id = ?');
    params.push(opts.accountId);
  }
  if (opts.status) {
    where.push('status = ?');
    params.push(opts.status);
  }
  const clause = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : 100;
  const rows = db
    .prepare('SELECT * FROM ' + SUPPORT_TICKET_TABLE + clause + ' ORDER BY created_at DESC LIMIT ?')
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => toTicketView(db, r));
}

/** 单张工单(可按账户过滤:拿别人的单子返回 null)。 */
export function getSupportTicket(
  db: DatabaseSync,
  id: string,
  accountId?: string
): SupportTicketView | null {
  const row = ticketRow(db, id);
  if (!row) return null;
  if (accountId !== undefined && String(row['account_id'] ?? '') !== accountId) return null;
  return toTicketView(db, row);
}

/** 建工单的结果。 */
export type CreateTicketResult =
  | { ok: true; ticket: SupportTicketView }
  | { ok: false; error: string };

/**
 * 建工单。
 *
 * 分类:给了就用给的,没给就按内容给个**建议**(关键词命中);
 * 都没有就落 'other' —— 猜一个具体分类比说「其它」更糟。
 *
 * 优先级只接受三个值,其它一律 normal —— 优先级是给客服看的,
 * 随便填就失去意义了。
 */
export function createSupportTicket(
  db: DatabaseSync,
  input: {
    accountId: string;
    uid: string;
    subject: string;
    body: string;
    category?: string;
    priority?: string;
    ref?: string;
  }
): CreateTicketResult {
  const subject = (input.subject ?? '').trim();
  const body = (input.body ?? '').trim();
  if (subject === '') return { ok: false, error: '工单标题不能为空' };
  if (body === '') return { ok: false, error: '工单内容不能为空' };
  const given = input.category ?? '';
  const category: TicketCategory = isTicketCategory(given)
    ? given
    : suggestTicketCategory(subject + ' ' + body);
  const priority =
    input.priority === 'low' || input.priority === 'high' || input.priority === 'normal'
      ? input.priority
      : 'normal';
  const now = Date.now();
  const id = 'tk_' + randomUUID().slice(0, 8);
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_TICKET_TABLE +
      '(id,account_id,uid,category,status,priority,subject,body,reply,ref,refunded,created_at,updated_at,closed_at)' +
      ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)'
  ).run(
    id,
    input.accountId,
    input.uid,
    category,
    'open',
    priority,
    subject,
    body,
    '',
    input.ref ?? '',
    0,
    now,
    now
  );
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_TICKET_EVENT_TABLE +
      '(ticket_id,kind,from_status,to_status,actor,message,ledger_id,created_at) VALUES(?,?,?,?,?,?,?,?)'
  ).run(id, 'created', '', 'open', 'user', '用户提交工单', 0, now);
  const ticket = getSupportTicket(db, id);
  if (!ticket) return { ok: false, error: '工单写入后读不出来' };
  return { ok: true, ticket };
}

/** 状态流转的结果。 */
export type TransitionResult =
  | { ok: true; ticket: SupportTicketView }
  | { ok: false; error: string };

/**
 * 工单状态流转 + 留处理记录。
 *
 * 状态机是白名单(@hermes/platform-core 的 TICKET_TRANSITIONS):
 * 不允许的流转**明确拒绝并说清** —— 客服点错了要知道点错了哪。
 */
export function transitionSupportTicket(
  db: DatabaseSync,
  input: {
    id: string;
    toStatus: string;
    actor: string;
    message?: string;
    reply?: string;
  }
): TransitionResult {
  const row = ticketRow(db, input.id);
  if (!row) return { ok: false, error: '工单不存在:' + input.id };
  const rawFrom = String(row['status'] ?? 'open');
  const from: TicketStatus = isTicketStatus(rawFrom) ? rawFrom : 'open';
  if (!isTicketStatus(input.toStatus)) {
    return { ok: false, error: '不是合法的工单状态:' + input.toStatus };
  }
  const to = input.toStatus;
  if (from === to) return { ok: false, error: '工单已经是「' + TICKET_STATUS_LABELS[to] + '」了' };
  if (!canTransition(from, to)) {
    return {
      ok: false,
      error:
        '工单状态不能从「' +
        TICKET_STATUS_LABELS[from] +
        '」直接变成「' +
        TICKET_STATUS_LABELS[to] +
        '」'
    };
  }
  const now = Date.now();
  const message = (input.message ?? '').trim();
  const reply = input.reply === undefined ? undefined : input.reply.trim();
  db.prepare(
    'UPDATE ' +
      SUPPORT_TICKET_TABLE +
      ' SET status = ?, updated_at = ?, closed_at = ?, reply = COALESCE(?, reply) WHERE id = ?'
  ).run(
    to,
    now,
    to === 'closed' ? now : 0,
    reply === undefined ? null : reply,
    input.id
  );
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_TICKET_EVENT_TABLE +
      '(ticket_id,kind,from_status,to_status,actor,message,ledger_id,created_at) VALUES(?,?,?,?,?,?,?,?)'
  ).run(input.id, 'status', from, to, input.actor, message, 0, now);
  const ticket = getSupportTicket(db, input.id);
  if (!ticket) return { ok: false, error: '工单写入后读不出来' };
  return { ok: true, ticket };
}

/* ── 退款 ─────────────────────────────────────────────────────────── */

/** 退款单视图。 */
export interface RefundView {
  id: string;
  ticketId: string;
  kind: RefundKind;
  kindLabel: string;
  amount: number;
  currency: string;
  reason: string;
  requestId: string;
  /** 账本那一行的 id —— 能直接查账核对。 */
  ledgerId: number;
  balanceAfter: number;
  createdAt: number;
}

function toRefundView(row: Record<string, unknown>): RefundView {
  const rawKind = String(row['kind'] ?? 'usage');
  const kind: RefundKind = isRefundKind(rawKind) ? rawKind : 'usage';
  return {
    id: String(row['id']),
    ticketId: String(row['ticket_id'] ?? ''),
    kind,
    kindLabel: REFUND_KIND_LABELS[kind],
    amount: Number(row['amount'] ?? 0),
    currency: String(row['currency'] ?? 'CREDIT'),
    reason: String(row['reason'] ?? ''),
    requestId: String(row['request_id'] ?? ''),
    ledgerId: Number(row['ledger_id'] ?? 0),
    balanceAfter: Number(row['balance_after'] ?? 0),
    createdAt: Number(row['created_at'] ?? 0)
  };
}

/** 退款单列表(按账户过滤)。 */
export function listRefunds(db: DatabaseSync, opts: { accountId?: string } = {}): RefundView[] {
  const where = opts.accountId ? ' WHERE account_id = ?' : '';
  const params = opts.accountId ? [opts.accountId] : [];
  const rows = db
    .prepare('SELECT * FROM ' + SUPPORT_REFUND_TABLE + where + ' ORDER BY created_at DESC')
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(toRefundView);
}

/** 退款结果。 */
export type SupportRefundResult =
  | { ok: true; refund: RefundView; replayed: boolean }
  | { ok: false; code: 'bad_request' | 'insufficient_balance' | 'not_found'; error: string };

/**
 * 真退款:写账本 + 额度一起动 + 留退款单。
 *
 * **这就是「退款要真的退积分」的实现**:
 *   · 回补(credit):账户可用额度加上这笔积分,账本 type='refund' 记正数;
 *   · 扣回(debit):把这笔充值发放的积分收回,账本 type='refund' 记负数;
 *   · 两边都在**同一个事务**里改 accounts 与写 credit_ledger ——
 *     账和流水对不上是最坏的一种对不上。
 *
 * 幂等:同一个 requestId 再来一次,返回当初那一笔,**不重复退**。
 * 退款单里存着账本行号 —— 客服跟用户对账时查那一行就行。
 */
export function refundOnTicket(
  db: DatabaseSync,
  input: {
    ticketId: string;
    accountId: string;
    kind: string;
    amount: number;
    reason: string;
    requestId: string;
    actor: string;
  }
): SupportRefundResult {
  const row = ticketRow(db, input.ticketId);
  if (!row) return { ok: false, code: 'not_found', error: '工单不存在:' + input.ticketId };
  if (String(row['account_id'] ?? '') !== input.accountId) {
    return { ok: false, code: 'not_found', error: '工单不存在:' + input.ticketId };
  }
  const rawKind = input.kind;
  const kind: RefundKind = isRefundKind(rawKind) ? rawKind : 'usage';
  const bal = balanceOf(db, input.accountId);
  // 扣回的上限是账户可用余额;回补的上限是本次允许的补偿额(调用方给)。
  const max = kind === 'recharge' ? bal.availableUsd : input.amount;
  const checked = validateRefundAmount(input.amount, {
    max: max > 0 ? max : input.amount,
    what: kind === 'recharge' ? '账户可用余额' : '本次补偿上限'
  });
  if (!checked.ok) {
    return { ok: false, code: 'bad_request', error: checked.error };
  }
  const requestId = (input.requestId ?? '').trim();
  const prior = requestId
    ? (db
        .prepare('SELECT * FROM ' + SUPPORT_REFUND_TABLE + ' WHERE request_id = ? LIMIT 1')
        .get(requestId) as Record<string, unknown> | undefined)
    : undefined;
  if (prior) {
    return { ok: true, refund: toRefundView(prior), replayed: true };
  }
  const written = refundCredits(db, {
    accountId: input.accountId,
    amountUsd: checked.amount,
    direction: kind === 'recharge' ? 'debit' : 'credit',
    ref: input.ticketId,
    requestId,
    reason: input.reason
  });
  if (!written.ok) {
    return {
      ok: false,
      code: written.code === 'insufficient_balance' ? 'insufficient_balance' : 'bad_request',
      error: written.error
    };
  }
  const now = Date.now();
  const refundId = 'rf_' + randomUUID().slice(0, 8);
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_REFUND_TABLE +
      '(id,ticket_id,account_id,kind,amount,currency,reason,request_id,ledger_id,balance_after,created_at)' +
      ' VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    refundId,
    input.ticketId,
    input.accountId,
    kind,
    written.amountUsd,
    'CREDIT',
    input.reason,
    requestId,
    written.ledgerId,
    written.balanceAfter,
    now
  );
  // 处理记录里带上账本行号:从工单时间线就能查回账本。
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_TICKET_EVENT_TABLE +
      '(ticket_id,kind,from_status,to_status,actor,message,ledger_id,created_at) VALUES(?,?,?,?,?,?,?,?)'
  ).run(
    input.ticketId,
    'refund',
    String(row['status'] ?? ''),
    String(row['status'] ?? ''),
    input.actor,
    '退款 ' + written.amountUsd + ' 积分(' + REFUND_KIND_LABELS[kind] + '):' + input.reason,
    written.ledgerId,
    now
  );
  db.prepare(
    'UPDATE ' + SUPPORT_TICKET_TABLE + ' SET refunded = refunded + ?, updated_at = ? WHERE id = ?'
  ).run(written.amountUsd, now, input.ticketId);
  const created = db
    .prepare('SELECT * FROM ' + SUPPORT_REFUND_TABLE + ' WHERE id = ?')
    .get(refundId) as Record<string, unknown>;
  return { ok: true, refund: toRefundView(created), replayed: false };
}

/* ── 发票 ─────────────────────────────────────────────────────────── */

/** 账单(按账期聚合的真实充值)。 */
export interface BillView {
  billId: string;
  period: string;
  /** 支付金额(分) */
  amount: number;
  credits: number;
  currency: string;
  status: 'open' | 'settled' | 'refunded';
  generatedAt: number;
}

/**
 * 账单:按账期(YYYY-MM)聚合**已支付**订单。
 *
 * 数据来自 payment_orders —— 不是拍出来的一张表。
 * 一个账期里没有已支付订单就不生成账单(宁可没有,也不要一张 0 元账单
 * 让用户以为「我充过钱」)。
 */
export function listBills(db: DatabaseSync): BillView[] {
  const rows = db
    .prepare(
      "SELECT status, amount_cents, credits, created_at FROM payment_orders WHERE status IN ('paid','refunded')"
    )
    .all() as Array<Record<string, unknown>>;
  const byPeriod = new Map<
    string,
    { amount: number; credits: number; refunded: number; hasPaid: boolean; at: number }
  >();
  for (const row of rows) {
    const at = Number(row['created_at'] ?? 0);
    const d = new Date(at);
    const period = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
    const cur = byPeriod.get(period) ?? { amount: 0, credits: 0, refunded: 0, hasPaid: false, at };
    const amount = Math.round(Number(row['amount_cents'] ?? 0));
    if (String(row['status'] ?? '') === 'paid') {
      cur.hasPaid = true;
      cur.amount += amount;
      cur.credits += Number(row['credits'] ?? 0);
    } else {
      cur.refunded += amount;
    }
    if (at < cur.at) cur.at = at;
    byPeriod.set(period, cur);
  }
  const out: BillView[] = [];
  for (const [period, v] of byPeriod) {
    if (!v.hasPaid) continue;
    out.push({
      billId: 'bill-' + period,
      period,
      amount: v.amount,
      credits: v.credits,
      currency: 'CNY',
      status: v.refunded > 0 ? 'refunded' : 'settled',
      generatedAt: v.at
    });
  }
  return out.sort((a, b) => b.period.localeCompare(a.period));
}

/** 发票视图。 */
export interface InvoiceView {
  id: string;
  period: string;
  title: string;
  taxNo: string;
  email: string;
  status: InvoiceStatus;
  statusLabel: string;
  amount: number;
  credits: number;
  downloadUrl: string;
  note: string;
  createdAt: number;
  updatedAt: number;
}

function toInvoiceView(row: Record<string, unknown>): InvoiceView {
  const rawStatus = String(row['status'] ?? 'pending');
  const status: InvoiceStatus = isInvoiceStatus(rawStatus) ? rawStatus : 'pending';
  return {
    id: String(row['id']),
    period: String(row['period'] ?? ''),
    title: String(row['title'] ?? ''),
    taxNo: String(row['tax_no'] ?? ''),
    email: String(row['email'] ?? ''),
    status,
    statusLabel: INVOICE_STATUS_LABELS[status],
    amount: Number(row['amount_cents'] ?? 0),
    credits: Number(row['credits'] ?? 0),
    downloadUrl: String(row['download_url'] ?? ''),
    note: String(row['note'] ?? ''),
    createdAt: Number(row['created_at'] ?? 0),
    updatedAt: Number(row['updated_at'] ?? 0)
  };
}

/** 发票列表(按账户过滤)。 */
export function listInvoices(db: DatabaseSync, opts: { accountId?: string } = {}): InvoiceView[] {
  const where = opts.accountId ? ' WHERE account_id = ?' : '';
  const params = opts.accountId ? [opts.accountId] : [];
  const rows = db
    .prepare('SELECT * FROM ' + SUPPORT_INVOICE_TABLE + where + ' ORDER BY created_at DESC')
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(toInvoiceView);
}

/**
 * 申请开票。
 *
 * 状态只能落 pending:平台侧**没有接税控系统**,所以现在只能受理申请,
 * 开出来之后才改 issued。界面显示「待开票」是如实,
 * 显示「已开票」是骗人。
 */
export function createInvoice(
  db: DatabaseSync,
  input: {
    accountId: string;
    uid: string;
    period: string;
    title: string;
    taxNo: string;
    email: string;
  }
): { ok: true; invoice: InvoiceView } | { ok: false; error: string } {
  const checked = validateInvoiceRequest({
    title: input.title,
    taxNo: input.taxNo,
    email: input.email
  });
  if (!checked.ok) return { ok: false, error: checked.error };
  const bills = listBills(db);
  const bill = bills.find((b) => b.period === input.period);
  if (!bill) {
    return { ok: false, error: '这个账期没有可开票的充值记录:' + input.period };
  }
  const now = Date.now();
  const id = 'inv_' + randomUUID().slice(0, 8);
  db.prepare(
    'INSERT INTO ' +
      SUPPORT_INVOICE_TABLE +
      '(id,account_id,uid,period,title,tax_no,email,status,amount_cents,credits,download_url,note,created_at,updated_at)' +
      ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id,
    input.accountId,
    input.uid,
    bill.period,
    input.title.trim(),
    input.taxNo.trim(),
    input.email.trim(),
    'pending',
    bill.amount,
    bill.credits,
    '',
    '开票申请已受理:税控系统尚未接入,当前状态为待开票,开具后会在此更新下载地址。',
    now,
    now
  );
  const row = db.prepare('SELECT * FROM ' + SUPPORT_INVOICE_TABLE + ' WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return { ok: true, invoice: toInvoiceView(row ?? {}) };
}
