import fs from 'node:fs';

const outDir = process.argv[2] || '<LOCAL_PATH>';
const base = (process.argv[3] || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const theme = process.argv[4] || 'dark';
const port = 9333;
const TOKEN = process.env.YUEYA_PLATFORM_TOKEN || 'local-admin-token';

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

await send('Page.navigate', { url: base + '/' });
await sleep(1200);
await send('Runtime.evaluate', {
  expression: "localStorage.setItem('yueya.platform.token', " + JSON.stringify(TOKEN) + "); localStorage.setItem('hermes.theme', " + JSON.stringify(theme) + "); 'OK'",
  returnByValue: true
});

const views = [
  { key: 'overview', label: '总览' },
  { key: 'models', label: '模型池' },
  { key: 'providers', label: 'Key 托管与熔断' },
  { key: 'accounts', label: '账户与计费' },
  { key: 'monitor', label: '监控看板' }
];

for (const v of views) {
  await send('Page.navigate', { url: base + '/' });
  await sleep(1700);
  const clicked = await send('Runtime.evaluate', {
    expression: '(() => { const want = ' + JSON.stringify(v.label) + '; const btns = Array.from(document.querySelectorAll("button, a, [role=tab], nav *")); const hit = btns.find((b) => (b.innerText || "").trim() === want); if (hit) { hit.click(); return "CLICKED"; } return "NOT_FOUND"; })()',
    returnByValue: true
  });
  await sleep(1900);
  const s = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  if (s.result?.data) {
    const p = outDir + '/local-' + v.key + '-' + theme + '.png';
    fs.writeFileSync(p, Buffer.from(s.result.data, 'base64'));
    console.log(v.key + ': ' + (clicked.result?.result?.value ?? '?') + ' -> ' + p);
  }
}
ws.close();
process.exit(0);
