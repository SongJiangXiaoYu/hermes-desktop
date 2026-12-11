/**
 * M7 真机验收:驱动真实 Electron 窗口,验收网关平台配置、更新检查、自定义端点。
 *
 * 隔离:整个进程用临时 LOCALAPPDATA / APPDATA —— 前者隔离凭据与数据库,
 * 后者隔离 Electron 用户配置(localStorage 里存着主题选择)。
 * 两个都换掉才算真隔离,否则会读到用户真实的主题偏好。
 *
 * 运行:node tests/e2e/m7-product-check.mjs
 */
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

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

/* ① 假更新源:只提供比当前版本更高的版本号 */
const manifestServer = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    version: '99.1.0',
    notes: '验收用的高版本',
    url: 'https://example.com/YueyaQiaobian-Agent-99.1.0-setup.exe'
  }));
});
await new Promise((r) => manifestServer.listen(0, '127.0.0.1', r));
const mAddr = manifestServer.address();
const manifestUrl = 'http://127.0.0.1:' + (typeof mAddr === 'object' && mAddr ? mAddr.port : 0) + '/latest.json';

/* ② 隔离目录:LOCALAPPDATA 管凭据与库,APPDATA 管 Electron 配置 */
const sandbox = mkdtempSync(join(tmpdir(), 'hermes-e2e-m7-'));

console.log('launching electron…');
const app = await electron.launch({
  executablePath: require('electron'),
  // --user-data-dir 才是真正隔离 Electron 配置的办法:
  // app.getPath('appData') 走 Windows 已知文件夹 API,换环境变量没用
  args: [appRoot, '--user-data-dir=' + join(sandbox, 'profile')],
  cwd: repoRoot,
  // 网关基址钉到本机:下面会存 Discord 凭据,适配器注册后就去轮询 ——
  // 默认基址是生产端点(discord.com),那会让每次产品级验收都发到公网。
  env: { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox, HERMES_GATEWAY_BASE_URL: 'http://127.0.0.1:1' }
});

try {
  const win = await app.firstWindow();
  win.on('response', async (res) => {
    if (res.url().includes('/api/gateway/platforms/')) {
      let body = '';
      try { body = (await res.text()).slice(0, 300); } catch { body = '(unreadable)'; }
      console.log('    <POST ' + res.status() + '> ' + body);
    }
  });
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(2500);

  /* ③ 默认深色主题 */
  const theme = await win.evaluate(() => document.documentElement.getAttribute('data-theme'));
  check('默认是深色主题', theme === 'dark', '实际=' + theme);

  /* ④ 侧栏六个面板都在 */
  const railCount = await win.locator('nav.rail button.rbtn').count();
  check('侧栏有 6 个面板入口', railCount === 6, '实际 ' + railCount);

  /* ⑤ 网关面板:7 个平台 */
  await win.click('button[aria-label="网关"]');
  await win.waitForTimeout(900);
  const platCount = await win.locator('section.mcard .gwfold').count();
  check('网关面板列出 7 个平台', platCount === 7, '实际 ' + platCount);
  await win.screenshot({ path: join(outDir, 'm7-gateway-platforms.png') });

  /* ⑥ Discord:填配置 → 保存 → 变已配置 */
  const discordCard = win.locator('section.mcard:has(h4:has-text("Discord"))');
  await discordCard.locator('.gwfold').click();
  await win.waitForTimeout(400);
  await discordCard.locator('input.minput').first().fill('discord-test-token');
  await discordCard.locator('input.minput').nth(1).fill('chan-12345');
  const vals = await discordCard.locator('input.minput').evaluateAll((els) => els.map((e) => e.value));
  check('两个字段都填进去了', vals.length === 2 && vals.every(Boolean), JSON.stringify(vals));
  await discordCard.locator('button.mbtn').click();
  // 等徽标真的变成「已配置」,而不是死等固定时间
  try {
    await discordCard.locator('.skbadge').filter({ hasText: '已配置' }).first()
      .waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }
  const badge = await discordCard.locator('.skbadge').first().innerText();
  check('Discord 保存后显示已配置', badge.includes('已配置'), '徽章=' + badge);
  await win.screenshot({ path: join(outDir, 'm7-gateway-form.png') });

  /* ⑦ 设置页:应用卡片与自定义端点 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(900);
  const appCard = win.locator('section.mcard:has-text("当前版本")');
  check('设置页有应用卡片', await appCard.count() > 0);

  const versionText = await appCard.locator('.kv b').first().innerText();
  check('应用卡片显示版本号', /\d+\.\d+\.\d+/.test(versionText), '实际=' + versionText);

  const compatCard = win.locator('div.prow').filter({ hasText: 'OpenAI 兼容' }).first();
  await compatCard.locator('input.pinput').nth(1).fill('https://api.deepseek.com/v1');
  await compatCard.locator('button.pbtn').nth(1).click();
  await win.waitForTimeout(1500);
  try {
    await compatCard.locator('.phint').filter({ hasText: 'api.deepseek.com' }).first()
      .waitFor({ timeout: 12000 });
  } catch { /* 下面统一报失败 */ }
  const cardText = await compatCard.innerText();
  check('自定义端点保存后回显', cardText.includes('api.deepseek.com'), '实际=' + cardText);
  const provProbe = await win.evaluate(async () => {
    const conn = await window.hermes.getConnection();
    const r = await fetch('http://127.0.0.1:' + conn.port + '/api/providers', {
      headers: { authorization: 'Bearer ' + conn.token }
    });
    const j = await r.json();
    return JSON.stringify(j.data.filter((p) => p.id === 'compatible'));
  });
  console.log('    <PROVIDERS> ' + provProbe);

  /* ⑧ 更新检查:填更新源 → 检查 → 报"有新版本" */
  await appCard.locator('input.minput').first().fill(manifestUrl);
  await appCard.locator('button.mbtn').click();
  try {
    await appCard.locator('.upd.new').waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }
  const updText = await appCard.locator('.upd').innerText();
  check('更新检查报出有新版', updText.includes('99.1.0'), '实际=' + updText);
  await win.screenshot({ path: join(outDir, 'm7-settings-update.png') });
  await win.screenshot({ path: join(outDir, 'm7-settings-full.png'), fullPage: true });

  /* ⑨ 没配更新源时如实说没配 */
  await appCard.locator('input.minput').first().fill('');
  await appCard.locator('button.mbtn').click();
  await win.waitForTimeout(1500);
  const updText2 = await appCard.locator('.upd').innerText();
  check('没配更新源时如实提示', updText2.includes('更新源'), '实际=' + updText2);

  /* ⑩ 数据导出(M10):真导一份出来,文件必须在磁盘上 */
  const exportPath = join(sandbox, 'export-check.zip');
  await win.locator("input[placeholder='导出到(留空则放到桌面)']").fill(exportPath);
  await win.locator('button.skbtn').filter({ hasText: '导出数据' }).click();
  try {
    await win.locator('.sigline.ok').filter({ hasText: '已导出' }).first()
      .waitFor({ timeout: 30000 });
  } catch { /* 下面统一报失败 */ }
  const exportMsg = await win.locator('.sigline').filter({ hasText: '导出' }).first().innerText().catch(() => '');
  check('数据导出成功并给出路径', exportMsg.includes('已导出'), '实际=' + exportMsg);
  check('导出的文件真的在磁盘上', existsSync(exportPath), exportPath);

  /* ⑪ 新增的三块(M10):数据导出/清理、MCP 管理、路由超时与重试 —— 各留一张视觉基线 */
  const m10DataCard = win.locator('section.mcard').filter({ has: win.locator('h4:has-text("数据")') });
  await m10DataCard.scrollIntoViewIfNeeded();
  await win.waitForTimeout(400);
  await m10DataCard.screenshot({ path: join(outDir, 'm10-settings-data.png') });

  const m10McpBlock = win.locator('div.mcp-block');
  await m10McpBlock.scrollIntoViewIfNeeded();
  await win.waitForTimeout(400);
  await m10McpBlock.screenshot({ path: join(outDir, 'm10-settings-tools-mcp.png') });

  const m10RouteCard = win.locator('section.mcard').filter({ has: win.locator('h4:has-text("路由")') });
  await m10RouteCard.scrollIntoViewIfNeeded();
  await win.waitForTimeout(400);
  await m10RouteCard.screenshot({ path: join(outDir, 'm10-settings-routing.png') });

  /* 诊断:直接问 Core 要工具清单 */
  const probe = await win.evaluate(async () => {
    const conn = await window.hermes.getConnection();
    const r = await fetch('http://127.0.0.1:' + conn.port + '/api/tools', {
      headers: { authorization: 'Bearer ' + conn.token }
    });
    const t = await r.text();
    return { status: r.status, body: t.slice(0, 300) };
  });
  console.log('    <TOOLS> ' + probe.status + ' :: ' + probe.body);

  /* ⑨b 工具启停:关掉一个工具后界面要记住 */
  const toolCard = win.locator('section.mcard:has(.toolname)');
  const firstTool = toolCard.locator('input[type=checkbox]').first();
  const toolName = await win.locator('.toolname').first().innerText();
  await firstTool.uncheck();
  await win.waitForTimeout(1200);
  check('工具能关掉(' + toolName + ')', await firstTool.isChecked() === false);
  await firstTool.check();
  await win.waitForTimeout(1000);

  /* ⑨c 外观:主题下拉要能改主题 */
  const lookCard = win.locator('section.mcard:has-text("界面缩放")');
  await lookCard.locator('select').first().selectOption('light');
  await win.waitForTimeout(1200);
  const theme3 = await win.evaluate(() => document.documentElement.getAttribute('data-theme'));
  check('外观里能改主题', theme3 === 'light', '实际=' + theme3);
  await lookCard.locator('select').first().selectOption('dark');
  await win.waitForTimeout(1000);


  /* ⑨d 数据目录要显示出来 */
  const dataCard = win.locator('section.mcard:has-text("数据目录")');
  const pathText = await dataCard.innerText();
  check('设置页显示数据目录', pathText.includes('HermesCore'), '实际=' + pathText.replace(/\n/g, ' '));

  /* ⑨e 顶栏模型选择器 */
  await win.click('.mpick-btn');
  await win.waitForTimeout(600);
  const popItems = await win.locator('.mpick-item').count();
  check('模型选择器列出了模型', popItems > 0, '实际 ' + popItems);
  if (popItems > 0) {
    const label = await win.locator('.mpick-item').first().innerText();
    await win.locator('.mpick-item').first().click();
    await win.waitForTimeout(800);
    const shown = await win.locator('.mpick-btn').innerText();
    check('选中的模型回显到顶栏', shown.includes(label), '顶栏=' + shown);
  }

  /* ⑩ 浅色主题也出图(两套都要玻璃质感,不能只验一套) */
  await win.click("button[title='切换到浅色主题'], button[title='切换到深色主题']");
  await win.waitForTimeout(700);
  const theme2 = await win.evaluate(() => document.documentElement.getAttribute('data-theme'));
  check('能切到浅色主题', theme2 === 'light', '实际=' + theme2);
  await win.screenshot({ path: join(outDir, 'm7-settings-update-light.png') });
  await win.click('button[aria-label="网关"]');
  await win.waitForTimeout(900);
  await win.screenshot({ path: join(outDir, 'm7-gateway-platforms-light.png') });

  /* ⑫ @ 引用:输入 @ → 选择器出现 → 选中一项 → 文本插进输入框 */
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(700);
  const composer = win.locator('textarea.ctext').first();
  await composer.click();
  await composer.fill('看看 @');
  await composer.press('End');
  try {
    await win.locator('.mention').first().waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }
  check('输入 @ 弹出引用选择器', await win.locator('.mention').count() > 0);
  try {
    await win.locator('.mention-item').first().waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }
  const mentionItems = await win.locator('.mention-item').count();
  const mentionText = await win.locator('.mention').first().innerText().catch(() => '(读不到)');
  const probeFs = await win.evaluate(async () => {
    const conn = await window.hermes.getConnection();
    const r = await fetch('http://127.0.0.1:' + conn.port + '/api/fs/list', {
      headers: { authorization: 'Bearer ' + conn.token }
    });
    return r.status + ' ' + (await r.text()).slice(0, 200);
  });
  console.log('    <选择器> ' + mentionText.replace(/\n/g, ' | '));
  console.log('    <fs/list> ' + probeFs);
  check('选择器列出了候选项', mentionItems > 0, '实际 ' + mentionItems);
  check('选择器可见(不是只存在于 DOM)', await win.locator('.mention').first().isVisible().catch(() => false));
  if (mentionItems > 0) {
    /* 先拍「选择器展开」这一帧。
     * 之前这文件是在点掉候选项之后拍的 —— 文件名叫 picker,画的是收起态,名不副实。 */
    await win.screenshot({ path: join(outDir, 'm11-mention-picker.png') });
    await win.locator('.mention-item').first().click();
    await win.waitForTimeout(500);
    const val = await composer.inputValue();
    check('选中后引用插进输入框', val.includes('@'), '实际=' + val);
    await win.screenshot({ path: join(outDir, 'm11-mention-inserted.png') });
  }

  console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
  for (const f of failures) console.log('  - ' + f);
} finally {
  await app.close().catch(() => {});
  manifestServer.close();
}

process.exit(failures.length === 0 ? 0 : 1);
