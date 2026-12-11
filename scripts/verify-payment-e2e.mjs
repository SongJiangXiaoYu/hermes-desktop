/**
 * 支付渠道端到端实测 —— 真平台进程 + 真账本 + 真渠道回调,打印真实数字。
 *
 * 这个脚本存在的理由:「测试通过」不等于「用户真能收到钱」。
 * 验收要看的是**数字**:下单多少、回调验签过没过、入账多少、
 * 重复回调有没有重复入账、预扣多少、实扣多少、退差多少、
 * 对账差在哪里、清算收了多少。
 *
 * 脚本里的「渠道」是**独立实现**的:它只按契约里公布的验签口径算签名,
 * 不知道平台怎么实现 —— 平台必须能验一个「外行」算出来的签名。
 *
 * 用法:
 *   npm run build:server --workspace=@hermes/platform
 *   node scripts/verify-payment-e2e.mjs
 *
 * 退出码:0 = 全部断言通过;非 0 = 有断言没过。
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const PLATFORM_BIN = resolve(repoRoot, 'apps/platform/dist/platform.js');
const PLATFORM_TOKEN = 'yy_pay_e2e_platform_token';
const PAY_SECRET = 'e2e-pay-secret-not-a-real-key';

/**
 * 留档:设了 YUEYA_PAY_E2E_OUT 就把整份报告写成 UTF-8 文件。
 *
 * 为什么由脚本自己写而不是「重定向到文件」:控制台代码页会把中文转成
 * GBK,重定向出来的文件是乱码,拿给人看等于没留档。
 */
const REPORT_FILE = (process.env.YUEYA_PAY_E2E_OUT ?? '').trim();
const reportLines = [];
if (REPORT_FILE) {
  const originalLog = console.log;
  console.log = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    reportLines.push(line);
    originalLog(line);
  };
  process.on('exit', () => {
    try {
      writeFileSync(REPORT_FILE, reportLines.join('\n') + '\n', 'utf8');
    } catch {
      /* 留档失败不影响验收结论 */
    }
  });
}

let failures = 0;
let checks = 0;
function check(name, ok, detail) {
  checks++;
  if (ok) console.log('  ✓ ' + name + (detail ? ' —— ' + detail : ''));
  else {
    failures++;
    console.log('  ✗ ' + name + (detail ? ' —— ' + detail : ''));
  }
}

/* ── 渠道侧:只按契约公布的规则算签名 ───────────────────────────────── */

function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalize(value[k]))
      .join(',') + '}';
  }
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : text;
}

function canonicalPayload(body) {
  const rest = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    if (key === 'signature') continue;
    if (value === undefined) continue;
    rest[key] = value;
  }
  return canonicalize(rest);
}

function signPayload(body, secret = PAY_SECRET) {
  return crypto.createHmac('sha256', secret).update(canonicalPayload(body), 'utf8').digest('hex');
}

console.log('\n▶ 场景 0:验签口径自检(固定向量 —— 口径漂了这里先红)');
const VECTOR_BODY = {
  orderId: 'ord-20261125-001',
  amount: 990,
  channel: 'wechat',
  channelTradeNo: 'wx-20261125-0001',
  paidAt: 1764000000000
};
const VECTOR_PAYLOAD =
  '{"amount":990,"channel":"wechat","channelTradeNo":"wx-20261125-0001","orderId":"ord-20261125-001","paidAt":1764000000000}';
const VECTOR_SIG = '0c6341dcf4a184ab53d5140ec75c3e49b5ffe87e72d73ab3a6c388c7f60e5e52';
check('验签原文与规格一致', canonicalPayload(VECTOR_BODY) === VECTOR_PAYLOAD, canonicalPayload(VECTOR_BODY));
check('签名与规格一致', signPayload(VECTOR_BODY, 'demo-pay-secret') === VECTOR_SIG, signPayload(VECTOR_BODY, 'demo-pay-secret'));

if (!existsSync(PLATFORM_BIN)) {
  console.error('✗ 找不到平台产物:' + PLATFORM_BIN);
  console.error('  先执行: npm run build:server --workspace=@hermes/platform');
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), 'hermes-pay-e2e-'));
const dbFile = join(dir, 'pay.db');
const PORT = 8920 + (process.pid % 70);

const child = spawn(process.execPath, [PLATFORM_BIN, 'serve', '--db', dbFile, '--port', String(PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    YUEYA_PLATFORM_TOKEN: PLATFORM_TOKEN,
    YUEYA_PAY_SECRET: PAY_SECRET,
    YUEYA_PAY_FEE_BPS: '600'
  }
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += String(d); });
child.stdout.on('data', (d) => { process.stdout.write('[platform] ' + String(d)); });

let up = false;
for (let i = 0; i < 80; i++) {
  await sleep(200);
  try {
    const r = await fetch('http://127.0.0.1:' + PORT + '/api/v1/health');
    if (r.status > 0) { up = true; break; }
  } catch { /* 还没起来 */ }
}
if (!up) {
  console.error('✗ 平台没起来。stderr:\n' + stderr);
  child.kill();
  process.exit(1);
}
const base = 'http://127.0.0.1:' + PORT;

/** 直接读账本库:这些数字必须是**读出来的**,不是算出来的。 */
function readDb(accountId) {
  const db = new DatabaseSync(dbFile);
  const out = {
    account: db.prepare('SELECT id, quota_usd, used_usd, held_usd FROM accounts WHERE id = ?').get(accountId),
    credit: db.prepare('SELECT type, amount_usd, charged_usd, refunded_usd, balance_after, ref FROM credit_ledger WHERE account_id = ? ORDER BY id').all(accountId),
    holds: db.prepare('SELECT id, status, amount_usd, actual_usd FROM holds WHERE account_id = ? ORDER BY rowid').all(accountId),
    orders: db.prepare('SELECT id, status, amount_cents, credits, channel FROM payment_orders ORDER BY rowid').all(),
    events: db.prepare('SELECT order_id, signature_ok, result FROM payment_events ORDER BY id').all()
  };
  db.close();
  return out;
}

const admin = async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: 'Bearer ' + PLATFORM_TOKEN, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
};

const asUser = async (method, path, body, token, uid) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      'x-hermes-uid': uid,
      'content-type': 'application/json'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
};

function printWallet(title, snap) {
  console.log('  ── ' + title + ' ──');
  console.log('    account:', JSON.stringify(snap.account));
  console.log('    credit :', JSON.stringify(snap.credit.map((c) => ({
    type: c.type, amount: c.amount_usd, charged: c.charged_usd, refunded: c.refunded_usd,
    balance_after: c.balance_after, ref: c.ref
  }))));
  console.log('    holds  :', JSON.stringify(snap.holds));
  console.log('    orders :', JSON.stringify(snap.orders));
  console.log('    events :', JSON.stringify(snap.events));
}

try {
  console.log('\n▶ 场景 A:建账户 → 看套餐 → 下单');
  const created = await admin('POST', '/api/v1/accounts', { label: 'pay-e2e', quota_usd: 0 });
  check('运营建账户成功', created.status === 200, 'account=' + created.body?.data?.account?.id);
  const accountId = created.body.data.account.id;
  const token = created.body.data.token;
  const uid = 'u-pay-e2e';

  const plans = await asUser('GET', '/platform/v1/plans', undefined, token, uid);
  check('套餐表能读', plans.status === 200 && plans.body.data.plans.length > 0,
    JSON.stringify(plans.body?.data?.plans?.map((p) => p.id + '/' + p.price + '分/' + p.totalCredits + '积分')));

  const orderRes = await asUser('POST', '/platform/v1/orders', { planId: 'plan-100', payChannel: 'wechat' }, token, uid);
  check('下单成功(pending)', orderRes.status === 200 && orderRes.body.data.status === 'pending',
    'order=' + orderRes.body?.data?.orderId + ' 金额=' + orderRes.body?.data?.amount + '分 到账积分=' + orderRes.body?.data?.credits);
  const order = orderRes.body.data;
  check('收银台地址如实为空(还没接真实渠道)', order.payUrl === '' && order.payUrlReady === false, 'payUrl="' + order.payUrl + '"');

  const before = readDb(accountId);
  printWallet('A 回调前', before);
  check('回调前余额是 0', Number(before.account.quota_usd) === 0, 'quota=' + before.account.quota_usd);

  console.log('\n▶ 场景 B:渠道回调(验签通过)→ 到账');
  const unsigned = {
    orderId: order.orderId,
    amount: order.amount,
    channel: 'wechat',
    channelTradeNo: 'wx-e2e-0001',
    paidAt: Date.now()
  };
  const cb = await asUser('POST', '/platform/v1/pay/callback',
    { ...unsigned, signature: signPayload(unsigned) }, token, uid);
  check('回调 200', cb.status === 200, JSON.stringify(cb.body?.data));
  check('验签通过(verified=true)', cb.body?.data?.verified === true);
  check('入账积分 = 订单积分', cb.body?.data?.credited === order.credits,
    'credited=' + cb.body?.data?.credited + ' 订单积分=' + order.credits);
  const afterPay = readDb(accountId);
  printWallet('B 回调后', afterPay);
  check('余额真的加上去了', Number(afterPay.account.quota_usd) === order.credits,
    'quota=' + afterPay.account.quota_usd + ' 期望=' + order.credits);
  check('流水有一行 recharge', afterPay.credit.filter((c) => c.type === 'recharge').length === 1,
    JSON.stringify(afterPay.credit.map((c) => c.type)));
  check('订单状态变 paid', afterPay.orders.find((o) => o.id === order.orderId)?.status === 'paid');

  console.log('\n▶ 场景 C:签名错的回调 → 拒,一分钱不入账');
  const bad = await asUser('POST', '/platform/v1/pay/callback',
    { ...unsigned, signature: 'deadbeef' }, token, uid);
  check('验签失败 → 400', bad.status === 400, 'status=' + bad.status + ' code=' + bad.body?.error?.code);
  check('错误码是 BAD_SIGNATURE', bad.body?.error?.code === 'BAD_SIGNATURE');
  const afterBad = readDb(accountId);
  check('余额没动', Number(afterBad.account.quota_usd) === order.credits, 'quota=' + afterBad.account.quota_usd);

  console.log('\n▶ 场景 D:重复回调(幂等)→ 只入账一次');
  const again = await asUser('POST', '/platform/v1/pay/callback',
    { ...unsigned, signature: signPayload(unsigned) }, token, uid);
  check('重复回调仍然 200', again.status === 200, 'status=' + again.status);
  check('标记为重放(replayed=true)', again.body?.data?.replayed === true, JSON.stringify(again.body?.data));
  check('两次返回同一结果', again.body?.data?.credited === cb.body?.data?.credited &&
    again.body?.data?.balanceAfter === cb.body?.data?.balanceAfter,
    '第一次 credited=' + cb.body?.data?.credited + ' balanceAfter=' + cb.body?.data?.balanceAfter +
    ' / 第二次 credited=' + again.body?.data?.credited + ' balanceAfter=' + again.body?.data?.balanceAfter);
  const afterReplay = readDb(accountId);
  check('余额只加了一次', Number(afterReplay.account.quota_usd) === order.credits,
    'quota=' + afterReplay.account.quota_usd);
  check('流水仍然只有一行 recharge', afterReplay.credit.filter((c) => c.type === 'recharge').length === 1);
  check('回调事件留痕(credited + replayed)',
    afterReplay.events.some((e) => e.result === 'credited') && afterReplay.events.some((e) => e.result === 'replayed'),
    JSON.stringify(afterReplay.events));

  console.log('\n▶ 场景 E:预扣 → 结算 → 退差(真实数值)');
  const held = await asUser('POST', '/platform/v1/account/hold',
    { amount: 60, ref: 'task-e2e', requestId: 'rq-e2e-hold' }, token, uid);
  check('预扣成功', held.status === 200, 'holdId=' + held.body?.data?.holdId + ' 金额=' + held.body?.data?.amount);
  const holdId = held.body.data.holdId;
  const settled = await asUser('POST', '/platform/v1/hold/' + holdId + '/settle',
    { actualAmount: 17.25 }, token, uid);
  check('结算:实扣 17.25', settled.body?.data?.charged === 17.25, 'charged=' + settled.body?.data?.charged);
  check('退差 42.75(60 − 17.25)', settled.body?.data?.refunded === 42.75, 'refunded=' + settled.body?.data?.refunded);
  check('结算后可用余额 = 100 − 17.25 = 82.75', settled.body?.data?.balanceAfter === 82.75,
    'balanceAfter=' + settled.body?.data?.balanceAfter);

  console.log('\n▶ 场景 F:失败兜底 → 整笔解冻');
  const held2 = await asUser('POST', '/platform/v1/account/hold',
    { amount: 20, ref: 'task-e2e-fail', requestId: 'rq-e2e-hold2' }, token, uid);
  const released = await asUser('POST', '/platform/v1/hold/' + held2.body.data.holdId + '/release',
    { reason: '上游失败' }, token, uid);
  check('解冻 20', released.body?.data?.released === 20, 'released=' + released.body?.data?.released);
  check('解冻后余额回到 82.75', released.body?.data?.balanceAfter === 82.75,
    'balanceAfter=' + released.body?.data?.balanceAfter);

  const finalSnap = readDb(accountId);
  printWallet('F 全部操作后', finalSnap);
  const acc = finalSnap.account;
  check('账实一致:总额 = 100(充值的)', Number(acc.quota_usd) === 100, 'quota=' + acc.quota_usd);
  check('账实一致:已用 = 17.25(结算实扣)', Number(acc.used_usd) === 17.25, 'used=' + acc.used_usd);
  check('账实一致:冻结 = 0(两笔预扣都结清了)', Number(acc.held_usd) === 0, 'held=' + acc.held_usd);
  check('账实一致:可用 = 82.75', Number(acc.quota_usd) - Number(acc.used_usd) - Number(acc.held_usd) === 82.75);
  const types = finalSnap.credit.map((c) => c.type);
  check('流水五条齐全:recharge/hold/settle/release 都在',
    ['recharge', 'hold', 'settle', 'release'].every((t) => types.includes(t)), JSON.stringify(types));
  const lastRow = finalSnap.credit[finalSnap.credit.length - 1];
  check('流水最后一行的余额 = 账户可用余额',
    Number(lastRow.balance_after) === Number(acc.quota_usd) - Number(acc.used_usd) - Number(acc.held_usd),
    '流水=' + lastRow.balance_after + ' 账户=' + (Number(acc.quota_usd) - Number(acc.used_usd) - Number(acc.held_usd)));

  console.log('\n▶ 场景 G:对账 —— 平的时候是平的');
  const rec = await admin('GET', '/api/v1/pay/reconcile');
  check('对账通过', rec.status === 200 && rec.body.data.balanced === true, JSON.stringify(rec.body?.data?.diff));
  console.log('    订单:', JSON.stringify(rec.body?.data?.orders));
  console.log('    账本:', JSON.stringify(rec.body?.data?.ledger));

  console.log('\n▶ 场景 H:制造差异(订单标了已支付但没入账)→ 如实报出来 → 补入账后对上');
  const order2 = await asUser('POST', '/platform/v1/orders', { planId: 'plan-500', payChannel: 'alipay' }, token, uid);
  const db2 = new DatabaseSync(dbFile);
  db2.prepare("UPDATE payment_orders SET status = 'paid', paid_at = ? WHERE id = ?")
    .run(Date.now(), order2.body.data.orderId);
  db2.close();
  const recBad = await admin('GET', '/api/v1/pay/reconcile');
  check('差异被报出来(balanced=false)', recBad.body?.data?.balanced === false,
    JSON.stringify(recBad.body?.data?.diff?.paidNotCredited));
  check('差异里有那一单', (recBad.body?.data?.diff?.paidNotCredited ?? []).some((d) => d.orderId === order2.body.data.orderId));
  const repair = await admin('POST', '/api/v1/pay/reconcile/repair');
  check('补入账成功', (repair.body?.data?.repaired ?? []).length === 1,
    JSON.stringify(repair.body?.data?.repaired));
  const recAfter = await admin('GET', '/api/v1/pay/reconcile');
  check('补完再对账就平了', recAfter.body?.data?.balanced === true, JSON.stringify(recAfter.body?.data?.diff));

  console.log('\n▶ 场景 I:清算汇总(费率 600 万分比)');
  const settle = await admin('GET', '/api/v1/pay/settlement');
  console.log('    费率说明:', settle.body?.data?.feeNote);
  console.log('    分渠道  :', JSON.stringify(settle.body?.data?.channels));
  console.log('    合计    :', JSON.stringify(settle.body?.data?.totals));
  const wx = (settle.body?.data?.channels ?? []).find((c) => c.channel === 'wechat');
  check('微信渠道收款 990 分', wx?.grossCents === 990, 'gross=' + wx?.grossCents);
  check('手续费 = 990 × 600/10000 = 59 分', wx?.feeCents === Math.round((990 * 600) / 10000), 'fee=' + wx?.feeCents);
  check('净额 = 990 − 59 = 931 分', wx?.netCents === 931, 'net=' + wx?.netCents);
  const ali = (settle.body?.data?.channels ?? []).find((c) => c.channel === 'alipay');
  check('支付宝渠道也结算出来了(4900 分)', ali?.grossCents === 4900, 'gross=' + ali?.grossCents);
} finally {
  child.kill();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

console.log('\n' + (failures === 0 ? '✅ 全部通过' : '❌ 有 ' + failures + ' 项没过') + '(共 ' + checks + ' 项检查)');
process.exit(failures === 0 ? 0 : 1);
