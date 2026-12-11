import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { CNY_PER_USD, isPriced } from '@hermes/router-core';
import {
  PLATFORM_CREDIT_USD,
  creditsOf,
  judgeRateAbuse,
  judgeUnauthorized,
  salePriceOf,
  userErrorRetriable,
  userErrorStatus,
  userErrorText,
  type UserErrorCode
} from '@hermes/platform-core';
import { findAccountByToken, type AccountRow } from '../../../router/src/ledger.js';
import {
  balanceOf,
  creditKindLabel,
  holdCredits,
  listCreditLedger,
  releaseHold,
  settleHold
} from '../../../router/src/credits.js';
import { getPolicy } from '../../../router/src/policy.js';
import {
  createPaymentOrder,
  getPaymentOrder,
  handlePayCallback,
  listPaymentOrders,
  listPaymentPlanViews
} from './payments.js';
import { ROUTER_MODELS, modelIdFor } from '../../../router/src/models.js';
import { numField, parseJsonObject, readBody, strField } from '../http.js';
import {
  appealRiskEvent,
  activeBlockOf,
  listRiskEvents,
  recordRiskEvent
} from './risk.js';
import {
  createInvoice,
  createSupportTicket,
  getSupportTicket,
  listBills,
  listInvoices,
  listRefunds,
  listSupportTickets,
  refundOnTicket,
  transitionSupportTicket
} from './support.js';

/**
 * 平台**用户接口**(平台用户接口族)—— 账户与账本这一段。
 *
 * 为什么要有这一族接口:桌面端与 Web 端是**用户侧**,它们要看到
 * 「我的余额多少、冻结多少、流水怎么走的」,还要能自己预扣/结算
 * (用户端自己直连上游时:先跟平台占住额度,再用,用完回来结算)。
 *
 * 之前这些只有一份**契约**(桌面端 packages/shared/src/platform.ts)、
 * 一个**本地 Mock**,平台侧一个端点都没有 —— 用户点「充值/查余额」
 * 拿到的只有「平台未接入」。这一族接口就是把那道总闸补上。
 *
 * 口径只有一份:账与冻结全部走调度服务的 apps/router/src/credits.ts
 * (同一个库、同一套规则)—— 平台侧不另算一套账。
 *
 * 鉴权:
 *   Authorization: Bearer <用户接入令牌>   平台签发给用户的令牌(与调度服务同一个)
 *   X-Hermes-Uid: <uid>                    用户标识;与令牌绑定的 uid 不一致 → 403
 *
 * 错误体沿用契约的形状:{ ok:false, error:{ code, message, retriable } }
 * (码表唯一真源在 @hermes/platform-core 的 USER_ERROR_CODES)。
 */

/** 用户接口前缀(与桌面端契约的 PLATFORM_BASE 一致)。 */
export const USER_API_PREFIX = '/platform/v1';

/** 用户请求头:用户标识。 */
export const USER_UID_HEADER = 'x-hermes-uid';

export interface UserApiOptions {
  db: DatabaseSync;
  /** 平台版本(健康检查回给客户端)。 */
  version?: string;
  /** 进程启动时间(算 uptime 用)。 */
  startedAt?: number;
}

/** 用户接口的成功体。 */
function sendUserOk(res: ServerResponse, data: unknown): void {
  const text = JSON.stringify({ ok: true, data });
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

/** 用户接口的错误体:码 + 这句话 + 能不能原样重试。 */
function sendUserError(
  res: ServerResponse,
  status: number,
  code: UserErrorCode,
  message: string
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify({
    ok: false,
    error: { code, message, retriable: userErrorRetriable(code) }
  });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

interface UserAuth {
  ok: true;
  account: AccountRow;
  uid: string;
}

interface UserAuthFail {
  ok: false;
  status: number;
  code: UserErrorCode;
  message: string;
}

/** 读这个账号绑定的 uid(没绑过就是空串)。 */
function boundUidOf(db: DatabaseSync, accountId: string): string {
  const row = db.prepare('SELECT uid FROM accounts WHERE id = ?').get(accountId) as
    | Record<string, unknown>
    | undefined;
  return String(row?.['uid'] ?? '');
}

/** 把 uid 绑到账号上(第一次绑定算数,之后不许改)。 */
function bindUid(db: DatabaseSync, accountId: string, uid: string): void {
  // uid 列是 NOT NULL DEFAULT ''(没绑过就是空串),所以条件是「空串或同一个」。
  db.prepare('UPDATE accounts SET uid = ? WHERE id = ? AND (uid = ? OR uid = ?)').run(
    uid,
    accountId,
    '',
    uid
  );
}

/**
 * 用户接口的鉴权:令牌 + UID。
 *
 * UID 为什么要对:平台按用户对账。令牌与 UID 对不上就是**拿别人的令牌
 * 查别人的账**,必须拒(403)。
 *
 * 首次带 UID 的请求会把 uid 绑到这个账号上(先到先得):
 * 用户端注册后拿到的第一个请求就把身份定下来;之后换 UID 会被拒。
 */
function authenticateUser(req: IncomingMessage, db: DatabaseSync): UserAuth | UserAuthFail {
  const header = (req.headers.authorization ?? '').trim();
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  if (!m || !m[1]) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: '缺少或格式不对的 Authorization 头'
    };
  }
  const account = findAccountByToken(db, m[1]);
  if (!account) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '令牌无效' };
  }
  const uid = String(req.headers[USER_UID_HEADER] ?? '').trim();
  if (uid === '') {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: '请求头 X-Hermes-Uid 必带(平台按用户对账)'
    };
  }
  const bound = boundUidOf(db, account.id);
  if (bound !== '' && bound !== uid) {
    return { ok: false, status: 403, code: 'UID_MISMATCH', message: '令牌与 UID 对不上' };
  }
  if (bound === '') bindUid(db, account.id, uid);
  return { ok: true, account, uid };
}

/** 账户视图:可用余额、冻结中、币种。 */
function accountView(db: DatabaseSync, account: AccountRow, uid: string): unknown {
  const bal = balanceOf(db, account.id);
  const row = db.prepare('SELECT updated_at FROM accounts WHERE id = ?').get(account.id) as
    | Record<string, unknown>
    | undefined;
  return {
    uid,
    // 可用 = 总额 - 已用 - 冻结(冻结的那部分还在用户名下,只是暂时不能花)。
    balance: creditsOf(bal.availableUsd),
    frozen: creditsOf(bal.heldUsd),
    used: creditsOf(bal.usedUsd),
    total: creditsOf(bal.quotaUsd),
    currency: 'CREDIT',
    updatedAt: Number(row?.['updated_at'] ?? 0)
  };
}

/** 按 requestId 找这个账号的预扣单(幂等重放要用)。 */
function findHoldByRequestId(
  db: DatabaseSync,
  accountId: string,
  requestId: string
): { id: string; amount_usd: number; status: string; expires_at: number } | null {
  if (!requestId) return null;
  const row = db
    .prepare('SELECT id, amount_usd, status, expires_at FROM holds WHERE account_id = ? AND request_id = ?')
    .get(accountId, requestId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row['id']),
    amount_usd: Number(row['amount_usd'] ?? 0),
    status: String(row['status'] ?? ''),
    expires_at: Number(row['expires_at'] ?? 0)
  };
}

/** 计价表:模型单价 + 平台下发的售价倍率 + 折算后的应收单价。 */
function pricingView(db: DatabaseSync): unknown {
  const models = ROUTER_MODELS.filter((m) => m.enabled).map((m) => {
    const policy = getPolicy(modelIdFor(m.provider, m.model), db);
    const sale = salePriceOf(m.costIn, m.costOut, policy.sale_multiplier, CNY_PER_USD);
    return {
      id: m.id,
      provider: m.provider,
      model: m.model,
      tier: m.tier,
      currency: m.currency,
      // 单价核对过官网没有 —— false 时界面必须显示「未定价」,不能显示 0 元。
      priced: isPriced(m),
      costIn: m.costIn,
      costOut: m.costOut,
      // 平台下发的售价倍率(应收 = 成本 x 倍率)。
      saleMultiplier: policy.sale_multiplier,
      saleCostIn: sale.costIn,
      saleCostOut: sale.costOut,
      listed: policy.listed !== 0
    };
  });
  return {
    cnyPerUsd: CNY_PER_USD,
    // 1 积分 = 多少美元(换算只有这一处)。
    creditUsd: PLATFORM_CREDIT_USD,
    models
  };
}

/**
 * 处理用户接口族。**返回 true 表示这个请求归它管**(server.ts 据此决定
 * 要不要落到静态资源那边)。
 */
export async function handleUserApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  opts: UserApiOptions
): Promise<boolean> {
  if (path !== USER_API_PREFIX && !path.startsWith(USER_API_PREFIX + '/')) return false;
  const db = opts.db;
  const segs = path
    .slice(USER_API_PREFIX.length)
    .split('/')
    .filter((s) => s !== '')
    .map((s) => decodeURIComponent(s));
  const method = req.method ?? 'GET';

  // 健康检查不需要鉴权(它就是给「平台活着没有」用的)。
  if (segs.length === 1 && segs[0] === 'health') {
    sendUserOk(res, {
      ok: true,
      version: opts.version ?? '',
      uptimeSec: Math.floor((Date.now() - (opts.startedAt ?? Date.now())) / 1000)
    });
    return true;
  }

  // ── 支付回调(渠道来的)──────────────────────────────────────────
  //
  // 这一族**不用用户令牌**:回调是**支付渠道**发过来的,它的身份由
  // **签名**证明 —— 渠道用自己的密钥把回调内容签了名,平台验签通过
  // 就知道「这笔钱确实收到了」,再按订单号幂等入账。
  //
  // 所以它必须在 authenticateUser **之前**处理:
  // 渠道手里没有用户的接入令牌,拿用户令牌验它只会把真回调全挡掉。
  if (segs.length === 2 && segs[0] === 'pay' && segs[1] === 'callback' && method === 'POST') {
    const parsed = parseJsonObject(await readBody(req));
    if (!parsed.ok) {
      sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
      return true;
    }
    const outcome = handlePayCallback(db, parsed.value);
    if (!outcome.ok) {
      sendUserError(res, outcome.status, outcome.code as UserErrorCode, outcome.error);
      return true;
    }
    sendUserOk(res, outcome.data);
    return true;
  }

  const auth = authenticateUser(req, db);
  if (!auth.ok) {
    // 越权要**留证据**:拿别人的令牌查别人的账,风控表里得有一笔。
    // 记录里只有结构化事实(账号/类型/原因),没有请求原文。
    if (auth.code === 'UID_MISMATCH') {
      try {
        const account = findAccountByToken(db, (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim());
        recordRiskEvent(db, {
          accountId: account?.id ?? '',
          uid: String(req.headers[USER_UID_HEADER] ?? '').trim(),
          verdict: judgeUnauthorized(auth.message)
        });
      } catch {
        // 留痕失败不能连累拦截本身 —— 拦还是要拦。
      }
    }
    sendUserError(res, auth.status, auth.code, auth.message);
    return true;
  }

  // ── 风控闸口(在鉴权之后、干活之前)────────────────────────────
  //
  // 被拦的用户必须拿到三样东西:**因为什么被拦、拦到什么时候、怎么申诉**。
  // 只回一句「失败」的风控是最坏的风控 —— 用户既不知道为什么,也不知道找谁。
  //
  // 越权(令牌与 UID 对不上)在这里也落一条风控事件:
  // 拿别人的令牌查别人的账,这是风控最该留证据的一种行为。
  //
  // ⚠ **风控查询与申诉本身不被拦**:
  // 被拦的用户恰恰是最需要看到「为什么 + 怎么申诉」的人,
  // 把他挡在门外就等于没有申诉路径 —— 那是坏设计,不是严风控。
  const isRiskSelfService = segs[0] === 'risk';
  const blocked = isRiskSelfService ? null : activeBlockOf(db, auth.account.id, Date.now());
  if (blocked) {
    sendUserError(
      res,
      403,
      'UID_MISMATCH',
      blocked.reason +
        '(拦截到 ' +
        new Date(blocked.blockedUntil).toLocaleString('zh-CN') +
        ')' +
        (blocked.appealPath ? '。' + blocked.appealPath : '')
    );
    return true;
  }

  // ── 套餐与订单 ───────────────────────────────────────────────────
  if (segs.length === 1 && segs[0] === 'plans' && method === 'GET') {
    sendUserOk(res, { plans: listPaymentPlanViews() });
    return true;
  }
  if (segs.length === 1 && segs[0] === 'orders' && method === 'GET') {
    sendUserOk(res, { orders: listPaymentOrders(db, auth.account.id) });
    return true;
  }
  if (segs.length === 2 && segs[0] === 'orders' && method === 'GET') {
    const order = getPaymentOrder(db, segs[1] ?? '', auth.account.id);
    if (!order) {
      sendUserError(res, 404, 'ORDER_NOT_FOUND', '订单不存在:' + (segs[1] ?? ''));
      return true;
    }
    sendUserOk(res, order);
    return true;
  }
  if (segs.length === 1 && segs[0] === 'orders' && method === 'POST') {
    const parsed = parseJsonObject(await readBody(req));
    if (!parsed.ok) {
      sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
      return true;
    }
    const planId = strField(parsed.value, 'planId') ?? strField(parsed.value, 'plan_id') ?? '';
    const channel =
      strField(parsed.value, 'payChannel') ??
      strField(parsed.value, 'pay_channel') ??
      strField(parsed.value, 'channel') ??
      '';
    const created = createPaymentOrder(db, {
      accountId: auth.account.id,
      uid: auth.uid,
      planId,
      channel
    });
    if (!created.ok) {
      sendUserError(res, 400, created.code, created.error);
      return true;
    }
    sendUserOk(res, created.order);
    return true;
  }

  // ── 账户 ────────────────────────────────────────────────────────
  if (segs.length === 1 && segs[0] === 'account' && method === 'GET') {
    sendUserOk(res, accountView(db, auth.account, auth.uid));
    return true;
  }

  // ── 流水 ────────────────────────────────────────────────────────
  if (segs.length === 1 && segs[0] === 'ledger' && method === 'GET') {
    const limitRaw = Number(url.searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100;
    const rows = listCreditLedger(db, { accountId: auth.account.id, limit });
    sendUserOk(res, {
      items: rows.map((r) => ({
        id: String(r.id),
        type: r.type,
        typeLabel: creditKindLabel(r.type),
        amount: creditsOf(r.amountUsd),
        charged: creditsOf(r.chargedUsd),
        refunded: creditsOf(r.refundedUsd),
        balanceAfter: creditsOf(r.balanceAfter),
        ref: r.ref,
        holdId: r.holdId,
        requestId: r.requestId,
        note: r.note,
        createdAt: r.createdAt
      }))
    });
    return true;
  }

  // ── 预扣 ────────────────────────────────────────────────────────
  if (segs.length === 2 && segs[0] === 'account' && segs[1] === 'hold' && method === 'POST') {
    const parsed = parseJsonObject(await readBody(req));
    if (!parsed.ok) {
      sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
      return true;
    }
    const amount = numField(parsed.value, 'amount');
    if (amount === undefined || !Number.isFinite(amount) || amount <= 0) {
      sendUserError(res, 400, 'BAD_REQUEST', 'amount 必须是一个大于 0 的数字');
      return true;
    }
    const ref = strField(parsed.value, 'ref') ?? '';
    const requestId = strField(parsed.value, 'requestId') ?? '';
    // 幂等:同一个 requestId 再来一次,返回原来那一笔,不重复冻结。
    const existing = findHoldByRequestId(db, auth.account.id, requestId);
    if (existing) {
      const bal = balanceOf(db, auth.account.id);
      sendUserOk(res, {
        holdId: existing.id,
        amount: creditsOf(existing.amount_usd),
        balanceAfter: creditsOf(bal.availableUsd),
        expiresAt: existing.expires_at,
        replayed: true
      });
      return true;
    }
    const held = holdCredits(db, {
      accountId: auth.account.id,
      amountUsd: amount,
      ref,
      requestId
    });
    if (!held.ok) {
      if (held.code === 'insufficient_balance') {
        sendUserError(res, 402, 'INSUFFICIENT_BALANCE', held.error);
      } else {
        sendUserError(res, 400, 'BAD_REQUEST', held.error);
      }
      return true;
    }
    sendUserOk(res, {
      holdId: held.holdId,
      amount: creditsOf(held.amountUsd),
      balanceAfter: creditsOf(held.balanceAfter),
      expiresAt: held.expiresAt
    });
    return true;
  }

  // ── 结算 / 解冻 ─────────────────────────────────────────────────
  if (segs.length === 3 && segs[0] === 'hold' && method === 'POST') {
    const holdId = segs[1] ?? '';
    const action = segs[2] ?? '';
    const parsed = parseJsonObject(await readBody(req));
    if (!parsed.ok) {
      sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
      return true;
    }
    if (action === 'settle') {
      const actual = numField(parsed.value, 'actualAmount') ?? numField(parsed.value, 'actual_amount');
      if (actual === undefined || !Number.isFinite(actual) || actual < 0) {
        sendUserError(res, 400, 'BAD_REQUEST', 'actualAmount 必须是一个不小于 0 的数字');
        return true;
      }
      const settled = settleHold(db, { holdId, actualUsd: actual });
      if (!settled.ok) {
        if (settled.code === 'hold_not_found') {
          sendUserError(res, 404, 'HOLD_NOT_FOUND', settled.error);
        } else if (settled.code === 'hold_state') {
          sendUserError(res, 409, 'ORDER_STATE', settled.error);
        } else {
          sendUserError(res, 400, 'BAD_REQUEST', settled.error);
        }
        return true;
      }
      sendUserOk(res, {
        holdId: settled.holdId,
        charged: creditsOf(settled.chargedUsd),
        refunded: creditsOf(settled.refundedUsd),
        balanceAfter: creditsOf(settled.balanceAfter)
      });
      return true;
    }
    if (action === 'release') {
      const amount = numField(parsed.value, 'amount');
      const reason = strField(parsed.value, 'reason') ?? '';
      const released = releaseHold(db, {
        holdId,
        ...(amount === undefined ? {} : { amountUsd: amount }),
        reason
      });
      if (!released.ok) {
        if (released.code === 'hold_not_found') {
          sendUserError(res, 404, 'HOLD_NOT_FOUND', released.error);
        } else if (released.code === 'hold_state') {
          sendUserError(res, 409, 'ORDER_STATE', released.error);
        } else {
          sendUserError(res, 400, 'BAD_REQUEST', released.error);
        }
        return true;
      }
      sendUserOk(res, {
        holdId: released.holdId,
        released: creditsOf(released.releasedUsd),
        balanceAfter: creditsOf(released.balanceAfter)
      });
      return true;
    }
  }


  // ── 客服工单 · 退款 · 发票 · 风控(用户侧)─────────────────────
  //
  // 这一族是运营支撑层在**用户侧**的入口:
  //   · 工单:用户提单、查自己的单、看处理记录;
  //   · 退款:用户在工单里申请退积分,平台侧按工单真退到账本;
  //   · 发票:查账单、提交开票申请;
  //   · 风控:查自己被命中了什么、为什么、怎么申诉。
  //
  // 风控在**鉴权之后、干活之前**先查一次拦截:
  // 被拦的用户拿到的是「因为什么被拦 + 怎么申诉」,
  // 而不是一句干巴巴的失败。
  if (segs.length >= 1 && segs[0] === 'tickets') {
    // ── 工单列表 / 建单 ──
    if (segs.length === 1 && method === 'GET') {
      sendUserOk(res, { tickets: listSupportTickets(db, { accountId: auth.account.id }) });
      return true;
    }
    if (segs.length === 1 && method === 'POST') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
        return true;
      }
      const subject = strField(parsed.value, 'subject') ?? '';
      const body = strField(parsed.value, 'body') ?? '';
      const category = strField(parsed.value, 'category');
      const priority = strField(parsed.value, 'priority');
      const ref = strField(parsed.value, 'ref') ?? '';
      const created = createSupportTicket(db, {
        accountId: auth.account.id,
        uid: auth.uid,
        subject,
        body,
        ...(category === undefined ? {} : { category }),
        ...(priority === undefined ? {} : { priority }),
        ref
      });
      if (!created.ok) {
        sendUserError(res, 400, 'BAD_REQUEST', created.error);
        return true;
      }
      sendUserOk(res, { ticket: created.ticket });
      return true;
    }
    // ── 单张工单 ──
    if (segs.length === 2 && method === 'GET') {
      const ticket = getSupportTicket(db, segs[1] ?? '', auth.account.id);
      if (!ticket) {
        sendUserError(res, 404, 'NOT_FOUND', '工单不存在:' + (segs[1] ?? ''));
        return true;
      }
      sendUserOk(res, { ticket });
      return true;
    }
    // ── 用户补充材料(推进状态)──
    if (segs.length === 2 && method === 'PATCH') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
        return true;
      }
      const toStatus = strField(parsed.value, 'status') ?? '';
      const message = strField(parsed.value, 'message') ?? '';
      const moved = transitionSupportTicket(db, {
        id: segs[1] ?? '',
        toStatus,
        actor: 'user',
        message
      });
      if (!moved.ok) {
        sendUserError(res, 409, 'ORDER_STATE', moved.error);
        return true;
      }
      sendUserOk(res, { ticket: moved.ticket });
      return true;
    }
    // ── 申请退款(真退积分:账本与额度一起动)──
    if (segs.length === 3 && segs[2] === 'refund' && method === 'POST') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
        return true;
      }
      const amount = numField(parsed.value, 'amount');
      if (amount === undefined || !Number.isFinite(amount) || amount <= 0) {
        sendUserError(res, 400, 'BAD_REQUEST', '退款金额必须是一个大于 0 的数字');
        return true;
      }
      const reason = strField(parsed.value, 'reason') ?? '';
      const kind = strField(parsed.value, 'kind') ?? 'usage';
      const requestId = strField(parsed.value, 'requestId') ?? strField(parsed.value, 'request_id') ?? '';
      const refunded = refundOnTicket(db, {
        ticketId: segs[1] ?? '',
        accountId: auth.account.id,
        kind,
        amount,
        reason,
        requestId,
        actor: 'user',
      });
      if (!refunded.ok) {
        if (refunded.code === 'not_found') {
          sendUserError(res, 404, 'NOT_FOUND', refunded.error);
        } else if (refunded.code === 'insufficient_balance') {
          sendUserError(res, 402, 'INSUFFICIENT_BALANCE', refunded.error);
        } else {
          sendUserError(res, 400, 'BAD_REQUEST', refunded.error);
        }
        return true;
      }
      sendUserOk(res, { refund: refunded.refund, replayed: refunded.replayed });
      return true;
    }
  }

  // ── 退款单(用户看自己退过什么)──
  if (segs.length === 1 && segs[0] === 'refunds' && method === 'GET') {
    sendUserOk(res, { refunds: listRefunds(db, { accountId: auth.account.id }) });
    return true;
  }

  // ── 账单与发票 ──
  if (segs.length === 1 && segs[0] === 'bills' && method === 'GET') {
    sendUserOk(res, { bills: listBills(db) });
    return true;
  }
  if (segs.length === 1 && segs[0] === 'invoices') {
    if (method === 'GET') {
      sendUserOk(res, { invoices: listInvoices(db, { accountId: auth.account.id }) });
      return true;
    }
    if (method === 'POST') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
        return true;
      }
      const created = createInvoice(db, {
        accountId: auth.account.id,
        uid: auth.uid,
        period: strField(parsed.value, 'period') ?? '',
        title: strField(parsed.value, 'title') ?? '',
        taxNo: strField(parsed.value, 'taxNo') ?? strField(parsed.value, 'tax_no') ?? '',
        email: strField(parsed.value, 'email') ?? ''
      });
      if (!created.ok) {
        sendUserError(res, 400, 'BAD_REQUEST', created.error);
        return true;
      }
      sendUserOk(res, { invoice: created.invoice });
      return true;
    }
  }

  // ── 风控:查自己被命中了什么 ──
  if (segs.length === 1 && segs[0] === 'risk' && method === 'GET') {
    const events = listRiskEvents(db, { accountId: auth.account.id });
    const blocked = activeBlockOf(db, auth.account.id, Date.now());
    sendUserOk(res, {
      events,
      // 当前是否处于拦截中:被拦了要能看到「因为什么、怎么申诉」。
      blocked: blocked
        ? {
            reason: blocked.reason,
            appealPath: blocked.appealPath,
            blockedUntil: blocked.blockedUntil
          }
        : null
    });
    return true;
  }
  // ── 风控申诉 ──
  if (segs.length === 3 && segs[0] === 'risk' && segs[2] === 'appeal' && method === 'POST') {
    const parsed = parseJsonObject(await readBody(req));
    if (!parsed.ok) {
      sendUserError(res, 400, 'BAD_REQUEST', parsed.error);
      return true;
    }
    const eventId = segs[1] ?? '';
    const subject = strField(parsed.value, 'subject') ?? '风控申诉';
    const body = strField(parsed.value, 'body') ?? '';
    // 申诉走**工单**:受理、分类、处理记录都在同一张单上,不会散。
    const created = createSupportTicket(db, {
      accountId: auth.account.id,
      uid: auth.uid,
      subject,
      body: body === '' ? '对风控命中 ' + eventId + ' 提出申诉' : body,
      category: 'risk',
      ref: eventId
    });
    if (!created.ok) {
      sendUserError(res, 400, 'BAD_REQUEST', created.error);
      return true;
    }
    const appealed = appealRiskEvent(db, {
      id: eventId,
      ticketId: created.ticket.id,
      actor: 'user'
    });
    if (!appealed.ok) {
      sendUserError(res, 409, 'ORDER_STATE', appealed.error);
      return true;
    }
    sendUserOk(res, { ticket: created.ticket, event: appealed.event });
    return true;
  }
  // ── 计价 ────────────────────────────────────────────────────────
  if (segs.length === 1 && segs[0] === 'pricing' && method === 'GET') {
    sendUserOk(res, pricingView(db));
    return true;
  }

  sendUserError(res, 404, 'NOT_FOUND', '平台接口不存在:' + path);
  return true;
}
