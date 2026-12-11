import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { CNY_PER_USD } from '@hermes/router-core';
import { openRouterDb } from './db.js';
import { platformLiveEnabled, readPlatformLive } from './platform-live.js';
import { authenticate, bearerToken } from './auth.js';
import { DEFAULT_BILLING_MODE, LEDGER_KIND_USAGE, ROUTER_SERVICE_NAME, ROUTER_VERSION } from './constants.js';
import type { BillingMode } from './billing.js';
import {
  areModelsPriced,
  isModelPriced,
  modelIdFor,
  priceNoteFor,
  ROUTER_MODELS
} from './models.js';
import { handleChat, uidOf, type ChatBody } from './chat.js';
import { handleOrchestrate, type OrchestrateBody } from './orchestrate.js';
import { aggregateMetrics, type LedgerRow, type MetricsRow } from './metrics.js';
import { verifyAnswer } from './verify-call.js';
import { sendBadRequest, sendError } from './errors.js';
import { breakers } from './breaker.js';

export interface RouterServerOptions {
  dbFile: string;
  port?: number;
  host?: string;
  /** 计费模式:决定决策开销算不算进用户的账(见 billing.ts) */
  billingMode?: BillingMode;
}

export interface RouterServer {
  port: number;
  db: DatabaseSync;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  // 响应头已经发出去了就发不了 JSON 错误体 —— 但响应必须结束。
  // 什么都不做的话,客户端会一直挂着等这个响应结束(见 chat.ts 的断流处理)。
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

/** 路由服务。端点:GET /v1/health、GET /v1/balance、GET /v1/usage、POST /v1/chat/completions */
export async function startRouter(opts: RouterServerOptions): Promise<RouterServer> {
  const db = openRouterDb(opts.dbFile);
  const host = opts.host ?? '127.0.0.1';
  const billingMode = opts.billingMode ?? DEFAULT_BILLING_MODE;

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = url.pathname;

        if (req.method === 'GET' && path === '/v1/health') {
          sendJson(res, 200, {
            ok: true,
            service: ROUTER_SERVICE_NAME,
            version: ROUTER_VERSION,
            models: ROUTER_MODELS.filter((m) => m.enabled).map((m) => m.id)
          });
          return;
        }

        // ── 平台运行态(只读)─────────────────────────────────────────
        //
        // 熔断状态活在**这个进程的内存里**,平台是另一个进程,看不见。
        // 这个端点把它暴露出去 —— 平台据此显示「哪家在冷却」,
        // 而不是显示「未接入」或者更糟:假装没熔断。
        //
        // 鉴权用 YUEYA_ROUTER_TOKEN(与账号令牌是两回事:这是**运营**的令牌,
        // 给平台进程用的)。没配这个变量时这个端点**不存在**(404)——
        // 运行态是运营信息,不该裸奔在局域网里。
        if (req.method === 'GET' && path === '/v1/platform/live') {
          const expected = (process.env['YUEYA_ROUTER_TOKEN'] ?? '').trim();
          if (expected === '' || !platformLiveEnabled()) {
            sendError(res, 404, 'bad_request', 'not found');
            return;
          }
          const given = bearerToken(req.headers.authorization);
          // 令牌用**定时比较**:它是对的密钥,早一秒比晚一秒被猜出来。
          const a = Buffer.from(given ?? '');
          const b = Buffer.from(expected);
          const same = a.length === b.length && timingSafeEqual(a, b);
          if (!same) {
            sendError(res, 401, 'unauthorized', '调度服务运行态令牌不正确');
            return;
          }
          sendJson(res, 200, { ok: true, data: readPlatformLive() });
          return;
        }

        if (req.method === 'GET' && path === '/v1/models') {
          // 模型表与它的单价。
          //
          // 界面用它显示「这个模型多少钱」,端到端脚本用它按官网单价验算金额 ——
          // 免得脚本里抄一份单价:抄的那份与模型表对不上时,验收就成了自说自话。
          sendJson(res, 200, {
            ok: true,
            data: {
              // 元 → 美元的汇率。消费方要自己折算时得知道这一档。
              cnyPerUsd: CNY_PER_USD,
              models: ROUTER_MODELS.filter((m) => m.enabled).map((m) => ({
                id: m.id,
                provider: m.provider,
                model: m.model,
                tier: m.tier,
                costIn: m.costIn,
                costOut: m.costOut,
                currency: m.currency,
                // 缓存命中价:没核对过官网缓存价时是 null(那一部分按输入价记)。
                cacheReadIn: m.cacheReadIn ?? null,
                // 长上下文分档:没有分档是 null。
                priceTiers: m.priceTiers ?? null,
                // 优先服务倍率:没声明就是 1(标准服务)。
                priorityMultiplier: m.priorityMultiplier ?? 1,
                priced: isModelPriced(m.provider, m.model),
                source: m.source
              }))
            }
          });
          return;
        }

        if (req.method === 'GET' && path === '/v1/balance') {
          const auth = authenticate(db, req.headers.authorization);
          if (!auth.ok) {
            sendError(res, auth.status, 'unauthorized', auth.error ?? '身份验证没通过');
            return;
          }
          const account = auth.account!;
          // 余额的三个数是账本里所有请求金额的和。账本里只要出现过一个
          // 没核对过官网单价的模型,这个和就少算了 —— 那时的 0 不是「没花钱」,
          // 是「没按价算」。所以余额必须带 priced 标志,让界面显示「未定价」,
          // 而不是显示「已用 0 USD」。
          //
          // 口径与 /v1/usage 逐行那个标志完全一致(判据都是 isModelPriced),
          // 少改一处就会出现「同一笔调用两个口径」。
          const usedModels = db.prepare(
            'SELECT DISTINCT provider, model FROM requests WHERE account_id = ?'
          ).all(account.id) as Array<{ provider: string; model: string }>;
          // UID:这个账号的账本里出现过哪些 uid。
          //
          // **余额本身仍然按账户聚合**(不按 uid 拆)—— 拆了就成了另一个口径。
          // 这里给的是「这个账号背后是哪些用户」的凭据:明细按 uid 就能分组,
          // 平台侧据此按用户对账。没带过的 uid 不列(空串不是用户)。
          const usedUids = db.prepare(
            "SELECT DISTINCT uid FROM requests WHERE account_id = ? AND uid <> '' ORDER BY uid"
          ).all(account.id) as Array<{ uid: string }>;
          sendJson(res, 200, {
            ok: true,
            data: {
              // 本次请求带来的 uid(回显):让调用方确认平台收到的是哪一个。
              uid: uidOf(req),
              // 这个账号账本里出现过的 uid(去重、按字典序)。
              uids: usedUids.map((r) => String(r['uid'])),
              quota_usd: account.quota_usd,
              used_usd: account.used_usd,
              // 冻结中(已预扣未结算):钱还在用户名下,只是暂时不能花。
              held_usd: account.held_usd,
              // 可用 = 总额 − 已用 − 冻结。
              // **必须减掉冻结**:把冻结的部分算成可用,界面上就会显示
              // 「还有钱」,然后请求一发出去就被 402 拒 —— 那是在骗用户。
              remaining_usd: Math.round(
                Math.max(account.quota_usd - account.used_usd - account.held_usd, 0) * 1000000
              ) / 1000000,
              // 计费模式:界面要靠它决定「路由开销」那一行写不写「不计入账单」。
              billing_mode: billingMode,
              // 「这个账号用过的模型是不是都算已定价」。
              // 决策那一跳没发出去时落的那行占位名(decision-model-unavailable)
              // 不参与判断 —— 它代表「那一跳压根没发」,不是「用过一个没核对过
              // 单价的模型」。算进去的话,整个账户的余额会被冤枉成「未定价」,
              // 而同一账户的执行行其实是按官网价算出来的。
              // 判据在 areModelsPriced 里(见 models.ts 的 isPlaceholderModelName)。
              priced: areModelsPriced(usedModels)
            }
          });
          return;
        }

        if (req.method === 'GET' && path === '/v1/usage') {
          const auth = authenticate(db, req.headers.authorization);
          if (!auth.ok) {
            sendError(res, auth.status, 'unauthorized', auth.error ?? '身份验证没通过');
            return;
          }
          const rows = db.prepare(
            'SELECT id, task_id, uid, role, tier, provider, model, input_tokens, output_tokens,' +
              ' cost_usd, latency_ms, usage_estimated, status, error, kind,' +
              ' parent_request_id, decision, cache_read_tokens, priority_tier, created_at' +
              ' FROM requests WHERE account_id = ?' +
              ' ORDER BY created_at DESC, rowid DESC LIMIT 50'
          ).all(auth.account!.id) as Array<Record<string, unknown>>;
          sendJson(res, 200, {
            ok: true,
            data: {
              requests: rows.map((r) => ({
                id: String(r['id']),
                taskId: String(r['task_id'] ?? ''),
                // UID:这一行是哪个用户的那一跳 —— 明细按 uid 就能分组。
                // 没带就是空串:没有就是没有,不拿别的值顶替。
                uid: String(r['uid'] ?? ''),
                role: String(r['role']),
                tier: String(r['tier']),
                provider: String(r['provider']),
                model: String(r['model']),
                // 这一行实际用的模型的 id(从模型表查出来的)。
                // 账本里存的是上游模型名,而决策记录里的 preferredModel 是模型 id ——
                // 两套命名空间。消费方要比「AI 原本想用谁 vs 实际用了谁」,
                // 得拿这个 id 去比,不能拿上游模型名去比 id。
                modelId: modelIdFor(String(r['provider']), String(r['model'])),
                inputTokens: Number(r['input_tokens'] ?? 0),
                outputTokens: Number(r['output_tokens'] ?? 0),
                // 命中缓存的输入 token 数:没有核对过缓存价时它按标准输入价记,
                // 但命中量留着 —— 补上价格能重算。
                cacheReadTokens: Number(r['cache_read_tokens'] ?? 0),
                // 这次用的服务档:standard / priority(优先服务 1.5 倍)。
                priorityTier: String(r['priority_tier'] ?? ''),
                costUsd: Number(r['cost_usd'] ?? 0),
                // 单价没核对过时 costUsd 是 0,但那是「未定价」不是「免费」——
                // 消费方要靠这个标志显示「未定价」。
                priced: isModelPriced(String(r['provider']), String(r['model'])),
                // 单价口径说明(比如「空闲时段价,高峰时段翻倍」)。
                // 金额是按这个口径算的 —— 不写出来,读的人会以为那就是实收。
                priceNote: priceNoteFor(String(r['provider']), String(r['model'])),
                latencyMs: Number(r['latency_ms'] ?? 0),
                usageEstimated: Number(r['usage_estimated'] ?? 0) === 1,
                status: String(r['status']),
                error: String(r['error'] ?? ''),
                // 这一行是决策调用还是执行调用 —— 消费方要能分开算两笔钱。
                kind: String(r['kind'] ?? LEDGER_KIND_USAGE),
                // 执行行指向它依据的那次决策行;决策行本身是空串。
                parentRequestId: String(r['parent_request_id'] ?? ''),
                // 决策元数据:账本里存的那份 JSON 字符串(没存就是空串)。
                //
                // **这一段是内部存储格式**,字段名是 camelCase,但**有两种形状**:
                //   DecisionRecord       —— AI 判的 / 规则兜底的(有难度、有耗时);
                //   PinnedDecisionRecord —— 客户端钉住的那一跳(压根没有决策跳:
                //                          难度是空串、**没有 latencyMs**)。
                // **判别器只有 source**(ai / rule_fallback / pinned)——
                // 类型层也真能按它判别(DecisionRecord.source 不含 'pinned')。
                //   字段名:difficulty / source / preferredModel / reason /
                //         confidence / promptVersion / fallbackReason
                //         (+ latencyMs,只有 DecisionRecord 有)
                //
                // 消费方(Task 7 的界面)要把它翻译成自己那套名字,转换在
                // packages/ui/src/components/RouterPanel.tsx 里做 —— Task 7 才加那个函数,
                // 现在仓库里还没有它(core 的 /api/router/status 原样透传这一段,不会丢字段):
                //   source         → decisionSource
                //   preferredModel → decisionPreferred
                //   reason         → decisionReason
                //   confidence     → decisionConfidence
                //   latencyMs      → decisionLatencyMs
                //   difficulty / promptVersion / fallbackReason 名字不变
                //
                // 服务端不在这里翻译:那是展示口径,归界面那一侧。
                // 这里只负责把原始记录原样带出来 —— 在服务端再造一套字段名,
                // 就会出现两个真源,改一处忘另一处,界面静默显示成错的值。
                //
                // 别把这一套和「线上契约」搞混(两套字段名,各有各的转换点):
                //   线上契约(元数据行 + 响应头)→ snake_case,
                //     那一套在 packages/core/src/providers/yueya.ts 的 toRouteInfo()
                //     里翻译成 core 内部事件的 camelCase。
                //   账本存储(requests.decision)→ camelCase,与 DecisionRecord 同名。
                decision: String(r['decision'] ?? ''),
                createdAt: Number(r['created_at'] ?? 0)
              }))
            }
          });
          return;
        }

        if (req.method === 'GET' && path === '/v1/metrics') {
          const auth = authenticate(db, req.headers.authorization);
          if (!auth.ok) {
            sendError(res, auth.status, 'unauthorized', auth.error ?? '身份验证没通过');
            return;
          }
          const account = auth.account!;
          // 窗口:hours=N 表示最近 N 小时;不给就是全部。
          //
          // 两张表取**同一个窗口** —— 明细是近一小时的、流水是三个月的,
          // 金额口径就错位了(明细与流水的对账立刻对不上)。
          const hoursParam = Number(url.searchParams.get('hours') ?? '0');
          const hours = Number.isFinite(hoursParam) && hoursParam > 0 ? hoursParam : 0;
          const toMs = Date.now();
          const fromMs = hours > 0 ? toMs - hours * 3600_000 : 0;
          const where = fromMs > 0 ? ' AND created_at >= ?' : '';
          const params = fromMs > 0 ? [account.id, fromMs] : [account.id];

          const rows = db.prepare(
            'SELECT kind, tier, provider, model, status, latency_ms, cost_usd, created_at, decision' +
              ' FROM requests WHERE account_id = ?' + where +
              ' ORDER BY created_at DESC, rowid DESC LIMIT 50000'
          ).all(...params) as Array<Record<string, unknown>>;
          const ledgerRows = db.prepare(
            'SELECT kind, amount_usd FROM ledger WHERE account_id = ?' + where +
              ' ORDER BY id DESC LIMIT 50000'
          ).all(...params) as Array<Record<string, unknown>>;

          const metrics = aggregateMetrics({
            rows: rows.map(
              (r): MetricsRow => ({
                kind: String(r['kind'] ?? ''),
                tier: String(r['tier'] ?? ''),
                provider: String(r['provider'] ?? ''),
                // model 要带上:没有模型名就判不出「这一跳有没有按价算」。
                model: String(r['model'] ?? ''),
                status: String(r['status'] ?? ''),
                latencyMs: Number(r['latency_ms'] ?? 0),
                costUsd: Number(r['cost_usd'] ?? 0),
                createdAt: Number(r['created_at'] ?? 0),
                decision: String(r['decision'] ?? '')
              })
            ),
            ledgerRows: ledgerRows.map(
              (r): LedgerRow => ({
                kind: String(r['kind'] ?? ''),
                amountUsd: Number(r['amount_usd'] ?? 0)
              })
            ),
            fromMs,
            toMs,
            hours
          });

          sendJson(res, 200, {
            ok: true,
            data: {
              ...metrics,
              // 上游熔断状态:这一段是**进程内**的状态(所有账号共享),
              // 不是这个账号的账本数据 —— 如实标出来,别让人误以为它按账号分。
              upstream_breakers: breakers.all()
            }
          });
          return;
        }

        if (req.method === 'POST' && path === '/v1/verify') {
          const auth = authenticate(db, req.headers.authorization);
          if (!auth.ok) {
            sendError(res, auth.status, 'unauthorized', auth.error ?? '身份验证没通过');
            return;
          }
          const raw = await readBody(req);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            sendBadRequest(res, [
              { field: 'body', code: 'body_not_object', message: '请求体不是合法 JSON' }
            ]);
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendBadRequest(res, [
              { field: 'body', code: 'body_not_object', message: '请求体必须是 JSON 对象' }
            ]);
            return;
          }
          const body = parsed as { requirement?: unknown; answer?: unknown };
          const requirement = typeof body.requirement === 'string' ? body.requirement : '';
          const answer = typeof body.answer === 'string' ? body.answer : '';
          if (!requirement.trim() || !answer.trim()) {
            // 尺子或答案缺一个,就验不了 —— 说清楚,不要拿空串去问模型。
            sendError(res, 400, 'bad_request', 'requirement 与 answer 都要有内容');
            return;
          }
          const result = await verifyAnswer(db, auth.account!, { requirement, answer }, {
            taskId: String(req.headers['x-yueya-task-id'] ?? ''),
            // UID:验收那一跳也带着 —— 平台侧按用户对账时要算进去。
            uid: uidOf(req),
            billingMode
          });
          // 验收没跑成也是 200:结论在 data.known 里(见 verify.ts 的口径)。
          // 用状态码表达「验收失败」会让人以为请求本身坏了。
          sendJson(res, 200, { ok: true, data: result });
          return;
        }

        if (req.method === 'POST' && path === '/v1/orchestrate') {
          // 鉴权与请求体解析照抄 /v1/verify 那一套 —— 别另发明一套。
          const auth = authenticate(db, req.headers.authorization);
          if (!auth.ok) {
            sendError(res, auth.status, 'unauthorized', auth.error ?? '身份验证没通过');
            return;
          }
          const raw = await readBody(req);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            sendBadRequest(res, [
              { field: 'body', code: 'body_not_object', message: '请求体不是合法 JSON' }
            ]);
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendBadRequest(res, [
              { field: 'body', code: 'body_not_object', message: '请求体必须是 JSON 对象' }
            ]);
            return;
          }
          // 没判出编排也是 200:结论在 data 里(见 orchestrate.ts 的口径)。
          await handleOrchestrate(db, auth.account!, parsed as OrchestrateBody, req, res, billingMode);
          return;
        }

        if (req.method === 'POST' && path === '/v1/chat/completions') {
          const auth = authenticate(db, req.headers.authorization);
          if (!auth.ok) {
            sendError(res, auth.status, 'unauthorized', auth.error ?? '身份验证没通过');
            return;
          }
          const raw = await readBody(req);
          let body: unknown;
          try {
            body = JSON.parse(raw);
          } catch {
            sendBadRequest(res, [
              { field: 'body', code: 'body_not_object', message: '请求体不是合法 JSON' }
            ]);
            return;
          }
          // 请求体得是个对象 —— null / 数组 / 数字都当 400,别让它们变成 500
          if (typeof body !== 'object' || body === null || Array.isArray(body)) {
            sendBadRequest(res, [
              { field: 'body', code: 'body_not_object', message: '请求体必须是 JSON 对象' }
            ]);
            return;
          }
          await handleChat(db, auth.account!, body as ChatBody, req, res, billingMode);
          return;
        }

        sendError(res, 404, 'bad_request', 'not found');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // 响应头已经发出去了就发不了 JSON 错误体 —— 但响应必须结束,
        // 否则客户端会一直挂着等流结束(见 chat.ts 的断流处理)。
        if (res.headersSent) {
          console.error('[yueya-router] 响应已开始后出错(结束响应): ' + message);
          res.end();
          return;
        }
        sendError(res, 500, 'internal_error', message);
      }
    })();
  });

  // 端口被占用时 listen 会抛 'error' 事件,不会走 resolve —— 必须 reject,
  // 否则 CLI 会一直挂着,只留一个栈。
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => { reject(err); };
    server.once('error', onError);
    server.listen(opts.port ?? 8787, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 8787);

  return {
    port,
    db,
    // 账本句柄也要关 —— SQLite 开着的时候删不掉它的文件,
    // 每跑一次测试就往 %TEMP% 里漏一个带 WAL 的目录。
    close: () => new Promise<void>((resolve) => {
      server.close(() => {
        try { db.close(); } catch { /* 已经关了就算了 */ }
        resolve();
      });
    })
  };
}
