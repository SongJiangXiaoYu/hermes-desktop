/**
 * 控制台截图:开页面 → 等渲染 → 截图。
 * 用法: node scripts/shot-platform.mjs <输出路径> [宽] [高]
 */
import fs from 'node:fs';

const out = process.argv[2] || '<LOCAL_PATH>';
const width = Number(process.argv[3] || 1600);
const height = Number(process.argv[4] || 1000);
const port = 9333;
const base = (process.argv[3] || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const url = base + '/';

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

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url });
await new Promise((r) => setTimeout(r, 3500));

const probe = await send('Runtime.evaluate', {
  expression: "JSON.stringify({title: document.title, text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0,600), w: innerWidth, h: innerHeight})",
  returnByValue: true
});
console.log('PROBE ' + (probe.result?.result?.value ?? JSON.stringify(probe)));

const shot2 = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
if (!shot2.result?.data) { console.log('SHOT_FAIL ' + JSON.stringify(shot2).slice(0, 300)); process.exit(3); }
fs.writeFileSync(out, Buffer.from(shot2.result.data, 'base64'));
console.log('SAVED ' + out + ' bytes=' + fs.statSync(out).size);
ws.close();
process.exit(0);
