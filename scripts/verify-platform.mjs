/**
 * 模型集成平台的验收脚本 —— 真的起服务、真的调端点、真的核对数字。
 *
 * 为什么要有这个脚本:平台的每一个数字都要能被核对。
 * 「看起来对」不是对 —— 端点返回了 200 不等于应收等于成本乘倍率。
 *
 * 用法:
 *   $env:YUEYA_PLATFORM_TOKEN = 'test-token'
 *   node scripts/verify-platform.mjs
 *
 * 退出码:0 = 全部通过;非 0 = 有检查没过(逐条打印,不说「大概没问题」)。
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

// 路径按**脚本自身位置**解析:验收脚本可能从任何目录跑
// (bash 工具的 CWD 不一定是仓库根),用相对路径会找不到文件。
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

// 平台进程用同一个值(见下面的 spawn):不设环境变量时也用默认值,
// 否则脚本给平台发的是空令牌,每个端点都会 401 —— 看起来像平台坏了,其实是脚本自己没带头。
const TOKEN = process.env.YUEYA_PLATFORM_TOKEN || 'verify-token';
const DB = process.env.YUEYA_PLATFORM_DB || resolve(repoRoot, 'apps/router/data/router.db');
const PORT = Number(process.env.YUEYA_PLATFORM_PORT || 8799);
const PLATFORM_BIN = resolve(repoRoot, 'apps/platform/dist/platform.js');

let failures = 0;
let checks = 0;

/** 记一条检查结果。 */
function check(name, ok, detail) {
  checks++;
  if (ok) {
    console.log('  ✓ ' + name);
  } else {
    failures++;
    console.log('  ✗ ' + name + (detail ? ' —— ' + detail : ''));
  }
}

async function api(path, init) {
  const res = await fetch('http://127.0.0.1:' + PORT + path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { authorization: 'Bearer ' + TOKEN } : {}),
      ...(init && init.headers ? init.headers : {})
    }
  });
  let body = null;
  try { body = await res.json(); } catch { /* 不是 JSON 就留 null */ }
  return { status: res.status, body };
}

console.log('▶ 启动平台服务(端口 ' + PORT + ',账本 ' + DB + ')');
if (!existsSync(PLATFORM_BIN)) {
  console.error('✗ 找不到平台产物: ' + PLATFORM_BIN);
  console.error('  先执行: node apps/platform/scripts/build.mjs --only=server');
  process.exit(1);
}
const child = spawn(process.execPath, [PLATFORM_BIN, 'serve', '--db', DB, '--port', String(PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, YUEYA_PLATFORM_TOKEN: TOKEN }
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += String(d); });
child.stdout.on('data', (d) => { process.stdout.write('[platform] ' + String(d)); });

// 等端口起来
let up = false;
for (let i = 0; i < 40; i++) {
  await sleep(250);
  try {
    const r = await fetch('http://127.0.0.1:' + PORT + '/api/v1/health');
    if (r.status > 0) { up = true; break; }
  } catch { /* 还没起来 */ }
}
if (!up) {
  console.error('✗ 平台服务没起来。stderr:\n' + stderr);
  child.kill();
  process.exit(1);
}

const auth = TOKEN || 'verify-token';
try {
  console.log('\n▶ 健康检查');
  const h = await api('/api/v1/health');
  check('health 返回 200', h.status === 200, 'status=' + h.status);
  check('health 带 ok 信封', h.body && h.body.ok === true);

  console.log('\n▶ 鉴权');
  const noAuth = await fetch('http://127.0.0.1:' + PORT + '/api/v1/models');
  check('无令牌访问模型池被拒(401)', noAuth.status === 401, 'status=' + noAuth.status);

  console.log('\n▶ 模型池');
  const models = await api('/api/v1/models');
  check('models 返回 200', models.status === 200, 'status=' + models.status);
  const mlist = models.body && models.body.data && models.body.data.models ? models.body.data.models : (models.body && models.body.data ? models.body.data : []);
  check('模型池有数据', Array.isArray(mlist) && mlist.length > 0, 'len=' + (mlist ? mlist.length : 'n/a'));
  if (mlist.length) {
    const m0 = mlist[0];
    check('模型条目带 policy', !!m0.policy, JSON.stringify(m0).slice(0, 120));
    check('模型条目带 sale 应收价', !!m0.sale, JSON.stringify(m0).slice(0, 120));
    check('模型条目带成本价', typeof m0.costIn === 'number');
    const priced = mlist.filter((m) => m.priced === true);
    check('存在已定价模型', priced.length > 0, 'priced=' + priced.length);
  }

  console.log('\n▶ 账户');
  const accts = await api('/api/v1/accounts');
  check('accounts 返回 200', accts.status === 200, 'status=' + accts.status);
  const alist = accts.body && accts.body.data && accts.body.data.accounts ? accts.body.data.accounts : (accts.body && accts.body.data ? accts.body.data : []);
  check('账户列表有数据', Array.isArray(alist) && alist.length > 0, 'len=' + (alist ? alist.length : 'n/a'));
  if (alist.length) {
    const a0 = alist[0];
    check('账户带额度与已用', typeof a0.quotaUsd === 'number' && typeof a0.usedUsd === 'number');
    check('账户带剩余', typeof a0.remainingUsd === 'number');
  }

  console.log('\n▶ 流水');
  const led = await api('/api/v1/ledger?limit=20');
  check('ledger 返回 200', led.status === 200, 'status=' + led.status);
  const lrows = led.body && led.body.data && led.body.data.rows ? led.body.data.rows : (led.body && Array.isArray(led.body.data) ? led.body.data : []);
  check('流水有数据', Array.isArray(lrows) && lrows.length > 0, 'len=' + (lrows ? lrows.length : 'n/a'));
  if (lrows.length) {
    const l0 = lrows[0];
    check('流水行带 kind 与金额', !!l0.kind && typeof l0.amountUsd === 'number', JSON.stringify(l0).slice(0, 140));
  }

  console.log('\n▶ 监控看板');
  const met = await api('/api/v1/metrics?hours=336');
  check('metrics 返回 200', met.status === 200, 'status=' + met.status);
  const mv = met.body && met.body.data ? met.body.data : {};
  check('看板带 totals', !!mv.totals);
  check('看板带成本/应收两套口径', !!(mv.cost && typeof mv.cost.realUsdTotal === 'number' && typeof mv.cost.billedUsdTotal === 'number'),
    JSON.stringify(mv.cost || {}).slice(0, 140));
  check('看板带毛利', typeof mv.totals?.marginUsd === 'number', 'marginUsd=' + mv.totals?.marginUsd);
  check('毛利 = 应收 − 成本', Math.abs(mv.totals.marginUsd - (mv.cost.billedUsdTotal - mv.cost.realUsdTotal)) < 1e-6,
    'margin=' + mv.totals.marginUsd + ' diff=' + (mv.totals.marginUsd - (mv.cost.billedUsdTotal - mv.cost.realUsdTotal)));

  console.log('\n▶ 总览');
  const ov = await api('/api/v1/overview');
  check('overview 返回 200', ov.status === 200, 'status=' + ov.status);
  const o = ov.body && ov.body.data ? ov.body.data : {};
  check('总览带账户数', !!o.accounts && typeof o.accounts.total === 'number');
  check('总览带金额三件套', !!o.money && typeof o.money.billedUsd === 'number' && typeof o.money.costUsd === 'number' && typeof o.money.marginUsd === 'number');

  console.log('\n▶ 策略写入的校验(漏钱口子)');
  const badBodies = [
    { body: { saleMultiplier: 0 }, why: '倍率 0 = 白送' },
    { body: { saleMultiplier: -1 }, why: '负倍率 = 倒贴' },
    { body: { saleMultiplier: 999 }, why: '倍率 999 倍 = 手滑' },
    { body: { saleMultiplier: 0.005 }, why: '倍率低于下限 0.01 = 白送' },
    { body: { saleMultiplier: 100.01 }, why: '倍率高于上限 100 = 手滑' },
    { body: { grayPercent: 150 }, why: '灰度 150% 不存在' },
    { body: { grayPercent: -5 }, why: '负灰度' }
  ];
  for (const c of badBodies) {
    const res = await api('/api/v1/models/minimax-m31-flash', {
      method: 'PATCH',
      body: JSON.stringify(c.body)
    });
    check('拒绝非法策略(' + c.why + ')', res.status === 400, 'status=' + res.status + ' body=' + JSON.stringify(c.body));
    check('拒绝时说明了原因', !!(res.body && res.body.error && res.body.error.length > 4), 'error=' + (res.body && res.body.error));
  }
  // 边界值本身必须合法:下限 0.01 与上限 100 是**允许**的,
  // 越界一个数才拒 —— 把边界也拒掉就是「校验过头」,同样是错。
  for (const edge of [0.01, 100]) {
    const res = await api('/api/v1/models/minimax-m31-flash', {
      method: 'PATCH',
      body: JSON.stringify({ saleMultiplier: edge })
    });
    check('边界倍率 ' + edge + ' 可以写入', res.status === 200, 'status=' + res.status);
  }
  for (const edge of [0, 100]) {
    const res = await api('/api/v1/models/minimax-m31-flash', {
      method: 'PATCH',
      body: JSON.stringify({ grayPercent: edge })
    });
    check('边界灰度 ' + edge + ' 可以写入', res.status === 200, 'status=' + res.status);
  }
  const good = await api('/api/v1/models/minimax-m31-flash', {
    method: 'PATCH',
    body: JSON.stringify({ saleMultiplier: 1.25 })
  });
  check('合法倍率写入成功', good.status === 200, 'status=' + good.status);
  const applied = await api('/api/v1/models');
  const appliedList = applied.body && applied.body.data && applied.body.data.models ? applied.body.data.models : (applied.body && Array.isArray(applied.body.data) ? applied.body.data : []);
  const hit = appliedList.find((m) => m.id === 'minimax-m31-flash');
  check('写完立刻读得到新倍率(平台侧不缓存)', hit && hit.policy.saleMultiplier === 1.25, 'multiplier=' + (hit && hit.policy.saleMultiplier));
  // 还原:别把验收留在库里
  await api('/api/v1/models/minimax-m31-flash', { method: 'PATCH', body: JSON.stringify({ saleMultiplier: 1 }) });

  console.log('\n▶ 用户接口族(预扣 → 结算 → 退差 → 解冻)');
  // 造一个用户账号,拿它的令牌与额度。
  const created = await api('/api/v1/accounts', {
    method: 'POST',
    body: JSON.stringify({ label: 'verify-user', quota_usd: 10 })
  });
  const userToken = created.body && created.body.data ? created.body.data.token : '';
  check('账号创建返回令牌', !!userToken, JSON.stringify(created.body).slice(0, 120));
  const uid = 'verify-uid-1';
  const userApi = async (path, init) => {
    const res = await fetch('http://127.0.0.1:' + PORT + path, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + userToken,
        'x-hermes-uid': uid,
        ...(init && init.headers ? init.headers : {})
      }
    });
    let body = null;
    try { body = await res.json(); } catch { /* 不是 JSON 就留 null */ }
    return { status: res.status, body };
  };
  const acct = await userApi('/platform/v1/account');
  check('用户账户返回 200', acct.status === 200, 'status=' + acct.status);
  check('用户账户带余额与冻结', !!acct.body?.data && typeof acct.body.data.balance === 'number' && typeof acct.body.data.frozen === 'number',
    JSON.stringify(acct.body?.data || {}).slice(0, 140));
  const bal0 = acct.body?.data?.balance ?? 0;
  const held = await userApi('/platform/v1/account/hold', {
    method: 'POST',
    body: JSON.stringify({ amount: 3, ref: 'verify-task', requestId: 'verify-rq-1' })
  });
  check('预扣返回 200', held.status === 200, 'status=' + held.status + ' body=' + JSON.stringify(held.body).slice(0, 140));
  const holdId = held.body?.data?.holdId ?? '';
  check('预扣后冻结 = 3', Math.abs((held.body?.data?.balanceAfter ?? 0) - (bal0 - 3)) < 1e-9,
    'balanceAfter=' + held.body?.data?.balanceAfter + ' bal0=' + bal0);
  const settled = await userApi('/platform/v1/hold/' + holdId + '/settle', {
    method: 'POST',
    body: JSON.stringify({ actualAmount: 1.2 })
  });
  check('结算返回 200', settled.status === 200, 'status=' + settled.status);
  check('实扣 = 1.2', Math.abs((settled.body?.data?.charged ?? 0) - 1.2) < 1e-9, 'charged=' + settled.body?.data?.charged);
  check('退差 = 1.8', Math.abs((settled.body?.data?.refunded ?? 0) - 1.8) < 1e-9, 'refunded=' + settled.body?.data?.refunded);
  const twice = await userApi('/platform/v1/hold/' + holdId + '/settle', {
    method: 'POST',
    body: JSON.stringify({ actualAmount: 1.2 })
  });
  check('同一个预扣单不能结算两次(409)', twice.status === 409, 'status=' + twice.status);
  const held2 = await userApi('/platform/v1/account/hold', {
    method: 'POST',
    body: JSON.stringify({ amount: 2, ref: 'verify-task-2', requestId: 'verify-rq-2' })
  });
  const released = await userApi('/platform/v1/hold/' + (held2.body?.data?.holdId ?? '') + '/release', {
    method: 'POST',
    body: JSON.stringify({ reason: '验收:模拟上游失败' })
  });
  check('解冻返回 200', released.status === 200, 'status=' + released.status);
  check('解冻额 = 2', Math.abs((released.body?.data?.released ?? 0) - 2) < 1e-9, 'released=' + released.body?.data?.released);
  const poor = await userApi('/platform/v1/account/hold', {
    method: 'POST',
    body: JSON.stringify({ amount: 999999, ref: 'verify-task-3', requestId: 'verify-rq-3' })
  });
  check('余额不足返回 402', poor.status === 402, 'status=' + poor.status);
  check('余额不足的码是 INSUFFICIENT_BALANCE', poor.body?.error?.code === 'INSUFFICIENT_BALANCE',
    'code=' + poor.body?.error?.code);
  const led2 = await userApi('/platform/v1/ledger');
  check('用户流水返回 200', led2.status === 200, 'status=' + led2.status);
  const types = (led2.body?.data?.items ?? []).map((i) => i.type);
  check('流水里有预扣/结算/解冻', types.includes('hold') && types.includes('settle') && types.includes('release'),
    'types=' + JSON.stringify(types));
  console.log('\n▶ 充值入账(支付对账验签之后调它,幂等)');
  const acctId = created.body?.data?.account?.id ?? '';
  const beforeCredit = await userApi('/platform/v1/account');
  const totalBefore = beforeCredit.body?.data?.total ?? 0;
  const creditBody = { amount_usd: 5, ref: 'ORDER-VERIFY-1', request_id: 'cb-verify-1' };
  const credited = await api('/api/v1/accounts/' + acctId + '/credit', {
    method: 'POST',
    body: JSON.stringify(creditBody)
  });
  check('充值入账返回 200', credited.status === 200, 'status=' + credited.status + ' body=' + JSON.stringify(credited.body).slice(0, 140));
  const afterCredit = await userApi('/platform/v1/account');
  check('余额只加了一次(5)',
    Math.abs((afterCredit.body?.data?.total ?? 0) - (totalBefore + 5)) < 1e-9,
    'before=' + totalBefore + ' after=' + afterCredit.body?.data?.total);
  const creditedAgain = await api('/api/v1/accounts/' + acctId + '/credit', {
    method: 'POST',
    body: JSON.stringify(creditBody)
  });
  check('重复回调被认成重放(replayed)', creditedAgain.body?.data?.replayed === true,
    JSON.stringify(creditedAgain.body?.data || {}).slice(0, 140));
  const afterReplay = await userApi('/platform/v1/account');
  check('重复回调之后余额没变(没重复入账)',
    Math.abs((afterReplay.body?.data?.total ?? 0) - (afterCredit.body?.data?.total ?? 0)) < 1e-9,
    'after=' + afterCredit.body?.data?.total + ' replay=' + afterReplay.body?.data?.total);

  const noUid = await fetch('http://127.0.0.1:' + PORT + '/platform/v1/account', {
    headers: { authorization: 'Bearer ' + userToken }
  });
  check('缺 UID 被拒(400)', noUid.status === 400, 'status=' + noUid.status);
  const badToken = await fetch('http://127.0.0.1:' + PORT + '/platform/v1/account', {
    headers: { authorization: 'Bearer yy_bogus', 'x-hermes-uid': uid }
  });
  check('令牌无效被拒(401)', badToken.status === 401, 'status=' + badToken.status);

  console.log('\n▶ 供应商');
  const provs = await api('/api/v1/providers');
  check('providers 返回 200', provs.status === 200, 'status=' + provs.status);
  const plist = provs.body && provs.body.data && provs.body.data.providers ? provs.body.data.providers : (provs.body && Array.isArray(provs.body.data) ? provs.body.data : []);
  check('供应商列表有数据', Array.isArray(plist) && plist.length > 0, 'len=' + (plist ? plist.length : 'n/a'));
  if (plist.length) {
    const p0 = plist[0];
    check('供应商带密钥状态', !!p0.keyStatus, JSON.stringify(p0).slice(0, 140));
    check('供应商掩码不含明文', !('key' in p0), '出现了明文 key 字段');
  }
} finally {
  child.kill();
}

console.log('\n' + (failures === 0 ? '✅ 全部通过' : '❌ 有 ' + failures + ' 项没过') + '（共 ' + checks + ' 项检查）');
process.exit(failures === 0 ? 0 : 1);
