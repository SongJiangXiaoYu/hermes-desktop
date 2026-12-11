import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ORDER_STATUS_PAID,
  ORDER_STATUS_PENDING,
  ORDER_STATUS_REFUNDED,
  findPaymentPlan,
  isPaymentChannel,
  planCreditsOf,
  paymentPlans,
  verifyPaymentSignature
} from '@hermes/platform-core';
import { creditAccount } from './accounts.js';
import { balanceOf } from '../../../router/src/credits.js';
import { numField, strField } from '../http.js';

/**
 * 支付渠道与充值入账 —— **平台侧这一族的实现**。
 *
 * 这一层管三件事:
 *   1. 订单:用户下单一笔充值单(套餐 → 支付金额 + 到账积分);
 *   2. 回调:支付渠道把「用户已经付了钱」这件事通知平台,
 *      平台验签确认这通知确实出自那个渠道、金额确实对得上,
 *      然后幂等地给用户加积分;
 *   3. 对账与清算:把「渠道说付了」与「账本说到了」逐笔对账,
 *      对不上的如实报出来,不抹平。
 *
 * 验签口径不在这里另写一份 —— 真源在 @hermes/platform-core 的 payment.ts,
 * 与桌面端契约、Mock、契约测试用的是同一条规则。
 *
 * 密钥:只从环境变量读,代码里、日志里、报表里都不许出现。
 *   通用密钥 YUEYA_PAY_SECRET;按渠道覆盖 YUEYA_PAY_SECRET_WECHAT 等。
 */

/** 通用支付验签密钥的环境变量名。 */
export const PAY_SECRET_ENV = 'YUEYA_PAY_SECRET';

/** 渠道费率的环境变量名(万分比)。没配就是 0,并如实标注「未配置」。 */
export const PAY_FEE_BPS_ENV = 'YUEYA_PAY_FEE_BPS';

/** 订单有效期(毫秒)。30 分钟:收银台上的单不会挂太久。 */
export const ORDER_TTL_MS = 30 * 60 * 1000;

/* ── 密钥 ─────────────────────────────────────────────────────────── */

/** 某渠道的专属密钥环境变量名。 */
export function paySecretEnvName(channel?: string): string | null {
  if (!channel || !isPaymentChannel(channel)) return null;
  return 'YUEYA_PAY_SECRET_' + channel.toUpperCase();
}

/**
 * 这个渠道可用的验签密钥(按「先专属、后通用」排)。
 *
 * 返回空数组 = 没有配置密钥。这时候回调必须被拒(503),
 * 绝不能「没密钥就当验签通过」—— 那是把所有回调都放进来。
 */
export function paySecretsFor(channel?: string): string[] {
  const out: string[] = [];
  const specific = paySecretEnvName(channel);
  if (specific) {
    const value = (process.env[specific] ?? '').trim();
    if (value !== '') out.push(value);
  }
  const generic = (process.env[PAY_SECRET_ENV] ?? '').trim();
  if (generic !== '' && !out.includes(generic)) out.push(generic);
  return out;
}

/* ── 套餐与订单 ───────────────────────────────────────────────────── */

/** 套餐视图(对齐桌面端契约的 PlatformPlan)。 */
export interface PaymentPlanView {
  id: string;
  name: string;
  /** 支付金额(分) */
  price: number;
  /** 基础积分(不含赠送) */
  credits: number;
  /** 赠送积分 */
  bonusCredits: number;
  /** 到账总积分(基础 + 赠送) */
  totalCredits: number;
  currency: 'CNY';
  validDays: number;
}

/** 套餐表。 */
export function listPaymentPlanViews(): PaymentPlanView[] {
  return paymentPlans().map((p) => ({
    id: p.id,
    name: p.name,
    price: p.priceCents,
    credits: p.credits,
    bonusCredits: p.bonusCredits,
    totalCredits: planCreditsOf(p),
    currency: p.currency,
    validDays: p.validDays
  }));
}

/** 订单视图(对齐桌面端契约的 PlatformOrder)。 */
export interface PaymentOrderView {
  orderId: string;
  planId: string;
  status: string;
  /** 支付金额(分) */
  amount: number;
  /** 到账积分 */
  credits: number;
  currency: string;
  /**
   * 收银台地址。真实支付渠道还没接,所以这里是空串 ——
   * 编一个假地址让应用跳过去,跳过去是 404,那是骗用户。
   */
  payUrl: string;
  /** 有没有可用的收银台地址(false = 还没接渠道)。 */
  payUrlReady: boolean;
  /** 没接渠道时,界面该显示的那句话。 */
  payHint: string;
  createdAt: number;
  expiresAt: number;
  paidAt?: number;
  /** 渠道流水号(已支付才有)。 */
  channelTradeNo?: string;
}

interface PaymentOrderRow {
  id: string;
  account_id: string;
  uid: string;
  plan_id: string;
  channel: string;
  status: string;
  amount_cents: number;
  credits: number;
  currency: string;
  channel_trade_no: string;
  paid_at: number;
  credited: number;
  created_at: number;
  expires_at: number;
}

function toOrderRow(row: Record<string, unknown>): PaymentOrderRow {
  return {
    id: String(row['id']),
    account_id: String(row['account_id'] ?? ''),
    uid: String(row['uid'] ?? ''),
    plan_id: String(row['plan_id'] ?? ''),
    channel: String(row['channel'] ?? ''),
    status: String(row['status'] ?? ORDER_STATUS_PENDING),
    amount_cents: Number(row['amount_cents'] ?? 0),
    credits: Number(row['credits'] ?? 0),
    currency: String(row['currency'] ?? 'CNY'),
    channel_trade_no: String(row['channel_trade_no'] ?? ''),
    paid_at: Number(row['paid_at'] ?? 0),
    credited: Number(row['credited'] ?? 0),
    created_at: Number(row['created_at'] ?? 0),
    expires_at: Number(row['expires_at'] ?? 0)
  };
}

function toOrderView(row: PaymentOrderRow): PaymentOrderView {
  return {
    orderId: row.id,
    planId: row.plan_id,
    status: row.status,
    amount: row.amount_cents,
    credits: row.credits,
    currency: row.currency,
    payUrl: '',
    payUrlReady: false,
    payHint: '真实支付渠道的收银台还没接入:现在可以下单,入账靠渠道回调(测试用模拟渠道)。',
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.paid_at > 0 ? { paidAt: row.paid_at } : {}),
    ...(row.channel_trade_no !== '' ? { channelTradeNo: row.channel_trade_no } : {})
  };
}

/** 查订单(可按账户过滤 —— 用户只能看自己的单)。 */
export function getPaymentOrder(
  db: DatabaseSync,
  orderId: string,
  accountId?: string
): PaymentOrderView | null {
  const row = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(orderId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const parsed = toOrderRow(row);
  if (accountId !== undefined && parsed.account_id !== accountId) return null;
  return toOrderView(parsed);
}

/** 某个账户的订单列表(新的在前)。 */
export function listPaymentOrders(db: DatabaseSync, accountId: string): PaymentOrderView[] {
  const rows = db
    .prepare('SELECT * FROM payment_orders WHERE account_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(accountId) as Array<Record<string, unknown>>;
  return rows.map((r) => toOrderView(toOrderRow(r)));
}

/** 下单结果。 */
export type CreateOrderResult =
  | { ok: true; order: PaymentOrderView }
  | { ok: false; code: 'BAD_REQUEST'; error: string };

/**
 * 下单:套餐 → 支付金额 + 到账积分。
 *
 * 金额只从套餐表取,不接受调用方自己报金额 ——
 * 让客户端报「我付了多少」等于让它自己决定到账多少积分。
 */
export function createPaymentOrder(
  db: DatabaseSync,
  input: { accountId: string; uid: string; planId: string; channel: string }
): CreateOrderResult {
  const plan = findPaymentPlan(input.planId);
  if (!plan) {
    return { ok: false, code: 'BAD_REQUEST', error: '套餐不存在:' + input.planId };
  }
  if (!isPaymentChannel(input.channel)) {
    return { ok: false, code: 'BAD_REQUEST', error: '支付渠道只能是 wechat / alipay / card' };
  }
  const now = Date.now();
  const orderId = 'ord-' + randomUUID().slice(0, 8);
  const credits = planCreditsOf(plan);
  db.prepare(
    'INSERT INTO payment_orders(id,account_id,uid,plan_id,channel,status,amount_cents,credits,' +
      'currency,channel_trade_no,paid_at,credited,created_at,expires_at)' +
      ' VALUES(?,?,?,?,?,?,?,?,?,?,0,0,?,?)'
  ).run(
    orderId,
    input.accountId,
    input.uid,
    plan.id,
    input.channel,
    ORDER_STATUS_PENDING,
    plan.priceCents,
    credits,
    plan.currency,
    '',
    now,
    now + ORDER_TTL_MS
  );
  const view = getPaymentOrder(db, orderId);
  if (!view) return { ok: false, code: 'BAD_REQUEST', error: '订单写入后读不出来' };
  return { ok: true, order: view };
}

/* ── 回调事件留痕 ─────────────────────────────────────────────────── */

export interface PaymentEventInput {
  orderId: string;
  accountId?: string;
  channel?: string;
  channelTradeNo?: string;
  amountCents?: number;
  credits?: number;
  signatureOk: boolean;
  result: string;
  detail?: string;
}

/**
 * 记一笔回调事件。
 *
 * 为什么要留痕:对账时「渠道说付了」与「账本说到了」要逐笔对,
 * 中间发生了什么(验签没过?金额对不上?重复回调?)必须有据可查。
 */
export function recordPaymentEvent(db: DatabaseSync, input: PaymentEventInput): void {
  db.prepare(
    'INSERT INTO payment_events(order_id,account_id,channel,channel_trade_no,amount_cents,' +
      'credits,signature_ok,result,detail,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
  ).run(
    input.orderId,
    input.accountId ?? '',
    input.channel ?? '',
    input.channelTradeNo ?? '',
    Math.round(Number(input.amountCents ?? 0)),
    Number(input.credits ?? 0),
    input.signatureOk ? 1 : 0,
    input.result,
    input.detail ?? '',
    Date.now()
  );
}

/* ── 回调处理 ─────────────────────────────────────────────────────── */

/** 回调处理结果(成功时)。 */
export interface PayCallbackData {
  verified: boolean;
  orderId: string;
  /** 本次入账的积分(重放时是当初那笔的数) */
  credited: number;
  /** 入账之后的可用余额 */
  balanceAfter: number;
  /** 这次是不是重复回调 */
  replayed: boolean;
  channelTradeNo: string;
}

export type PayCallbackOutcome =
  | { ok: true; data: PayCallbackData }
  | { ok: false; status: number; code: string; error: string };

/**
 * 处理一次支付回调。
 *
 * 顺序是刻意的:先验签,再查单,再对金额,最后才入账。
 * 任何一步不过就停在那一步,并且一笔都不入账。
 *
 * 幂等有两道闸:
 *   1. 订单层:这单已经 paid → 直接返回当初那个结果,不再入账;
 *   2. 账本层:入账按 (订单号, 渠道流水号) 去重 —— 就算进程在
 *      「已入账、未改订单状态」之间崩了,重放也不会加第二次钱。
 */
export function handlePayCallback(
  db: DatabaseSync,
  body: Record<string, unknown>
): PayCallbackOutcome {
  const orderId = strField(body, 'orderId')?.trim() ?? '';
  if (orderId === '') {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: '回调缺少 orderId' };
  }
  const signature = strField(body, 'signature')?.trim() ?? '';
  if (signature === '') {
    recordPaymentEvent(db, { orderId, signatureOk: false, result: 'missing_signature' });
    return { ok: false, status: 400, code: 'BAD_SIGNATURE', error: '回调缺少 signature' };
  }
  const channelRaw = strField(body, 'channel')?.trim() ?? '';
  const channel = isPaymentChannel(channelRaw) ? channelRaw : undefined;
  const secrets = paySecretsFor(channel);
  if (secrets.length === 0) {
    // 没有密钥 = 无法验签 = 不能入账。放行等于把钱白送。
    recordPaymentEvent(db, {
      orderId,
      channel: channelRaw,
      signatureOk: false,
      result: 'not_configured',
      detail: '渠道验签密钥没有配置'
    });
    return {
      ok: false,
      status: 503,
      code: 'PAY_NOT_CONFIGURED',
      error: '这个支付渠道的验签密钥没有配置,回调暂时无法处理'
    };
  }
  const verified = secrets.some((secret) => verifyPaymentSignature(body, secret, signature));
  if (!verified) {
    recordPaymentEvent(db, {
      orderId,
      channel: channelRaw,
      signatureOk: false,
      result: 'bad_signature'
    });
    return { ok: false, status: 400, code: 'BAD_SIGNATURE', error: '回调验签失败' };
  }

  // 验签过了,这一行现在可以信了。
  const row = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(orderId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    recordPaymentEvent(db, {
      orderId,
      channel: channelRaw,
      signatureOk: true,
      result: 'order_not_found'
    });
    return { ok: false, status: 404, code: 'ORDER_NOT_FOUND', error: '订单不存在:' + orderId };
  }
  const order = toOrderRow(row);
  const channelTradeNo = strField(body, 'channelTradeNo')?.trim() ?? '';
  const amount = numField(body, 'amount');

  // 金额必须与订单一致:渠道报多少就按多少入账 = 让人能自己定到账多少积分。
  if (amount === undefined || !Number.isFinite(amount)) {
    recordPaymentEvent(db, {
      orderId,
      accountId: order.account_id,
      channel: channelRaw,
      channelTradeNo,
      signatureOk: true,
      result: 'bad_amount'
    });
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: '回调缺少合法的 amount' };
  }
  if (Math.round(amount) !== order.amount_cents) {
    recordPaymentEvent(db, {
      orderId,
      accountId: order.account_id,
      channel: channelRaw,
      channelTradeNo,
      amountCents: amount,
      credits: order.credits,
      signatureOk: true,
      result: 'amount_mismatch',
      detail: '回调金额 ' + Math.round(amount) + ' 与订单 ' + order.amount_cents + ' 不一致'
    });
    return {
      ok: false,
      status: 409,
      code: 'ORDER_STATE',
      error:
        '回调金额与订单金额不一致(回调 ' +
        Math.round(amount) +
        ' 分,订单 ' +
        order.amount_cents +
        ' 分),不予入账'
    };
  }

  // 幂等第一道闸:这单已经付过了。
  if (order.status === ORDER_STATUS_PAID) {
    const prior = db
      .prepare(
        "SELECT amount_usd, balance_after FROM credit_ledger WHERE account_id = ? AND type = 'recharge' AND ref = ? LIMIT 1"
      )
      .get(order.account_id, orderId) as Record<string, unknown> | undefined;
    recordPaymentEvent(db, {
      orderId,
      accountId: order.account_id,
      channel: channelRaw,
      channelTradeNo,
      amountCents: order.amount_cents,
      credits: order.credits,
      signatureOk: true,
      result: 'replayed'
    });
    return {
      ok: true,
      data: {
        verified: true,
        orderId,
        credited: Number(prior?.['amount_usd'] ?? order.credits),
        balanceAfter: Number(
          prior?.['balance_after'] ?? balanceOf(db, order.account_id).availableUsd
        ),
        replayed: true,
        channelTradeNo: order.channel_trade_no || channelTradeNo
      }
    };
  }

  // 入账。幂等第二道闸在账本里((订单号, 渠道流水号) 唯一)。
  const credited = creditAccount(db, order.account_id, {
    amountUsd: order.credits,
    ref: orderId,
    requestId: channelTradeNo
  });
  if (!credited.ok) {
    recordPaymentEvent(db, {
      orderId,
      accountId: order.account_id,
      channel: channelRaw,
      channelTradeNo,
      amountCents: order.amount_cents,
      credits: order.credits,
      signatureOk: true,
      result: 'credit_failed',
      detail: credited.error
    });
    return {
      ok: false,
      status: 500,
      code: 'PAY_CREDIT_FAILED',
      error: '入账没有成功:' + credited.error
    };
  }
  const paidAt = numField(body, 'paidAt') ?? Date.now();
  db.prepare(
    'UPDATE payment_orders SET status = ?, channel_trade_no = ?, paid_at = ?, credited = 1 WHERE id = ?'
  ).run(ORDER_STATUS_PAID, channelTradeNo, paidAt, orderId);
  recordPaymentEvent(db, {
    orderId,
    accountId: order.account_id,
    channel: channelRaw,
    channelTradeNo,
    amountCents: order.amount_cents,
    credits: order.credits,
    signatureOk: true,
    result: 'credited'
  });
  return {
    ok: true,
    data: {
      verified: true,
      orderId,
      credited: credited.amountUsd,
      balanceAfter: credited.balanceAfter,
      replayed: credited.replayed,
      channelTradeNo
    }
  };
}

/* ── 对账 ─────────────────────────────────────────────────────────── */

export interface ReconcileDiff {
  /** 渠道说付了、账本里没有入账(钱收了没到账)。 */
  paidNotCredited: Array<{ orderId: string; accountId: string; amountCents: number; credits: number }>;
  /** 账本里有入账,但订单不是已支付(不该有的一笔)。 */
  creditedNotPaid: Array<{ orderId: string; credits: number }>;
  /** 订单积分与账本入账金额对不上。 */
  amountMismatch: Array<{ orderId: string; orderCredits: number; ledgerCredits: number }>;
  /** 同一个订单入了不止一笔(重复入账)。 */
  duplicateCredit: Array<{ orderId: string; count: number }>;
  /** 入账流水找不到对应订单(可能是别的入账路径)。 */
  unlinkedCredits: Array<{ ref: string; credits: number }>;
}

export interface ReconcileReport {
  range: { from: number; to: number };
  orders: {
    total: number;
    paid: number;
    pending: number;
    refunded: number;
    other: number;
    amountCents: number;
    credits: number;
  };
  ledger: { rechargeCount: number; credits: number; accounts: number };
  diff: ReconcileDiff;
  /** 差异全为空才是 true。 */
  balanced: boolean;
}

/**
 * 对账:把「渠道说付了」与「账本说到了」逐笔对。
 *
 * 对不上的如实列出来,不自动抹平、不悄悄改账 ——
 * 一笔对不上的充值,要么补入账,要么查清楚,不能当它不存在。
 */
export function reconcilePayments(
  db: DatabaseSync,
  opts: { from?: number; to?: number } = {}
): ReconcileReport {
  const from = opts.from ?? 0;
  const to = opts.to ?? Number.MAX_SAFE_INTEGER;
  const orderRows = db
    .prepare('SELECT * FROM payment_orders WHERE created_at >= ? AND created_at <= ? ORDER BY created_at')
    .all(from, to) as Array<Record<string, unknown>>;
  const orders = orderRows.map(toOrderRow);

  const creditRows = db
    .prepare(
      'SELECT account_id, amount_usd, charged_usd, ref, request_id FROM credit_ledger WHERE type = ? ORDER BY id'
    )
    .all('recharge') as Array<Record<string, unknown>>;

  const creditsByRef = new Map<string, Array<{ accountId: string; credits: number }>>();
  for (const row of creditRows) {
    const ref = String(row['ref'] ?? '');
    const list = creditsByRef.get(ref) ?? [];
    list.push({
      accountId: String(row['account_id'] ?? ''),
      // 充值行记在 amount_usd(charged_usd 对充值行恒为 0 —— 充值不是「扣」)
      credits: Number(row['amount_usd'] ?? 0)
    });
    creditsByRef.set(ref, list);
  }
  const orderById = new Map(orders.map((o) => [o.id, o]));

  const diff: ReconcileDiff = {
    paidNotCredited: [],
    creditedNotPaid: [],
    amountMismatch: [],
    duplicateCredit: [],
    unlinkedCredits: []
  };

  let paid = 0;
  let pending = 0;
  let refunded = 0;
  let other = 0;
  let amountCents = 0;
  let orderCredits = 0;
  for (const order of orders) {
    if (order.status === ORDER_STATUS_PAID) {
      paid++;
      amountCents += order.amount_cents;
      orderCredits += order.credits;
    } else if (order.status === ORDER_STATUS_PENDING) {
      pending++;
    } else if (order.status === ORDER_STATUS_REFUNDED) {
      refunded++;
    } else {
      other++;
    }
    const entries = creditsByRef.get(order.id) ?? [];
    if (order.status === ORDER_STATUS_PAID && entries.length === 0) {
      diff.paidNotCredited.push({
        orderId: order.id,
        accountId: order.account_id,
        amountCents: order.amount_cents,
        credits: order.credits
      });
    }
    if (order.status !== ORDER_STATUS_PAID && entries.length > 0) {
      diff.creditedNotPaid.push({ orderId: order.id, credits: entries[0]?.credits ?? 0 });
    }
    if (order.status === ORDER_STATUS_PAID && entries.length > 1) {
      diff.duplicateCredit.push({ orderId: order.id, count: entries.length });
    }
    if (order.status === ORDER_STATUS_PAID && entries.length === 1) {
      const ledgerCredits = entries[0]?.credits ?? 0;
      if (Math.abs(ledgerCredits - order.credits) > 1e-9) {
        diff.amountMismatch.push({
          orderId: order.id,
          orderCredits: order.credits,
          ledgerCredits
        });
      }
    }
  }
  // 账本里有、但这一批订单里找不到对应订单的入账(别的入账路径)
  for (const [ref, entries] of creditsByRef) {
    if (ref === '' || orderById.has(ref)) continue;
    diff.unlinkedCredits.push({ ref, credits: entries[0]?.credits ?? 0 });
  }

  const rechargeAccounts = new Set(creditRows.map((r) => String(r['account_id'] ?? '')));
  const ledgerCredits = creditRows.reduce((s, r) => s + Number(r['amount_usd'] ?? 0), 0);
  const balanced =
    diff.paidNotCredited.length === 0 &&
    diff.creditedNotPaid.length === 0 &&
    diff.amountMismatch.length === 0 &&
    diff.duplicateCredit.length === 0 &&
    diff.unlinkedCredits.length === 0;

  return {
    range: { from, to },
    orders: {
      total: orders.length,
      paid,
      pending,
      refunded,
      other,
      amountCents,
      credits: orderCredits
    },
    ledger: {
      rechargeCount: creditRows.length,
      credits: ledgerCredits,
      accounts: rechargeAccounts.size
    },
    diff,
    balanced
  };
}

/**
 * 补入账:把「渠道说付了、账本说没到」的那些单补上。
 *
 * 走的是与回调同一条入账路径(所以幂等规则一样),
 * 补完再对一次账,差异就少了 —— 补的动作本身也留痕。
 */
export function repairUncreditedPayments(
  db: DatabaseSync,
  opts: { from?: number; to?: number } = {}
): {
  repaired: Array<{ orderId: string; credits: number }>;
  synced: Array<{ orderId: string; credits: number }>;
  failed: Array<{ orderId: string; error: string }>;
} {
  const report = reconcilePayments(db, opts);
  const repaired: Array<{ orderId: string; credits: number }> = [];
  const synced: Array<{ orderId: string; credits: number }> = [];
  const failed: Array<{ orderId: string; error: string }> = [];
  for (const item of report.diff.paidNotCredited) {
    const order = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(item.orderId) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      failed.push({ orderId: item.orderId, error: '订单不存在' });
      continue;
    }
    const row = toOrderRow(order);
    const credited = creditAccount(db, row.account_id, {
      amountUsd: row.credits,
      ref: row.id,
      requestId: row.channel_trade_no || 'repair-' + row.id
    });
    if (!credited.ok) {
      failed.push({ orderId: item.orderId, error: credited.error });
      continue;
    }
    recordPaymentEvent(db, {
      orderId: row.id,
      accountId: row.account_id,
      channel: row.channel,
      channelTradeNo: row.channel_trade_no,
      amountCents: row.amount_cents,
      credits: row.credits,
      signatureOk: false,
      result: 'repaired',
      detail: '对账补入账'
    });
    repaired.push({ orderId: item.orderId, credits: credited.amountUsd });
  }

  // 另一头:账本里已经有入账,订单状态却还停在 pending
  // (进程崩在「已入账、未改状态」之间)。这类**不能重复入账**,
  // 要做的是把订单状态补齐 —— 已退款的订单不动(那是退款流程的事)。
  for (const item of report.diff.creditedNotPaid) {
    const order = db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(item.orderId) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      failed.push({ orderId: item.orderId, error: '订单不存在' });
      continue;
    }
    const row = toOrderRow(order);
    if (row.status !== ORDER_STATUS_PENDING) continue;
    const prior = db
      .prepare(
        "SELECT created_at, request_id FROM credit_ledger WHERE type = 'recharge' AND ref = ? ORDER BY id LIMIT 1"
      )
      .get(row.id) as Record<string, unknown> | undefined;
    db.prepare(
      "UPDATE payment_orders SET status = ?, paid_at = ?, channel_trade_no = ?, credited = 1 WHERE id = ?"
    ).run(
      ORDER_STATUS_PAID,
      Number(prior?.['created_at'] ?? Date.now()),
      String(prior?.['request_id'] ?? ''),
      row.id
    );
    recordPaymentEvent(db, {
      orderId: row.id,
      accountId: row.account_id,
      channel: row.channel,
      channelTradeNo: String(prior?.['request_id'] ?? ''),
      amountCents: row.amount_cents,
      credits: item.credits,
      signatureOk: false,
      result: 'synced',
      detail: '对账补状态(账本已入账,订单状态没跟上)'
    });
    synced.push({ orderId: row.id, credits: item.credits });
  }
  return { repaired, synced, failed };
}

/* ── 清算 ─────────────────────────────────────────────────────────── */

export interface SettlementChannelRow {
  channel: string;
  orderCount: number;
  /** 渠道收款总额(分) */
  grossCents: number;
  /** 渠道手续费(分) */
  feeCents: number;
  /** 平台净额(分) = 收款 − 手续费 */
  netCents: number;
  /** 已退款(分) */
  refundCents: number;
  /** 到账积分 */
  credits: number;
}

export interface SettlementSummary {
  feeBps: number;
  /** 费率是不是配了(没配就按 0 计,并如实标注)。 */
  feeConfigured: boolean;
  feeNote: string;
  channels: SettlementChannelRow[];
  totals: {
    orderCount: number;
    grossCents: number;
    feeCents: number;
    netCents: number;
    refundCents: number;
    credits: number;
  };
}

/**
 * 渠道清算汇总:按渠道把「收了多少钱、手续费多少、平台留多少」算出来。
 *
 * 费率没配就按 0 计,并在 feeNote 里写明「未配置」——
 * 不能把「我不知道费率」显示成「手续费 0」。
 */
export function settlementSummary(
  db: DatabaseSync,
  opts: { from?: number; to?: number } = {}
): SettlementSummary {
  const from = opts.from ?? 0;
  const to = opts.to ?? Number.MAX_SAFE_INTEGER;
  const feeRaw = (process.env[PAY_FEE_BPS_ENV] ?? '').trim();
  const feeBps = feeRaw === '' ? 0 : Number(feeRaw);
  const feeConfigured = feeRaw !== '' && Number.isFinite(feeBps);
  const bps = feeConfigured ? feeBps : 0;

  const rows = db
    .prepare(
      'SELECT channel, status, amount_cents, credits FROM payment_orders WHERE created_at >= ? AND created_at <= ?'
    )
    .all(from, to) as Array<Record<string, unknown>>;

  const byChannel = new Map<string, SettlementChannelRow>();
  for (const row of rows) {
    const channel = String(row['channel'] ?? 'unknown');
    const status = String(row['status'] ?? '');
    const amount = Math.round(Number(row['amount_cents'] ?? 0));
    const credits = Number(row['credits'] ?? 0);
    const cur = byChannel.get(channel) ?? {
      channel,
      orderCount: 0,
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
      refundCents: 0,
      credits: 0
    };
    if (status === ORDER_STATUS_PAID) {
      cur.orderCount++;
      cur.grossCents += amount;
      cur.credits += credits;
    } else if (status === ORDER_STATUS_REFUNDED) {
      cur.refundCents += amount;
    }
    byChannel.set(channel, cur);
  }
  const channels = [...byChannel.values()]
    .map((c) => {
      const fee = Math.round((c.grossCents * bps) / 10000);
      return { ...c, feeCents: fee, netCents: c.grossCents - fee };
    })
    .sort((a, b) => a.channel.localeCompare(b.channel));

  const totals = channels.reduce(
    (acc, c) => ({
      orderCount: acc.orderCount + c.orderCount,
      grossCents: acc.grossCents + c.grossCents,
      feeCents: acc.feeCents + c.feeCents,
      netCents: acc.netCents + c.netCents,
      refundCents: acc.refundCents + c.refundCents,
      credits: acc.credits + c.credits
    }),
    { orderCount: 0, grossCents: 0, feeCents: 0, netCents: 0, refundCents: 0, credits: 0 }
  );

  return {
    feeBps: bps,
    feeConfigured,
    feeNote: feeConfigured
      ? '手续费按 ' + bps + ' 万分比计(环境变量 ' + PAY_FEE_BPS_ENV + ')'
      : '渠道费率没有配置(' + PAY_FEE_BPS_ENV + ' 未设置),手续费暂按 0 计 —— 这不代表渠道真的不收手续费',
    channels,
    totals
  };
}


