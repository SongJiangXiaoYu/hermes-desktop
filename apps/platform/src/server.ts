import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import {
  PLATFORM_API_PREFIX,
  PLATFORM_SERVICE_NAME,
  PLATFORM_VERSION,
  validateSaleMultiplier
} from '@hermes/platform-core';
import { openPlatformDb } from './db.js';
import { fetchRouterLive, routerBaseUrl, type RouterLive } from './live.js';
import { listModels, patchModel } from './api/models.js';
import { validatePolicyPatch } from './policy.js';
import { listProviders, probeProviderHealth } from './api/providers.js';
import {
  createPlatformAccount,
  creditAccount,
  listAccounts,
  patchAccount,
  rotateAccountToken
} from './api/accounts.js';
import { listLedger } from './api/ledger.js';
import { listAlerts } from './api/alerts.js';
import {
  reconcilePayments,
  repairUncreditedPayments,
  settlementSummary
} from './api/payments.js';
import { handleUserApi } from './api/user-billing.js';
import {
  appealRiskEvent,
  listRiskEvents,
  recordRiskEvent,
  resolveRiskEvent
} from './api/risk.js';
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
} from './api/support.js';
import { judgeRateAbuse } from '@hermes/platform-core';
import { buildMetrics } from './api/metrics.js';
import { buildOverview } from './api/overview.js';
import { KEYRING_SOURCE, deleteManagedKey, upsertManagedKey } from './keyring-bridge.js';
import { PLATFORM_SECRET_ENV } from './keyring-local.js';
import { boolField, numField, parseJsonObject, readBody, sendJson, strField } from './http.js';

/**
 * 平台管理服务。
 *
 * 定位:平台侧运营面 —— 独立进程,直连调度服务用的**同一份** SQLite 账本。
 * 鉴权:除 /api/v1/health 外,所有 /api/v1/* 都要 Authorization: Bearer <平台管理令牌>。
 * 令牌来自 YUEYA_PLATFORM_TOKEN;没配置就一律 401(不放行)。
 *
 * 响应信封统一 { ok: true, data } / { ok: false, error }(与 packages/platform-core 一致)。
 */

export const PLATFORM_TOKEN_ENV = 'YUEYA_PLATFORM_TOKEN';

/**
 * 售价倍率的上限 —— **真源在 @hermes/platform-core**(那儿还有下限 0.01)。
 *
 * 这里只转出去,不再另写一份:两处各写一个上限,改了一边另一边就成了漏钱口子。
 */
export { MAX_SALE_MULTIPLIER } from '@hermes/platform-core';

export interface PlatformServerOptions {
  dbFile: string;
  port?: number;
  host?: string;
  /** 控制台静态资源目录;默认是构建产物旁的 console/ */
  staticDir?: string;
}

export interface PlatformServer {
  port: number;
  db: DatabaseSync;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8'
};

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** 鉴权。没配置令牌就是一律拒绝 —— 不放行。 */
function checkAuth(req: IncomingMessage): { ok: true } | { ok: false; status: number; error: string } {
  const expected = (process.env[PLATFORM_TOKEN_ENV] ?? '').trim();
  if (expected === '') {
    return {
      ok: false,
      status: 401,
      error: '未配置 ' + PLATFORM_TOKEN_ENV + ',平台管理端点不可用(请先设置该环境变量)'
    };
  }
  const header = (req.headers.authorization ?? '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) {
    return { ok: false, status: 401, error: '缺少 Authorization: Bearer <平台管理令牌>' };
  }
  const given = (m[1] ?? '').trim();
  if (!safeEqual(given, expected)) {
    return { ok: false, status: 401, error: '平台管理令牌不正确' };
  }
  return { ok: true };
}

/** 同源部署不需要 CORS;但允许本机回环地址的跨域(调试控制台时用)。 */
function corsOrigin(req: IncomingMessage): string | null {
  const origin = req.headers.origin;
  if (!origin) return null;
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin) ? origin : null;
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = corsOrigin(req);
  if (origin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'authorization,content-type');
}

export async function startPlatform(opts: PlatformServerOptions): Promise<PlatformServer> {
  const db = openPlatformDb(opts.dbFile);
  // 启动时间:健康检查里的 uptime 从这儿算。
  const startedAt = Date.now();
  const host = opts.host ?? '127.0.0.1';
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const staticRoots = opts.staticDir
    ? [resolve(opts.staticDir)]
    : [resolve(moduleDir, 'console'), resolve(moduleDir)];

  // 调度服务运行态的短缓存:每个请求都去探一次会把调度服务打挂,
  // 而熔断状态的变化本来就是秒级的,5 秒足够。
  let liveCache: { at: number; value: RouterLive } | null = null;
  const getLive = async (): Promise<RouterLive> => {
    if (liveCache && Date.now() - liveCache.at < 5000) return liveCache.value;
    const value = await fetchRouterLive(routerBaseUrl());
    liveCache = { at: Date.now(), value };
    return value;
  };

  const server = createServer((req, res) => {
    void (async () => {
      try {
        applyCors(req, res);
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = url.pathname;

        if (path === PLATFORM_API_PREFIX || path.startsWith(PLATFORM_API_PREFIX + '/')) {
          await handleApi(req, res, url, path);
          return;
        }
        // 用户接口族(/platform/v1/*):桌面端与 Web 端走这一族。
        // 自成一路,不混进 /api/v1 —— 管理端是运营用的(平台管理令牌),
        // 用户端是用户用的(用户接入令牌 + UID),鉴权方式根本不同。
        if (
          await handleUserApi(req, res, url, path, {
            db,
            version: PLATFORM_VERSION,
            startedAt
          })
        ) {
          return;
        }
        await serveStatic(req, res, path);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (res.headersSent) {
          res.end();
          return;
        }
        sendJson(res, 500, { ok: false, error: message });
      }
    })();
  });

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string
  ): Promise<void> {
    const segs = path
      .slice(PLATFORM_API_PREFIX.length)
      .split('/')
      .filter((s) => s !== '')
      .map((s) => decodeURIComponent(s));

    // 健康检查不需要鉴权(它就是给「平台活着没有」用的)。
    if (segs.length === 1 && segs[0] === 'health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const live = await getLive();
      const counts = db
        .prepare(
          'SELECT (SELECT COUNT(*) FROM accounts) AS accounts,' +
            ' (SELECT COUNT(*) FROM requests) AS requests,' +
            ' (SELECT COUNT(*) FROM ledger) AS ledger'
        )
        .get() as Record<string, unknown>;
      sendJson(res, 200, {
        ok: true,
        data: {
          service: PLATFORM_SERVICE_NAME,
          version: PLATFORM_VERSION,
          db: opts.dbFile,
          ledger: {
            accounts: Number(counts['accounts'] ?? 0),
            requests: Number(counts['requests'] ?? 0),
            ledgerRows: Number(counts['ledger'] ?? 0)
          },
          keyring: {
            source: KEYRING_SOURCE,
            secretConfigured: (process.env[PLATFORM_SECRET_ENV] ?? '').trim() !== ''
          },
          router: {
            connected: live.connected,
            baseUrl: live.baseUrl,
            note: live.note,
            models: live.models,
            breakers: live.breakers
          }
        }
      });
      return;
    }

    const auth = checkAuth(req);
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, error: auth.error });
      return;
    }

    const method = req.method ?? 'GET';

    // ── 总览 ────────────────────────────────────────────────────────
    if (segs.length === 1 && segs[0] === 'overview') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      sendJson(res, 200, { ok: true, data: buildOverview(db, await getLive()) });
      return;
    }

    // ── 模型池 ──────────────────────────────────────────────────────
    if (segs.length === 1 && segs[0] === 'models') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      sendJson(res, 200, { ok: true, data: listModels(db, await getLive()) });
      return;
    }
    if (segs.length === 2 && segs[0] === 'models') {
      if (method !== 'PATCH') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const id = segs[1] ?? '';
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const body = parsed.value;
      // 只认这四个字段,别的忽略。
      const listed = boolField(body, 'listed');
      const saleMultiplier = numField(body, 'sale_multiplier', 'saleMultiplier');
      const grayPercent = numField(body, 'gray_percent', 'grayPercent');
      const note = strField(body, 'note');
      if (saleMultiplier !== undefined) {
        // 范围判定只有一份(platform-core 的 validateSaleMultiplier:0.01~100)。
        // 越界一律 400 并说清原因 —— 宁可写不进去,也不能让一次手滑变成漏钱的口子。
        const checkedMultiplier = validateSaleMultiplier(saleMultiplier);
        if (!checkedMultiplier.ok) {
          sendJson(res, 400, { ok: false, error: checkedMultiplier.error });
          return;
        }
      }
      if (grayPercent !== undefined && (grayPercent < 0 || grayPercent > 100)) {
        sendJson(res, 400, { ok: false, error: '灰度比例必须在 0~100 之间' });
        return;
      }
      const patch = {
        ...(listed === undefined ? {} : { listed }),
        ...(saleMultiplier === undefined ? {} : { saleMultiplier }),
        ...(grayPercent === undefined ? {} : { grayPercent }),
        ...(note === undefined ? {} : { note: note.slice(0, 500) })
      };
      // 策略写错要**拒绝**,不能默默写进去。
      //
      // 售价倍率 ≤ 0 会让这一档变成**白送**(应收 = 成本 × 0 = 0)——
      // 那不是定价,是漏钱。灰度写 150 也不是「放量 150%」,那是写错了。
      // 夹逼成合法值等于把「你写错了」伪装成「你写对了」,运营不会知道。
      const checked = validatePolicyPatch(patch);
      if (!checked.ok) {
        sendJson(res, 400, { ok: false, error: checked.error });
        return;
      }
      const view = patchModel(db, id, patch, await getLive());
      if (!view) {
        sendJson(res, 404, { ok: false, error: '模型不存在:' + id });
        return;
      }
      sendJson(res, 200, { ok: true, data: view });
      return;
    }

    // ── 供应商 ──────────────────────────────────────────────────────
    if (segs.length === 1 && segs[0] === 'providers') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      sendJson(res, 200, { ok: true, data: listProviders(db, await getLive()) });
      return;
    }
    if (segs.length === 3 && segs[0] === 'providers' && segs[2] === 'key') {
      const provider = segs[1] ?? '';
      if (method === 'PUT') {
        const parsed = parseJsonObject(await readBody(req));
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: parsed.error });
          return;
        }
        const key = strField(parsed.value, 'key');
        if (key === undefined || key.trim() === '') {
          sendJson(res, 400, { ok: false, error: '请求体里要有 key 字段' });
          return;
        }
        try {
          const saved = upsertManagedKey(db, provider, key);
          sendJson(res, 200, {
            ok: true,
            data: { provider: saved.provider, masked: saved.masked, updatedAt: saved.updatedAt }
          });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          });
        }
        return;
      }
      if (method === 'DELETE') {
        const deleted = deleteManagedKey(db, provider);
        sendJson(res, 200, { ok: true, data: { provider, deleted } });
        return;
      }
      sendJson(res, 405, { ok: false, error: '方法不允许' });
      return;
    }
    if (segs.length === 3 && segs[0] === 'providers' && segs[2] === 'health') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const provider = segs[1] ?? '';
      const health = await probeProviderHealth(db, provider);
      sendJson(res, 200, { ok: true, data: { provider, ...health } });
      return;
    }

    // ── 账户 ────────────────────────────────────────────────────────
    if (segs.length === 1 && segs[0] === 'accounts') {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, data: listAccounts(db) });
        return;
      }
      if (method === 'POST') {
        const parsed = parseJsonObject(await readBody(req));
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: parsed.error });
          return;
        }
        const label = strField(parsed.value, 'label') ?? '';
        const quotaUsd = numField(parsed.value, 'quota_usd', 'quotaUsd') ?? 0;
        if (!Number.isFinite(quotaUsd) || quotaUsd < 0) {
          sendJson(res, 400, { ok: false, error: '额度必须是非负数字' });
          return;
        }
        const created = createPlatformAccount(db, label.trim(), quotaUsd);
        sendJson(res, 200, {
          ok: true,
          data: { account: created.account, token: created.token, tokenShownOnce: true }
        });
        return;
      }
      sendJson(res, 405, { ok: false, error: '方法不允许' });
      return;
    }
    if (segs.length === 2 && segs[0] === 'accounts') {
      if (method !== 'PATCH') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const id = segs[1] ?? '';
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const body = parsed.value;
      const label = strField(body, 'label');
      const quotaUsd = numField(body, 'quota_usd', 'quotaUsd');
      const status = strField(body, 'status');
      if (status !== undefined && status !== 'active' && status !== 'suspended') {
        sendJson(res, 400, { ok: false, error: '状态只能是 active 或 suspended' });
        return;
      }
      if (quotaUsd !== undefined && (!Number.isFinite(quotaUsd) || quotaUsd < 0)) {
        sendJson(res, 400, { ok: false, error: '额度必须是非负数字' });
        return;
      }
      const view = patchAccount(db, id, {
        ...(label === undefined ? {} : { label }),
        ...(quotaUsd === undefined ? {} : { quotaUsd }),
        ...(status === undefined ? {} : { status: status as 'active' | 'suspended' })
      });
      if (!view) {
        sendJson(res, 404, { ok: false, error: '账户不存在:' + id });
        return;
      }
      sendJson(res, 200, { ok: true, data: view });
      return;
    }
    if (segs.length === 3 && segs[0] === 'accounts' && segs[2] === 'token') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const id = segs[1] ?? '';
      try {
        const rotated = rotateAccountToken(db, id);
        sendJson(res, 200, {
          ok: true,
          data: { account: rotated.account, token: rotated.token, tokenShownOnce: true }
        });
      } catch (err) {
        sendJson(res, 404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    // ── 充值入账(支付对账验签之后调它)────────────────────────────
    if (segs.length === 3 && segs[0] === 'accounts' && segs[2] === 'credit') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const id = segs[1] ?? '';
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const amountUsd =
        numField(parsed.value, 'amount_usd') ??
        numField(parsed.value, 'amountUsd') ??
        numField(parsed.value, 'amount');
      if (amountUsd === undefined || !Number.isFinite(amountUsd) || amountUsd <= 0) {
        sendJson(res, 400, { ok: false, error: '充值金额必须是一个大于 0 的数字' });
        return;
      }
      const ref = strField(parsed.value, 'ref') ?? '';
      const requestId =
        strField(parsed.value, 'request_id') ?? strField(parsed.value, 'requestId') ?? '';
      const credited = creditAccount(db, id, { amountUsd, ref, requestId });
      if (!credited.ok) {
        sendJson(res, 404, { ok: false, error: credited.error });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        data: {
          accountId: id,
          amountUsd: credited.amountUsd,
          balanceAfter: credited.balanceAfter,
          // replayed = 这次是重复回调,没有重复入账(幂等)。
          replayed: credited.replayed
        }
      });
      return;
    }

    // ── 支付对账与清算(运营支撑层)────────────────────────────────
    //
    // 这几个是**运营用的**动作,走平台管理令牌(与用户接口族分开):
    // 对账看「渠道说付了」与「账本说到了」差多少,清算看每个渠道
    // 收了多少钱、手续费多少、平台留多少。
    if (segs.length === 2 && segs[0] === 'pay' && segs[1] === 'reconcile') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const from = Number(url.searchParams.get('from') ?? '0');
      const to = Number(url.searchParams.get('to') ?? String(Number.MAX_SAFE_INTEGER));
      sendJson(res, 200, {
        ok: true,
        data: reconcilePayments(db, {
          from: Number.isFinite(from) ? from : 0,
          to: Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER
        })
      });
      return;
    }
    if (segs.length === 3 && segs[0] === 'pay' && segs[1] === 'reconcile' && segs[2] === 'repair') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const result = repairUncreditedPayments(db);
      sendJson(res, 200, {
        ok: true,
        data: {
          ...result,
          // 补完立刻再对一次:差异应该少了,少了多少一目了然。
          after: reconcilePayments(db)
        }
      });
      return;
    }
    if (segs.length === 2 && segs[0] === 'pay' && segs[1] === 'settlement') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const from = Number(url.searchParams.get('from') ?? '0');
      const to = Number(url.searchParams.get('to') ?? String(Number.MAX_SAFE_INTEGER));
      sendJson(res, 200, {
        ok: true,
        data: settlementSummary(db, {
          from: Number.isFinite(from) ? from : 0,
          to: Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER
        })
      });
      return;
    }


    // ── 客服工单(运营侧)───────────────────────────────────────────
    //
    // 走平台管理令牌:这些是**客服**的动作,不是用户能自己调的。
    // 用户侧那一族在 /platform/v1/tickets(见 user-billing.ts)。
    if (segs.length === 1 && segs[0] === 'tickets') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const status = url.searchParams.get('status') ?? undefined;
      const accountId = url.searchParams.get('accountId') ?? undefined;
      sendJson(res, 200, {
        ok: true,
        data: listSupportTickets(db, {
          ...(status ? { status } : {}),
          ...(accountId ? { accountId } : {})
        })
      });
      return;
    }
    if (segs.length === 2 && segs[0] === 'tickets' && method === 'GET') {
      const ticket = getSupportTicket(db, segs[1] ?? '');
      if (!ticket) {
        sendJson(res, 404, { ok: false, error: '工单不存在:' + (segs[1] ?? '') });
        return;
      }
      sendJson(res, 200, { ok: true, data: ticket });
      return;
    }
    // 状态流转 + 客服回复
    if (segs.length === 3 && segs[0] === 'tickets' && segs[2] === 'status' && method === 'POST') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const moved = transitionSupportTicket(db, {
        id: segs[1] ?? '',
        toStatus: strField(parsed.value, 'toStatus') ?? strField(parsed.value, 'status') ?? '',
        actor: strField(parsed.value, 'actor') ?? 'support',
        message: strField(parsed.value, 'message') ?? '',
        reply: strField(parsed.value, 'reply')
      });
      if (!moved.ok) {
        sendJson(res, 409, { ok: false, error: moved.error });
        return;
      }
      sendJson(res, 200, { ok: true, data: moved.ticket });
      return;
    }
    // 退款(真退积分)
    if (segs.length === 3 && segs[0] === 'tickets' && segs[2] === 'refund' && method === 'POST') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const ticketId = segs[1] ?? '';
      const ticket = getSupportTicket(db, ticketId);
      if (!ticket) {
        sendJson(res, 404, { ok: false, error: '工单不存在:' + ticketId });
        return;
      }
      const amount = numField(parsed.value, 'amount');
      if (amount === undefined || !Number.isFinite(amount) || amount <= 0) {
        sendJson(res, 400, { ok: false, error: '退款金额必须是一个大于 0 的数字' });
        return;
      }
      const refunded = refundOnTicket(db, {
        ticketId,
        accountId: ticket.accountId,
        kind: strField(parsed.value, 'kind') ?? 'usage',
        amount,
        reason: strField(parsed.value, 'reason') ?? '',
        requestId: strField(parsed.value, 'requestId') ?? strField(parsed.value, 'request_id') ?? '',
        actor: strField(parsed.value, 'actor') ?? 'support'
      });
      if (!refunded.ok) {
        sendJson(res, refunded.code === 'not_found' ? 404 : 400, {
          ok: false,
          error: refunded.error
        });
        return;
      }
      sendJson(res, 200, { ok: true, data: refunded.refund, replayed: refunded.replayed });
      return;
    }

    // ── 退款单 / 账单 / 发票(运营侧)───────────────────────────────
    if (segs.length === 1 && segs[0] === 'refunds') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const accountId = url.searchParams.get('accountId') ?? undefined;
      sendJson(res, 200, {
        ok: true,
        data: listRefunds(db, { ...(accountId ? { accountId } : {}) })
      });
      return;
    }
    if (segs.length === 1 && segs[0] === 'bills' && method === 'GET') {
      sendJson(res, 200, { ok: true, data: listBills(db) });
      return;
    }
    if (segs.length === 1 && segs[0] === 'invoices') {
      if (method === 'GET') {
        const accountId = url.searchParams.get('accountId') ?? undefined;
        sendJson(res, 200, {
          ok: true,
          data: listInvoices(db, { ...(accountId ? { accountId } : {}) })
        });
        return;
      }
      if (method === 'POST') {
        const parsed = parseJsonObject(await readBody(req));
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: parsed.error });
          return;
        }
        const created = createInvoice(db, {
          accountId: strField(parsed.value, 'accountId') ?? '',
          uid: strField(parsed.value, 'uid') ?? '',
          period: strField(parsed.value, 'period') ?? '',
          title: strField(parsed.value, 'title') ?? '',
          taxNo: strField(parsed.value, 'taxNo') ?? strField(parsed.value, 'tax_no') ?? '',
          email: strField(parsed.value, 'email') ?? ''
        });
        if (!created.ok) {
          sendJson(res, 400, { ok: false, error: created.error });
          return;
        }
        sendJson(res, 200, { ok: true, data: created.invoice });
        return;
      }
    }

    // ── 风控(运营侧)───────────────────────────────────────────────
    //
    // 三个动作:查命中 / 扫刷量 / 落结论(判误伤就恢复)。
    if (segs.length === 1 && segs[0] === 'risk' && method === 'GET') {
      const accountId = url.searchParams.get('accountId') ?? undefined;
      const resolution = url.searchParams.get('resolution') ?? undefined;
      sendJson(res, 200, {
        ok: true,
        data: listRiskEvents(db, {
          ...(accountId ? { accountId } : {}),
          ...(resolution ? { resolution } : {})
        })
      });
      return;
    }
    // 扫描刷量:按账号统计窗口内的风控命中,超阈值的落一条新事件。
    if (segs.length === 2 && segs[0] === 'risk' && segs[1] === 'scan') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const now = Date.now();
      const windowMs = 60_000;
      const maxHits = 20;
      const accounts = db
        .prepare('SELECT id, uid FROM accounts')
        .all() as Array<Record<string, unknown>>;
      const created: unknown[] = [];
      for (const account of accounts) {
        const accountId = String(account['id']);
        const hits = db
          .prepare(
            'SELECT created_at FROM support_risk_event WHERE account_id = ? AND created_at >= ?'
          )
          .all(accountId, now - windowMs) as Array<Record<string, unknown>>;
        const verdict = judgeRateAbuse(
          hits.map((h) => ({ at: Number(h['created_at'] ?? 0) })),
          now,
          { windowMs, maxHits, blockMs: 300_000 }
        );
        if (!verdict.hit) continue;
        created.push(
          recordRiskEvent(db, {
            accountId,
            uid: String(account['uid'] ?? ''),
            verdict
          })
        );
      }
      sendJson(res, 200, { ok: true, data: { scanned: accounts.length, hits: created } });
      return;
    }
    // 落结论:resolved(确实是风险)/ dismissed(误伤,恢复)
    if (segs.length === 3 && segs[0] === 'risk' && segs[2] === 'resolve' && method === 'POST') {
      const parsed = parseJsonObject(await readBody(req));
      if (!parsed.ok) {
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const resolved = resolveRiskEvent(db, {
        id: segs[1] ?? '',
        resolution: strField(parsed.value, 'resolution') ?? '',
        note: strField(parsed.value, 'note') ?? ''
      });
      if (!resolved.ok) {
        sendJson(res, 400, { ok: false, error: resolved.error });
        return;
      }
      sendJson(res, 200, { ok: true, data: resolved.event });
      return;
    }
    // ── 流水 ────────────────────────────────────────────────────────
    if (segs.length === 1 && segs[0] === 'ledger') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const accountId = url.searchParams.get('accountId') ?? undefined;
      const kind = url.searchParams.get('kind') ?? undefined;
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw === null ? undefined : Number(limitRaw);
      sendJson(res, 200, {
        ok: true,
        data: listLedger(db, {
          ...(accountId ? { accountId } : {}),
          ...(kind ? { kind } : {}),
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {})
        })
      });
      return;
    }

    // ── 熔断告警 ────────────────────────────────────────────────────
    //
    // 只读端点:熔断状态本身是**进程内**的(平台看不到调度进程的内存),
    // 告警行是跨进程可见的那一半 —— 这里查的是「发生过什么」,
    // 不是「现在熔断了没有」(那个仍然是快照,见 /v1/platform/live)。
    if (segs.length === 1 && segs[0] === 'alerts') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const limitRaw = Number(url.searchParams.get('limit') ?? '100');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 100;
      sendJson(res, 200, { ok: true, data: listAlerts(db, { limit }) });
      return;
    }

    // ── 看板 ────────────────────────────────────────────────────────
    if (segs.length === 1 && segs[0] === 'metrics') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: '方法不允许' });
        return;
      }
      const hoursRaw = Number(url.searchParams.get('hours') ?? '0');
      const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 0;
      const accountId = url.searchParams.get('accountId') ?? undefined;
      sendJson(res, 200, {
        ok: true,
        data: buildMetrics(db, {
          hours,
          ...(accountId ? { accountId } : {})
        })
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  /** 静态托管控制台。找不到的路径回 index.html(SPA 回退)。 */
  async function serveStatic(
    req: IncomingMessage,
    res: ServerResponse,
    path: string
  ): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: '方法不允许' });
      return;
    }
    const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
    for (const root of staticRoots) {
      const target = resolve(root, rel);
      if (!target.startsWith(root + sep) && target !== root) continue;
      const info = await stat(target).catch(() => null);
      if (info && info.isFile()) {
        const body = await readFile(target);
        res.writeHead(200, {
          'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
          'content-length': body.length
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
    }
    // SPA 回退
    for (const root of staticRoots) {
      const index = resolve(root, 'index.html');
      const info = await stat(index).catch(() => null);
      if (info && info.isFile()) {
        const body = await readFile(index);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': body.length
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
    }
    sendJson(res, 404, {
      ok: false,
      error: '控制台还没构建(先跑 npm run build --workspace=@hermes/platform)'
    });
  }

  await new Promise<void>((resolvePromise, reject) => {
    const onError = (err: Error): void => {
      reject(err);
    };
    server.once('error', onError);
    server.listen(opts.port ?? 8788, host, () => {
      server.removeListener('error', onError);
      resolvePromise();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 8788);

  return {
    port,
    db,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            /* 已经关了就算了 */
          }
          resolvePromise();
        });
      })
  };
}
