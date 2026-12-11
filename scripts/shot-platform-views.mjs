/**
 * 带令牌的控制台截图:注入 localStorage 令牌 → 打开 → 切视图 → 截图。
 * 用法: node scripts/shot-platform.mjs <输出目录> [主题]
 */
import fs from 'node:fs';

const outDir = process.argv[2] || '<LOCAL_PATH>';
const theme = process.argv[3] || 'dark';
const port = 9333;
const url = 'http://127.0.0.1:8799/';
const TOKEN = process.env.YUEYA_PLATFORM_TOKEN || 'verify-token';

const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
const page = list.find((t) => t.type === 'page');
if (!page) { console.log('NO_PAGE_TARGET'); process.exit(2); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
let seq = 0;
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const send = (method, params = {}) => new Promise((res) => {
  const id = ++seq; pending.set(id, res);
  ws.send(JSON.stringify({ id, method, params }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

// 先在页面里塞好令牌与主题,再导航 —— 否则第一屏是门禁页。
//
// 注意顺序:**先在当前页注入,再导航**。如果先导航,React 首次加载时
// 读到的是注入前的空令牌,会走门禁分支,再把令牌清掉 ——
// 后面每一屏都停在「连接平台」页上。
await send('Page.navigate', { url });
await sleep(1000);
const inject = await send('Runtime.evaluate', {
  expression: "localStorage.setItem('yueya.platform.token', " + JSON.stringify(TOKEN) + "); localStorage.setItem('hermes.theme', " + JSON.stringify(theme) + "); localStorage.getItem('yueya.platform.token')",
  returnByValue: true
});
console.log('TOKEN_INJECTED=' + (inject.result?.result?.value ?? '?'));

const views = [
  { key: 'overview', label: '总览' },
  { key: 'models', label: '模型池' },
  { key: 'providers', label: 'Key 托管与熔断' },
  { key: 'accounts', label: '账户与计费' },
  { key: 'monitor', label: '监控看板' }
];

for (const v of views) {
  await send('Page.navigate', { url });
  await sleep(1500);
  // 点导航:按可见文字找
  const clicked = await send('Runtime.evaluate', {
    expression: `(() => {
      const want = ${JSON.stringify(v.label)};
      const btns = Array.from(document.querySelectorAll('button, a, [role=tab], nav *'));
      const hit = btns.find((b) => (b.innerText || '').trim() === want);
      if (hit) { hit.click(); return 'CLICKED ' + want; }
      return 'NOT_FOUND ' + want + ' | available=' + btns.map(b => (b.innerText||'').trim()).filter(Boolean).slice(0,20).join(',');
    })()`,
    returnByValue: true
  });
  console.log(v.key + ': ' + (clicked.result?.result?.value ?? JSON.stringify(clicked)));
  await sleep(1800);
  const probe = await send('Runtime.evaluate', {
    expression: "JSON.stringify({text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0,260)})",
    returnByValue: true
  });
  console.log('  ' + (probe.result?.result?.value ?? ''));
  const s = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  if (s.result?.data) {
    const p = outDir + '/platform-' + v.key + '-' + theme + '.png';
    fs.writeFileSync(p, Buffer.from(s.result.data, 'base64'));
    console.log('  SAVED ' + p);
  }
}
ws.close();
process.exit(0);
