/**
 * 对话背景图真机验收:选图 → Core 落盘 → 对话区渲染(带模糊与遮罩) → 手动调 → 恢复默认。
 *
 * 图是用页面里的 canvas 现画的一张渐变图,再塞进文件输入框 ——
 * 走的是和用户手选文件完全一样的那条路。
 *
 * 运行:node tests/e2e/background-check.mjs
 */
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const appRoot = join(repoRoot, 'apps', 'desktop');
const outDir = join(repoRoot, 'docs', 'mockups');
mkdirSync(outDir, { recursive: true });

const failures = [];
const check = (name, cond, detail = '') => {
  if (cond) {
    console.log('  [ok] ' + name);
  } else {
    console.log('  [FAIL] ' + name + (detail ? ' — ' + detail : ''));
    failures.push(name + (detail ? ' — ' + detail : ''));
  }
};

/* 隔离目录:免得读到用户真实的主题偏好与数据 */
const sandbox = mkdtempSync(join(tmpdir(), 'hermes-e2e-bg-'));

console.log('launching electron…');
let app = await electron.launch({
  executablePath: require('electron'),
  args: [appRoot, '--user-data-dir=' + join(sandbox, 'profile')],
  cwd: repoRoot,
  env: { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox }
});

try {
  let win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(2500);

  /* ① 设置页有「对话背景图」这一块 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(900);
  let card = win.locator('section.mcard').filter({ has: win.locator('h4:has-text("外观")') }).first();
  check('设置页有「对话背景图」', (await card.innerText()).includes('对话背景图'));

  /* ② 未选图时:自动/手动是禁用的 */
  const segButtons = card.locator('.bgseg');
  check('自动/手动两个按钮都在', (await segButtons.count()) === 2);
  check('没图时按钮不可点', await segButtons.first().isDisabled());

  /* ③ 现画一张渐变图,塞进文件输入框 */
  const dataUrl = await win.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 160; c.height = 100;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 160, 100);
    g.addColorStop(0, '#ff4d4f');
    g.addColorStop(0.5, '#ffd166');
    g.addColorStop(1, '#4C86FF');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 160, 100);
    return c.toDataURL('image/png');
  });
  const buffer = Buffer.from(dataUrl.split(',')[1], 'base64');
  await card.locator('input.bgfile').setInputFiles({
    name: 'wallpaper.png',
    mimeType: 'image/png',
    buffer
  });
  try {
    await card.locator('.sigline.ok').first().waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }
  const msg = await card.locator('.sigline').first().innerText().catch(() => '');
  check('选图后如实回报成功', msg.includes('背景图已换上'), '提示=' + msg);

  /* ④ Core 那边真存下来了,而且量到了亮度与繁简度 */
  const probe = await win.evaluate(async () => {
    const conn = await window.hermes.getConnection();
    const h = { authorization: 'Bearer ' + conn.token };
    const s = await (await fetch('http://127.0.0.1:' + conn.port + '/api/settings', { headers: h })).json();
    const img = await fetch('http://127.0.0.1:' + conn.port + '/api/appearance/background', { headers: h });
    return {
      settings: s.data,
      imgStatus: img.status,
      imgType: img.headers.get('content-type'),
      imgBytes: (await img.arrayBuffer()).byteLength
    };
  });
  check('设置里记下了背景图文件名', !!probe.settings.backgroundImage, 'file=' + probe.settings.backgroundImage);
  check('量到了平均亮度', probe.settings.backgroundLuma > 0, 'luma=' + probe.settings.backgroundLuma);
  check('量到了繁简度', probe.settings.backgroundContrast > 0, 'contrast=' + probe.settings.backgroundContrast);
  check('背景图本体能从 Core 取到', probe.imgStatus === 200, 'status=' + probe.imgStatus);
  check('取到的是图片', String(probe.imgType).startsWith('image/'), 'type=' + probe.imgType);
  check('图片不是空的', probe.imgBytes > 0, 'bytes=' + probe.imgBytes);

  /* ⑤ 自动模式:界面如实显示算出来的值 */
  const autoText = await card.innerText();
  const autoBlur = Number(/模糊\s*(\d+)px/.exec(autoText)?.[1] ?? 0);
  const autoScrim = Number(/遮罩\s*(\d+)%/.exec(autoText)?.[1] ?? 0);
  check('自动模式显示了算出来的模糊度', autoBlur > 0, 'blur=' + autoBlur);
  check('自动模式显示了算出来的遮罩', autoScrim > 0, 'scrim=' + autoScrim);
  await card.scrollIntoViewIfNeeded();
  await win.waitForTimeout(500);
  await win.screenshot({ path: join(outDir, 'm12-background-settings.png') });
  await card.screenshot({ path: join(outDir, 'm12-background-card.png') });

  /* ⑥ 对话区真把图铺上去了,而且带着模糊 */
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(1200);
  const wall = win.locator('.bgwall');
  check('对话区有背景图层', (await wall.count()) === 1);
  const filter = await wall.locator('img').evaluate((el) => el.style.filter).catch(() => '');
  const usedBlur = Number(/blur\((\d+)px\)/.exec(filter)?.[1] ?? 0);
  check('背景图带着模糊', usedBlur > 0, 'filter=' + filter);
  check('模糊用的是自动算出来的值', usedBlur === autoBlur, usedBlur + ' vs ' + autoBlur);
  const scrimOpacity = await wall.locator('.bgscrim').evaluate((el) => Number(el.style.opacity)).catch(() => 0);
  check('背景上盖了遮罩', scrimOpacity > 0, 'opacity=' + scrimOpacity);
  const box = await wall.locator('img').boundingBox();
  check('背景图铺满了对话区', !!box && box.width > 300 && box.height > 200, JSON.stringify(box));
  await win.screenshot({ path: join(outDir, 'm12-background-chat.png') });

  /* ⑥' 浅色主题下也要看得清(遮罩方向正好反过来) */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(700);
  await card.locator('select.msel').first().selectOption('light');
  await win.waitForTimeout(900);
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(1100);
  const lightTheme = await win.evaluate(() => document.documentElement.getAttribute('data-theme'));
  check('切到浅色主题', lightTheme === 'light', '实际=' + lightTheme);
  const lightScrim = await win.locator('.bgwall .bgscrim').evaluate((el) => Number(el.style.opacity)).catch(() => 0);
  check('浅色主题下遮罩也盖上了', lightScrim > 0, 'opacity=' + lightScrim);
  await win.screenshot({ path: join(outDir, 'm12-background-chat-light.png') });
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(700);
  await card.locator('select.msel').first().selectOption('dark');
  await win.waitForTimeout(800);

  /* ⑦ 手动模式:拖滑块,模糊度要跟着变 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(700);
  await card.locator('.bgseg').nth(1).click();
  await win.waitForTimeout(900);
  const slider = card.locator('input.range').nth(1);
  check('手动模式露出了模糊度滑块', (await slider.count()) === 1);
  await slider.evaluate((el) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, '20');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await win.waitForTimeout(1200);
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(1000);
  const manualFilter = await win.locator('.bgwall img').evaluate((el) => el.style.filter).catch(() => '');
  const manualBlur = Number(/blur\((\d+)px\)/.exec(manualFilter)?.[1] ?? 0);
  check('手动模糊度生效了', manualBlur === 20, 'filter=' + manualFilter);

  /* ⑧ 重启后背景还在(设置与文件都得持久) */
  await app.close();
  app = await electron.launch({
    executablePath: require('electron'),
    args: [appRoot, '--user-data-dir=' + join(sandbox, 'profile')],
    cwd: repoRoot,
    env: { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox }
  });
  win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(3000);
  // 换了一个窗口,定位器得重新绑一次
  card = win.locator('section.mcard').filter({ has: win.locator('h4:has-text("外观")') }).first();
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(1600);
  check('重启后背景图还在', (await win.locator('.bgwall').count()) === 1);
  const restartFilter = await win.locator('.bgwall img').evaluate((el) => el.style.filter).catch(() => '');
  check('重启后模糊度是记下来的那个', restartFilter.includes('blur(20px)'), 'filter=' + restartFilter);

  /* ⑨ 恢复默认:图和设置都得清干净 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(700);
  await card.locator('button.skbtn').filter({ hasText: '恢复默认' }).first().click();
  try {
    await card.locator('.sigline.ok').filter({ hasText: '已恢复默认背景' }).first()
      .waitFor({ timeout: 12000 });
  } catch { /* 下面统一报失败 */ }
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(1000);
  check('恢复默认后背景图层没了', (await win.locator('.bgwall').count()) === 0);
  const after = await win.evaluate(async () => {
    const conn = await window.hermes.getConnection();
    const h = { authorization: 'Bearer ' + conn.token };
    const s = await (await fetch('http://127.0.0.1:' + conn.port + '/api/settings', { headers: h })).json();
    const img = await fetch('http://127.0.0.1:' + conn.port + '/api/appearance/background', { headers: h });
    return { file: s.data.backgroundImage, imgStatus: img.status };
  });
  check('设置里的背景图被清空', after.file === '', 'file=' + after.file);
  check('文件也删了(取不到了)', after.imgStatus === 404, 'status=' + after.imgStatus);

  console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
  for (const f of failures) console.log('  - ' + f);
} finally {
  await app.close().catch(() => {});
  // 全部通过才清临时目录 —— 失败时留着,方便复现
  if (failures.length === 0) {
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}
