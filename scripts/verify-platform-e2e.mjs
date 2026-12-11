/**
 * 端到端闭环:平台改倍率 → 调度服务真的按新倍率计费。
 *
 * 这条链路跨两个进程(平台写库 / 调度服务读库记���),是整个平台最核心的一条。
 * 单元测试证的是「记账函数会乘倍率」;这条证的是「平台改了就真的生效」。
 *
 * 做法:
 *   1. 起一个**真实的调度服务**(apps/router/dist/router.js serve)
 *   2. 起一个**真实的平台**(apps/platform/dist/platform.js serve)
 *   3. 平台 API 改某个模型的售价倍率
 *   4. 用调度服务的账号令牌发一次真实 chat(打到本地假上游)
 *   5. 查账本:成本列没变,应收 = 成本 × 倍率
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('  ✓ ' + name);
  else { failures++; console.log('  ✗ ' + name + (detail ? ' —— ' + detail : '')); }
}

// ── 假上游(与 router 的测试同款思路)─────────────────────────────
function startFakeUpstream() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 没有就算 */ }
      if (parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            difficulty: 'easy', preferred_model: 'minimax-m31-flash', reason: '简单', confidence: 0.9
          }) } }],
          usage: { prompt_tokens: 8, completion_tokens: 4 }
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => {
    const a = server.address();
    r({ url: 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0) + '/v1', close: () => server.close() });
  }));
}

const TOKEN = 'e2e-token';
const PLATFORM_TOKEN = 'e2e-platform-token';
const dbFile = join(mkdtempSync(join(tmpdir(), 'yueya-e2e-')), 'router.db');
const upstream = await startFakeUpstream();

const children = [];
function spawnNode(args, env) {
  const c = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let err = '';
  c.stderr.on('data', (d) => { err += String(d); });
  c.stdout.on('data', () => { /* 交给调用方读 */ });
  children.push(c);
  return { c, err: () => err };
}

try {
  console.log('▶ 起假上游 ' + upstream.url);
  const routerBin = resolve(repoRoot, 'apps/router/dist/router.js');
  const platformBin = resolve(repoRoot, 'apps/platform/dist/platform.js');
  if (!existsSync(routerBin)) { console.error('缺 ' + routerBin + ' —— 先跑 npm run build --workspace=@hermes/router'); process.exit(1); }
  if (!existsSync(platformBin)) { console.error('缺 ' + platformBin + ' —— 先跑 node apps/platform/scripts/build.mjs'); process.exit(1); }

  // 调度服务:握手模式拿端口与令牌
  console.log('▶ 起调度服务');
  // 不要设 ELECTRON_RUN_AS_NODE:那是桌面端内嵌调度服务时用的,
  // 在这里会让 node 走岔路(握手行打不出来)。
  const router = spawnNode([routerBin, 'serve', '--handshake', '--port', '0', '--db', dbFile, '--billing-mode', 'hosted'],
    { YUEYA_UPSTREAM_BASE_URL: upstream.url, YUEYA_UPSTREAM_KEY_MINIMAX: 'test-key' });
  const hs = await new Promise((resolve2, reject2) => {
    let buf = '';
    // 读 router.c.stdout(可读流),不是 child 的 'stdout' 事件 ——
    // 后者在这个 spawn 形态下拿不到数据。
    router.c.stdout.on('data', (d) => {
      buf += String(d);
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try { resolve2(JSON.parse(buf.slice(0, nl))); } catch (e) { reject2(e); }
    });
    router.c.on('error', (e) => reject2(new Error('spawn 失败: ' + e.message)));
    router.c.on('exit', (code) => reject2(new Error('调度服务退出,码 ' + code + ': ' + router.err())));
    setTimeout(() => reject2(new Error('握手超时。stdout=[' + buf.slice(0, 300) + '] stderr=' + router.err())), 15000);
  });
  const routerBase = 'http://127.0.0.1:' + hs.port;
  console.log('  调度服务在 ' + routerBase + ',账本 ' + hs.db);

  console.log('▶ 起平台');
  const platform = spawnNode([platformBin, 'serve', '--db', dbFile, '--port', '8801'],
    { YUEYA_PLATFORM_TOKEN: PLATFORM_TOKEN, YUEYA_PLATFORM_SECRET: 'e2e-secret' });
  await sleep(2500);

  const ph = { 'content-type': 'application/json', authorization: 'Bearer ' + PLATFORM_TOKEN };
  const setMult = async (id, m) => {
    const r = await fetch('http://127.0.0.1:8801/api/v1/models/' + id, { method: 'PATCH', headers: ph, body: JSON.stringify({ saleMultiplier: m }) });
    return { status: r.status, body: await r.json() };
  };

  console.log('\n▶ 平台把 minimax-m31-flash 的倍率改成 2');
  const setRes = await setMult('minimax-m31-flash', 2);
  check('平台改倍率成功', setRes.status === 200, 'status=' + setRes.status);

  console.log('\n▶ 用调度服务发一次真实调用');
  const chatRes = await fetch(routerBase + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + hs.token },
    body: JSON.stringify({ model: 'yueya/model/minimax-m31-flash', messages: [{ role: 'user', content: '你好' }], stream: false })
  });
  check('调用返回 200', chatRes.status === 200, 'status=' + chatRes.status);
  await chatRes.text();

  await sleep(600);
  const db = new DatabaseSync(dbFile);
  const rows = db.prepare(
    "SELECT provider, model, cost_usd, sale_multiplier, input_tokens, output_tokens FROM requests WHERE account_id = ? AND kind = 'usage' ORDER BY created_at DESC"
  ).all(hs.accountId ?? '');
  const all = db.prepare("SELECT provider, model, cost_usd, sale_multiplier FROM requests WHERE kind = 'usage' ORDER BY created_at DESC").all();
  db.close();

  check('账本里有执行行', all.length > 0, 'rows=' + all.length);
  const r0 = all[0];
  if (r0) {
    console.log('  行: ' + JSON.stringify(r0));
    check('倍率快照记成 2', Number(r0.sale_multiplier) === 2, 'sale_multiplier=' + r0.sale_multiplier);
    check('成本列不为 0(成本是事实)', Number(r0.cost_usd) > 0, 'cost_usd=' + r0.cost_usd);
  }
  // 应收在 ledger 里
  const db2 = new DatabaseSync(dbFile);
  const led = db2.prepare("SELECT amount_usd, kind FROM ledger ORDER BY id DESC LIMIT 5").all();
  db2.close();
  const billed = led.find((l) => l.kind === 'usage');
  check('流水里有应收行', !!billed, JSON.stringify(led));
  if (billed && r0) {
    const expected = Number(r0.cost_usd) * 2;
    check('应收 = 成本 × 2', Math.abs(Number(billed.amount_usd) - expected) < 1e-9,
      'billed=' + billed.amount_usd + ' expected=' + expected);
  }
} catch (err) {
  failures++;
  console.error('  ✗ 抛错: ' + (err instanceof Error ? err.message : String(err)));
} finally {
  for (const c of children) { try { c.kill(); } catch { /* 已退出 */ } }
  upstream.close();
  try { rmSync(dbFile, { force: true }); } catch { /* 临时目录,无所谓 */ }
}

console.log('\n' + (failures === 0 ? '✅ 端到端闭环通过' : '❌ ' + failures + ' 项没过'));
process.exit(failures === 0 ? 0 : 1);
