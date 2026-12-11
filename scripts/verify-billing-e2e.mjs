/**
 * 计费引擎端到端实测 —— 真调度服务 + 真上游 + 真账本,打印真实数字。
 *
 * 这个脚本存在的理由:「测试通过」不等于「账算对了」。
 * 验收要看的是**数字**:冻结了多少、实扣多少、退差多少、
 * 成本列有没有被倍率改写。
 *
 * 用法:
 *   npm run build --workspace=@hermes/router
 *   node scripts/verify-billing-e2e.mjs
 *
 * 退出码:0 = 全部断言通过;非 0 = 有断言没过。
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const ROUTER_BIN = resolve(repoRoot, 'apps/router/dist/router.js');
const TOKEN = 'yy_billing_e2e_token';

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

if (!existsSync(ROUTER_BIN)) {
  console.error('✗ 找不到调度服务产物:' + ROUTER_BIN);
  console.error('  先执行: npm run build --workspace=@hermes/router');
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), 'hermes-billing-e2e-'));
const dbFile = join(dir, 'router.db');

/** 假上游:决策跳(非流式)+ 执行跳(流式);可切成失败模式。 */
let upstreamMode = 'ok';
const upstream = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += String(c); });
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(raw); } catch { /* 当执行跳 */ }
    if (parsed.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          difficulty: 'easy',
          preferred_model: 'minimax-m31-flash',
          reason: '很简单',
          confidence: 0.9
        }) } }],
        usage: { prompt_tokens: 8, completion_tokens: 4 }
      }));
      return;
    }
    if (upstreamMode === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }]
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7 }
    }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r()));
const upstreamPort = upstream.address().port;

const PORT = 8900 + (process.pid % 90);
const child = spawn(process.execPath, [ROUTER_BIN, 'serve', '--db', dbFile, '--port', String(PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    YUEYA_UPSTREAM_BASE_URL: 'http://127.0.0.1:' + upstreamPort + '/v1',
    YUEYA_UPSTREAM_KEY: 'fake-key'
  }
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += String(d); });
child.stdout.on('data', (d) => { process.stdout.write('[router] ' + String(d)); });

let up = false;
for (let i = 0; i < 60; i++) {
  await sleep(200);
  try {
    const r = await fetch('http://127.0.0.1:' + PORT + '/v1/health');
    if (r.status > 0) { up = true; break; }
  } catch { /* 还没起来 */ }
}
if (!up) {
  console.error('✗ 调度服务没起来。stderr:\n' + stderr);
  child.kill();
  upstream.close();
  process.exit(1);
}

/** 直接读账本库:这些数字必须是**读出来的**,不是算出来的。 */
function readDb() {
  const db = new DatabaseSync(dbFile);
  const out = {
    requests: db.prepare('SELECT id, kind, provider, model, cost_usd, sale_multiplier FROM requests ORDER BY rowid').all(),
    ledger: db.prepare('SELECT kind, amount_usd FROM ledger ORDER BY id').all(),
    credit: db.prepare('SELECT type, amount_usd, charged_usd, refunded_usd, balance_after FROM credit_ledger ORDER BY id').all(),
    holds: db.prepare('SELECT status, amount_usd, actual_usd FROM holds ORDER BY rowid').all(),
    account: db.prepare('SELECT quota_usd, used_usd, held_usd FROM accounts WHERE token_hash = ?').get(
      createHash('sha256').update(TOKEN, 'utf8').digest('hex')
    )
  };
  db.close();
  return out;
}

/** 写一个账号(令牌已知),额度给定。 */
function createAccountWithToken(quotaUsd, token = TOKEN) {
  const db = new DatabaseSync(dbFile);
  const id = 'acct-e2e-' + Math.random().toString(36).slice(2, 10);
  const now = Date.now();
  db.prepare(
    'INSERT INTO accounts(id,label,token_hash,quota_usd,used_usd,held_usd,uid,status,created_at,updated_at)' +
      " VALUES(?,?,?,?,0,0,'','active',?,?)"
  ).run(
    id,
    'e2e-' + quotaUsd,
    createHash('sha256').update(token, 'utf8').digest('hex'),
    quotaUsd,
    now,
    now
  );
  db.close();
  return id;
}

/** 平台下发售价倍率(走调度侧那份 2 秒 TTL 缓存)。 */
function setMultiplier(modelId, multiplier) {
  const db = new DatabaseSync(dbFile);
  db.prepare(
    'INSERT INTO platform_policy(model_id,listed,sale_multiplier,gray_percent,note,updated_at)' +
      " VALUES(?,1,?,100,'',?) ON CONFLICT(model_id) DO UPDATE SET sale_multiplier = excluded.sale_multiplier"
  ).run(modelId, multiplier, Date.now());
  db.close();
}


const chat = async (token = TOKEN) => {
  const res = await fetch('http://127.0.0.1:' + PORT + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'yueya/auto',
      messages: [{ role: 'user', content: '你好' }],
      stream: true
    })
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

/** 把账本现状打出来:这些就是验收要看的数字。 */
function printLedger(title, snap) {
  console.log('  ── ' + title + ' ──');
  console.log('    requests:', JSON.stringify(snap.requests.map((r) => ({
    kind: r.kind, model: r.model, cost_usd: r.cost_usd, sale_multiplier: r.sale_multiplier
  }))));
  console.log('    ledger  :', JSON.stringify(snap.ledger.map((l) => ({
    kind: l.kind, amount_usd: l.amount_usd
  }))));
  console.log('    credit  :', JSON.stringify(snap.credit.map((c) => ({
    type: c.type, amount: c.amount_usd, charged: c.charged_usd, refunded: c.refunded_usd,
    balance_after: c.balance_after
  }))));
  console.log('    holds   :', JSON.stringify(snap.holds.map((h) => ({
    status: h.status, amount_usd: h.amount_usd, actual_usd: h.actual_usd
  }))));
  console.log('    account :', JSON.stringify(snap.account));
}

try {
  console.log('\n▶ 场景 A:倍率 1 的一次成功调用(预扣 → 结算 → 退差)');
  createAccountWithToken(1);
  const beforeA = readDb();
  console.log('  调用前:');
  printLedger('A 调用前', beforeA);
  const a = await chat();
  check('调用成功(200)', a.status === 200, 'status=' + a.status + ' body=' + String(a.body).slice(0, 160));
  const afterA = readDb();
  console.log('  调用后:');
  printLedger('A 调用后', afterA);
  check('冻结归零(钱没被占住)', afterA.account.held_usd === 0, 'held_usd=' + afterA.account.held_usd);
  const costA = afterA.requests.reduce((s, r) => s + Number(r.cost_usd), 0);
  check('已用 = 真实花费', Math.abs(afterA.account.used_usd - costA) < 1e-12,
    'used=' + afterA.account.used_usd + ' cost=' + costA);
  const holdRow = afterA.credit.find((c) => c.type === 'hold');
  const settleRow = afterA.credit.filter((c) => c.type === 'settle').pop();
  check('有一笔预扣', !!holdRow, JSON.stringify(afterA.credit));
  check('有一笔结算', !!settleRow, JSON.stringify(afterA.credit));
  check('退差为正(预扣多了退回来)', Number(settleRow.refunded_usd) > 0,
    'refunded=' + settleRow.refunded_usd);
  check('预扣额 > 实扣额', Math.abs(Number(holdRow.amount_usd)) > Number(settleRow.charged_usd),
    'hold=' + holdRow.amount_usd + ' charged=' + settleRow.charged_usd);
  check('倍率 1 时应收 = 成本', Math.abs(Number(settleRow.charged_usd) -
    afterA.requests.filter((r) => r.kind === 'usage').reduce((s, r) => s + Number(r.cost_usd), 0)) < 1e-12,
    'charged=' + settleRow.charged_usd);

  console.log('\n▶ 场景 B:平台把倍率改成 2 之后再调一次(成本不变,应收 ×2)');
  const beforeB = readDb();
  setMultiplier('minimax-m31-flash', 2);
  // 调度侧策略有 2 秒 TTL 缓存:等它过期,别用「立刻生效」糊弄。
  await sleep(2200);
  const b = await chat();
  check('调用成功(200)', b.status === 200, 'status=' + b.status);
  const afterB = readDb();
  console.log('  调用后:');
  printLedger('B 调用后', afterB);
  const usageCost = (snap) => snap.requests
    .filter((r) => r.kind === 'usage')
    .map((r) => Number(r.cost_usd))
    .pop();
  const costBefore = usageCost(beforeB);
  const costAfter = usageCost(afterB);
  check('成本列一个字节都没变', costBefore === costAfter,
    'before=' + costBefore + ' after=' + costAfter);
  const usageLedger = afterB.ledger.filter((l) => l.kind === 'usage');
  const lastBilled = Number(usageLedger[usageLedger.length - 1].amount_usd);
  check('应收 = 成本 × 倍率(2)', Math.abs(lastBilled - costAfter * 2) < 1e-12,
    'billed=' + lastBilled + ' cost=' + costAfter + ' expected=' + costAfter * 2);
  check('请求行里记下了当时的倍率 2',
    Number(afterB.requests.filter((r) => r.kind === 'usage').pop().sale_multiplier) === 2,
    'multiplier=' + afterB.requests.filter((r) => r.kind === 'usage').pop().sale_multiplier);

  console.log('\n▶ 场景 C:上游挂了 → 冻结的额度整笔退回');
  const beforeC = readDb();
  upstreamMode = 'fail';
  const c = await chat();
  check('上游失败返回 502', c.status === 502, 'status=' + c.status);
  upstreamMode = 'ok';
  const afterC = readDb();
  console.log('  调用后:');
  printLedger('C 调用后', afterC);
  const releases = afterC.credit.filter((x) => x.type === 'release');
  check('有一笔解冻', releases.length >= 1, 'release=' + releases.length);
  check('冻结归零', afterC.account.held_usd === 0, 'held_usd=' + afterC.account.held_usd);
  // 失败的执行那一跳一分钱没花 → 已用不变(决策跳这一轮命中了缓存,也没花钱)。
  check('失败的执行那一跳没花钱(已用不变)',
    Number(afterC.account.used_usd) === Number(beforeC.account.used_usd),
    'used ' + beforeC.account.used_usd + ' → ' + afterC.account.used_usd);

  console.log('\n▶ 场景 D:余额不够 → 402(而且一次上游调用都不发)');
  const TINY = 'yy_billing_e2e_tiny';
  createAccountWithToken(0.0000001, TINY);
  const d = await chat(TINY);
  check('返回 402', d.status === 402, 'status=' + d.status);
  check('错误码是 quota_exceeded(调度服务的码表)', d.body?.code === 'quota_exceeded', 'code=' + d.body?.code);
  check('正文带可用余额与本次需要多少',
    typeof d.body?.available_usd === 'number' && typeof d.body?.required_usd === 'number',
    JSON.stringify(d.body).slice(0, 200));
  check('正文带充值引导(下一步)', typeof d.body?.recharge_hint === 'string' && d.body.recharge_hint.length > 0,
    'hint=' + d.body?.recharge_hint);
} finally {
  child.kill();
  upstream.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

console.log('\n' + (failures === 0 ? '✅ 全部通过' : '❌ 有 ' + failures + ' 项没过') + '(共 ' + checks + ' 项检查)');
process.exit(failures === 0 ? 0 : 1);
