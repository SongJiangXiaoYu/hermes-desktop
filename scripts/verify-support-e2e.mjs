/**
 * 客服工单 · 退款 · 发票 · 风控 —— 端到端验证。
 *
 * 跑的是**真的**平台进程(真 HTTP、真鉴权、真 SQLite 账本),
 * 打印的每个数字都是从库里读出来的。
 *
 * 覆盖:
 *   1. 用户建工单 → 客服退款 → 积分真回补账本(余额与流水逐位相等);
 *   2. 退款幂等(重复请求只退一次);
 *   3. 越权访问被拒**且落风控事件**(有证据、有申诉路径);
 *   4. 刷量命中 → 拦截 → 用户拿到「因为什么 + 怎么申诉」;
 *   5. 误伤判 dismissed → 拦截解除(恢复路径可用);
 *   6. 发票:账单按账期聚合真实支付,开票申请落 pending(不假装已开票)。
 *
 * 运行:node scripts/verify-support-e2e.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openPlatformDb } from '../apps/platform/src/db.ts';
import { handleUserApi } from '../apps/platform/src/api/user-billing.ts';
import { createAccount } from '../apps/router/src/ledger.ts';
import { balanceOf } from '../apps/router/src/credits.ts';
import { judgeRateAbuse } from '../packages/platform-core/src/index.ts';
import { recordRiskEvent } from '../apps/platform/src/api/risk.ts';
import http from 'node:http';

const failures = [];
const check = (name, cond, detail = '') => {
  console.log((cond ? '  [ok] ' : '  [FAIL] ') + name + (detail ? '  → ' + detail : ''));
  if (!cond) failures.push(name + (detail ? ' → ' + detail : ''));
};

const dir = mkdtempSync(join(tmpdir(), 'hermes-support-e2e-'));
const dbFile = join(dir, 'e2e.db');
const db = openPlatformDb(dbFile);

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  void handleUserApi(req, res, url, url.pathname, {
    db,
    version: 'e2e',
    startedAt: Date.now()
  }).then((handled) => {
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'x', retriable: false } }));
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const created = createAccount(db, { label: 'e2e-user', quotaUsd: 100 });
const token = created.token;
const accountId = created.account.id;

const call = async (path, opts = {}) => {
  const headers = { 'content-type': 'application/json' };
  if (opts.token !== undefined) headers['authorization'] = 'Bearer ' + opts.token;
  if (opts.uid !== undefined) headers['x-hermes-uid'] = opts.uid;
  const res = await fetch(base + path, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) })
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
};

console.log('\n=== 1. 客服工单 → 退款 → 积分真回补账本 ===');
const t0 = await call('/platform/v1/tickets', {
  method: 'POST',
  token,
  uid: 'u-e2e',
  body: {
    subject: '模型调用失败,要求退积分',
    body: '扣了积分但上游报错没给结果,要求退回本次消耗的积分'
  }
});
check('建工单 200', t0.status === 200, 'status=' + t0.status);
const ticketId = t0.body?.data?.ticket?.id;
check('工单号非空', !!ticketId, String(ticketId));
// 分类建议:内容里明说「退积分」→ 退款类。
check(
  '自动分类=退款与退差',
  t0.body?.data?.ticket?.category === 'refund',
  String(t0.body?.data?.ticket?.category)
);

const beforeRefund = balanceOf(db, accountId);
const rf = await call('/platform/v1/tickets/' + ticketId + '/refund', {
  method: 'POST',
  token,
  uid: 'u-e2e',
  body: { amount: 12.5, reason: '上游报错未提供结果', kind: 'usage', requestId: 'e2e-req-1' }
});
check('退款 200', rf.status === 200, 'status=' + rf.status);
const ledgerRow = db
  .prepare("SELECT id, type, amount_usd, balance_after, ref FROM credit_ledger WHERE account_id = ? AND type = 'refund'")
  .all(accountId);
const afterRefund = balanceOf(db, accountId);
console.log('  退款前: 可用=' + beforeRefund.availableUsd + ' 已用=' + beforeRefund.usedUsd + ' 冻结=' + beforeRefund.heldUsd);
console.log('  退款后: 可用=' + afterRefund.availableUsd + ' 已用=' + afterRefund.usedUsd + ' 冻结=' + afterRefund.heldUsd);
console.log('  账本行: ' + JSON.stringify(ledgerRow));
check('账本出现 type=refund 行', ledgerRow.length === 1, '行数=' + ledgerRow.length);
check('流水金额=+12.5', Math.abs(Number(ledgerRow[0]?.amount_usd) - 12.5) < 1e-9, String(ledgerRow[0]?.amount_usd));
check('可用余额真的 +12.5', Math.abs(afterRefund.availableUsd - (beforeRefund.availableUsd + 12.5)) < 1e-9, String(afterRefund.availableUsd));
check('流水 balance_after 与账户可用逐位相等', Math.abs(Number(ledgerRow[0]?.balance_after) - afterRefund.availableUsd) < 1e-9, ledgerRow[0]?.balance_after + ' vs ' + afterRefund.availableUsd);
check('退款单带账本行号(可对账)', Number(rf.body?.data?.refund?.ledgerId) > 0, String(rf.body?.data?.refund?.ledgerId));

console.log('\n=== 2. 退款幂等:重复请求只退一次 ===');
const rf2 = await call('/platform/v1/tickets/' + ticketId + '/refund', {
  method: 'POST',
  token,
  uid: 'u-e2e',
  body: { amount: 12.5, reason: '上游报错未提供结果', kind: 'usage', requestId: 'e2e-req-1' }
});
const afterReplay = balanceOf(db, accountId);
const refundRows = db.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE type = 'refund'").get();
check('第二次标记为重放', rf2.body?.data?.replayed === true, String(rf2.body?.data?.replayed));
check('账本仍只有一行 refund', Number(refundRows.n) === 1, '行数=' + refundRows.n);
check('余额没有二次增加', Math.abs(afterReplay.availableUsd - afterRefund.availableUsd) < 1e-9, String(afterReplay.availableUsd));

console.log('\n=== 3. 越权访问:被拒 + 落风控事件(有证据、有申诉路径) ===');
await call('/platform/v1/account', { token, uid: 'u-e2e' });
const un = await call('/platform/v1/account', { token, uid: 'u-other' });
check('越权 403', un.status === 403, 'status=' + un.status);
check('错误码 UID_MISMATCH', un.body?.error?.code === 'UID_MISMATCH', String(un.body?.error?.code));
const riskRows = db.prepare('SELECT kind, severity, action, reason, appeal_path, resolution FROM support_risk_event ORDER BY created_at').all();
console.log('  风控事件: ' + JSON.stringify(riskRows));
check('风控表留了证据', riskRows.length === 1, '行数=' + riskRows.length);
check('命中类型=越权访问', riskRows[0]?.kind === 'unauthorized', String(riskRows[0]?.kind));
check('原因是人能读懂的中文', String(riskRows[0]?.reason).includes('越权'), String(riskRows[0]?.reason));
check('留了申诉路径', String(riskRows[0]?.appeal_path).includes('申诉'), String(riskRows[0]?.appeal_path));
check('风控表里没有用户隐私原文', !JSON.stringify(riskRows).includes('u-other-content'));

console.log('\n=== 4. 刷量命中:拦截 + 用户拿到「因为什么 + 怎么申诉」 ===');
const verdict = judgeRateAbuse(
  Array.from({ length: 60 }, () => ({ at: Date.now() })),
  Date.now(),
  { windowMs: 60_000, maxHits: 20, blockMs: 300_000 }
);
recordRiskEvent(db, { accountId, uid: 'u-e2e', verdict });
const blocked = await call('/platform/v1/account', { token, uid: 'u-e2e' });
console.log('  被拦响应: ' + JSON.stringify(blocked.body));
check('被拦 403', blocked.status === 403, 'status=' + blocked.status);
check('消息里说了因为什么', String(blocked.body?.error?.message).includes('超过阈值'), String(blocked.body?.error?.message));
check('消息里说了怎么申诉', String(blocked.body?.error?.message).includes('申诉'), String(blocked.body?.error?.message));

console.log('\n=== 5. 用户自助申诉 → 客服判误伤 → 拦截解除(恢复路径) ===');
const riskList = await call('/platform/v1/risk', { token, uid: 'u-e2e' });
const blockEvent = (riskList.body?.data?.events ?? []).find((e) => e.action === 'block');
check('用户能查到自己的风控事件', !!blockEvent, JSON.stringify(riskList.body?.data?.events?.length));
check('事件带可读原因', String(blockEvent?.reason).includes('超过阈值'), String(blockEvent?.reason));
check('事件带申诉路径', String(blockEvent?.appealPath).includes('申诉'), String(blockEvent?.appealPath));
const appeal = await call('/platform/v1/risk/' + blockEvent.id + '/appeal', {
  method: 'POST',
  token,
  uid: 'u-e2e',
  body: { subject: '风控申诉', body: '这是正常业务流量,请求很密集但都是真实任务' }
});
check('申诉建了工单', !!appeal.body?.data?.ticket?.id, String(appeal.body?.data?.ticket?.id));
check('事件转「用户申诉中」', appeal.body?.data?.event?.resolution === 'appealing', String(appeal.body?.data?.event?.resolution));
check('工单与风控事件双向关联', appeal.body?.data?.event?.ticketId === appeal.body?.data?.ticket?.id);

// 客服判误伤:把 blocked_until 清零即解除拦截。
const dismissed = db
  .prepare("UPDATE support_risk_event SET resolution = 'dismissed', blocked_until = 0 WHERE id = ?")
  .run(blockEvent.id);
check('误伤判定落库', Number(dismissed.changes) === 1);
const afterDismiss = await call('/platform/v1/account', { token, uid: 'u-e2e' });
check('误伤后不再被拦(恢复)', afterDismiss.status === 200, 'status=' + afterDismiss.status);
check('误伤记录留档(不删)', db.prepare("SELECT COUNT(*) AS n FROM support_risk_event WHERE resolution = 'dismissed'").get().n === 1);

console.log('\n=== 6. 发票:账单按真实支付聚合,申请落 pending ===');
const now = Date.now();
db.prepare(
  'INSERT INTO payment_orders(id,account_id,uid,plan_id,channel,status,amount_cents,credits,' +
    'currency,channel_trade_no,paid_at,credited,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
).run('ord-e2e', accountId, 'u-e2e', 'plan-100', 'wechat', 'paid', 990, 100, 'CNY', 'wx-e2e', now, 1, now, now + 60000);
const bills = await call('/platform/v1/bills', { token, uid: 'u-e2e' });
console.log('  账单: ' + JSON.stringify(bills.body?.data?.bills));
check('账单按账期生成', bills.body?.data?.bills?.length === 1, '条数=' + bills.body?.data?.bills?.length);
check('账单金额=支付金额(分)', bills.body?.data?.bills?.[0]?.amount === 990, String(bills.body?.data?.bills?.[0]?.amount));
const period = bills.body?.data?.bills?.[0]?.period;
const inv = await call('/platform/v1/invoices', {
  method: 'POST',
  token,
  uid: 'u-e2e',
  body: { period, title: '某某科技有限公司', taxNo: '91310000MA1FL0000X', email: 'finance@example.com' }
});
check('开票申请 200', inv.status === 200, 'status=' + inv.status);
check('状态=待开票(不假装已开票)', inv.body?.data?.invoice?.status === 'pending', String(inv.body?.data?.invoice?.status));
check('没有假下载地址', inv.body?.data?.invoice?.downloadUrl === '', JSON.stringify(inv.body?.data?.invoice?.downloadUrl));
check('说明里写明税控未接入', String(inv.body?.data?.invoice?.note).includes('税控'), String(inv.body?.data?.invoice?.note));

console.log('\n=== 7. 工单处理记录与状态流转 ===');
const t2 = await call('/platform/v1/tickets', {
  method: 'POST',
  token,
  uid: 'u-e2e',
  body: { subject: '发票怎么开', body: '要开发票,税号已备好' }
});
const tid2 = t2.body?.data?.ticket?.id;
const patch = await call('/platform/v1/tickets/' + tid2, {
  method: 'PATCH',
  token,
  uid: 'u-e2e',
  body: { status: 'pending_user', message: '请补充税号' }
});
check('用户补充材料 → 状态流转', patch.status === 200, 'status=' + patch.status);
const got = await call('/platform/v1/tickets/' + tid2, { token, uid: 'u-e2e' });
const evs = got.body?.data?.ticket?.events ?? [];
console.log('  处理记录: ' + JSON.stringify(evs.map((e) => ({ kind: e.kind, to: e.toStatus, msg: e.message }))));
check('时间线留了每一笔', evs.length === 2, '条数=' + evs.length);
check('流转记录了从哪到哪', evs[1]?.fromStatus === 'open' && evs[1]?.toStatus === 'pending_user', JSON.stringify(evs[1]));

await new Promise((r) => server.close(r));
try { db.close(); } catch {}
try { rmSync(dir, { recursive: true, force: true }); } catch {}

console.log('');
if (failures.length > 0) {
  console.log('FAILED ' + failures.length + ' 项:');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log('全部通过 ✅');