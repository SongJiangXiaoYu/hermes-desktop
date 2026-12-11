/**
 * 控制台截图(平台自己的版本)。
 *
 * 与仓库根的 scripts/shot-platform-views.mjs 的区别:这里**自己开一个标签页**
 * (不去抢主 agent 正在用的那个),并且把 localStorage 的写入结果打出来 ——
 * 写失败时必须看得见,不能截出一堆「连上平台」的门禁页还以为是界面坏了。
 *
 * 用法:
 *   node apps/platform/scripts/shot-console.mjs <输出目录> [url] [主题] [令牌]
 */
import fs from 'node:fs';

const outDir = process.argv[2] || 'apps/platform/preview';
const url = process.argv[3] || 'http://127.0.0.1:8799/';
const theme = process.argv[4] || 'dark';
const token = process.argv[5] || process.env.YUEYA_PLATFORM_TOKEN || 'verify-token';
const cdpPort = Number(process.env.CDP_PORT || '9333');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(outDir, { recursive: true });

// ── 浏览器级连接:用来开一个新标签页 ───────────────────────────────
const version = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/version')).json();
const browser = await connect(version.webSocketDebuggerUrl);

const created = await browser.send('Target.createTarget', { url: 'about:blank' });
const targetId = created.result.targetId;
const list = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json();
const target = list.find((t) => t.id === targetId);
if (!target) {
  console.log('NO_TARGET');
  process.exit(2);
}
const page = await connect(target.webSocketDebuggerUrl);

await page.send('Page.enable');
await page.send('Runtime.enable');
await page.send('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false
});

// ── 先打开站点,再写令牌,再刷新 ──────────────────────────────────
await page.send('Page.navigate', { url });
await sleep(1500);
const set = await page.send('Runtime.evaluate', {
  expression:
    "localStorage.setItem('yueya.platform.token', " +
    JSON.stringify(token) +
    "); localStorage.setItem('hermes.theme', " +
    JSON.stringify(theme) +
    "); JSON.stringify({token: localStorage.getItem('yueya.platform.token'), theme: localStorage.getItem('hermes.theme'), href: location.href})",
  returnByValue: true
});
console.log('LOCALSTORAGE ' + (set.result?.result?.value ?? JSON.stringify(set).slice(0, 400)));

await page.send('Page.reload', { ignoreCache: true });
await sleep(2500);
const probe = await page.send('Runtime.evaluate', {
  expression: "JSON.stringify({title: document.title, text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0,300)})",
  returnByValue: true
});
console.log('PROBE ' + (probe.result?.result?.value ?? JSON.stringify(probe).slice(0, 400)));

const views = [
  { key: 'overview', label: '总览' },
  { key: 'models', label: '模型池' },
  { key: 'providers', label: 'Key 托管与熔断' },
  { key: 'accounts', label: '账户与计费' },
  { key: 'monitor', label: '监控看板' }
];

for (const v of views) {
  const clicked = await page.send('Runtime.evaluate', {
    expression: `(() => {
      const want = ${JSON.stringify(v.label)};
      const btns = Array.from(document.querySelectorAll('button, [role=tab]'));
      const hit = btns.find((b) => (b.innerText || '').trim() === want);
      if (hit) { hit.click(); return 'CLICKED ' + want; }
      return 'NOT_FOUND ' + want + ' | ' + btns.map((b) => (b.innerText||'').trim()).filter(Boolean).slice(0,12).join('/');
    })()`,
    returnByValue: true
  });
  console.log(v.key + ': ' + (clicked.result?.result?.value ?? ''));
  await sleep(1600);
  const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  if (shot.result?.data) {
    const p = outDir + '/platform-' + v.key + '-' + theme + '.png';
    fs.writeFileSync(p, Buffer.from(shot.result.data, 'base64'));
    console.log('  SAVED ' + p + ' (' + fs.statSync(p).size + ' bytes)');
  }
}

// 顺手把令牌门也截一张(证明门禁页存在且有提示)
await page.send('Runtime.evaluate', {
  expression: "localStorage.removeItem('yueya.platform.token'); 'cleared'",
  returnByValue: true
});
await page.send('Page.reload', { ignoreCache: true });
await sleep(2000);
const gateShot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
if (gateShot.result?.data) {
  const p = outDir + '/platform-gate-' + theme + '.png';
  fs.writeFileSync(p, Buffer.from(gateShot.result.data, 'base64'));
  console.log('  SAVED ' + p);
}

await browser.send('Target.closeTarget', { targetId });
process.exit(0);

/** 极简 CDP 客户端:能发命令、能等回复。 */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let seq = 0;
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  return {
    send(method, params = {}) {
      const id = ++seq;
      return new Promise((res) => {
        pending.set(id, res);
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
  };
}
