/**
 * 技能市场真机验收:驱动真实 Electron 窗口,走完
 * 「配市场 → 看索引 → 导入技能 → 启用」整条链路。
 *
 * 隔离:整个进程用临时 LOCALAPPDATA / APPDATA —— 前者隔离凭据与库,
 * 后者隔离 Electron 用户配置(localStorage 里存着主题选择)。
 *
 * 运行:node tests/e2e/skill-market-check.mjs
 */
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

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

const SKILL_BODY = [
  '---',
  'name: 验收技能',
  'description: 用来验证市场导入链路',
  '---',
  '',
  '1. 先做第一步',
  '2. 再做第二步'
].join('\n');

/* ① 假技能市场:索引用测试密钥对签名 */
const kp = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

let indexPayload = { version: '', publisher: '', skills: [], signature: '' };
const marketServer = http.createServer((req, res) => {
  if (req.url === '/skill.md') {
    res.writeHead(200, { 'content-type': 'text/markdown' });
    res.end(SKILL_BODY);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(indexPayload));
});
await new Promise((r) => marketServer.listen(0, '127.0.0.1', r));
const mAddr = marketServer.address();
const marketPort = typeof mAddr === 'object' && mAddr ? mAddr.port : 0;
const marketOrigin = 'http://127.0.0.1:' + marketPort;
const indexUrl = marketOrigin + '/skills-index.json';

/* ② 签名载荷:与 Core 的 canonicalSkillIndexPayload 逐字节一致 */
const strip = (s) => String(s ?? '').replace(/[\t\r\n]/g, '').trim();
const entry = {
  id: 'e2e-skill',
  name: '验收技能',
  description: '用来验证市场导入链路',
  version: '1.0.0',
  url: marketOrigin + '/skill.md',
  sha256: createHash('sha256').update(SKILL_BODY).digest('hex')
};
const indexNoSig = { version: '2026-11-18', publisher: '验收市场', skills: [entry] };
const payload = [
  'hermes-skill-index-v1',
  strip(indexNoSig.version),
  strip(entry.id) + '\t' + strip(entry.name) + '\t' + strip(entry.version) + '\t' + entry.sha256
].join('\n');
indexPayload = {
  ...indexNoSig,
  signature: sign(null, Buffer.from(payload, 'utf8'), kp.privateKey).toString('base64')
};

/* ③ 隔离目录 */
const sandbox = mkdtempSync(join(tmpdir(), 'hermes-e2e-mkt-'));

console.log('launching electron…');
const app = await electron.launch({
  executablePath: require('electron'),
  args: [appRoot, '--user-data-dir=' + join(sandbox, 'profile')],
  cwd: repoRoot,
  env: { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox }
});

const consoleErrors = [];
try {
  const win = await app.firstWindow();
  win.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  win.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(2500);

  /* ④ 设置页:填市场地址与受信公钥 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(900);
  const marketCard = win.locator('section.mcard').filter({ has: win.locator('h4:has-text("技能市场")') });
  check('设置页有技能市场卡片', await marketCard.count() > 0);

  await marketCard.locator('input.minput').first().fill(indexUrl);
  await marketCard.locator('textarea.mtextarea').first().fill(kp.publicKey);
  // 失焦才提交(设置页的文本框是草稿 + 失焦提交)
  await marketCard.locator('textarea.mtextarea').first().blur();
  await win.waitForTimeout(1200);

  /* ⑤ 技能面板:从市场导入 */
  await win.click('button[aria-label="技能"]');
  await win.waitForTimeout(900);
  await win.locator('button.mbtn').filter({ hasText: '从市场导入' }).click();
  try {
    await win.locator('.mkt-item').first().waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }

  const mktCount = await win.locator('.mkt-item').count();
  check('市场列出了技能', mktCount === 1, '实际 ' + mktCount);

  const badgeText = mktCount ? await win.locator('.mkt-item .skbadge').first().innerText() : '';
  check('信任徽章显示索引签名有效', badgeText.includes('索引签名有效'), '徽章=' + badgeText);
  await win.screenshot({ path: join(outDir, 'm9-skill-market.png') });

  /* ⑥ 导入 */
  await win.locator('.mkt-item button.skbtn').first().click();
  try {
    await win.locator('.mcard.skill').filter({ hasText: '验收技能' }).first()
      .waitFor({ timeout: 15000 });
  } catch { /* 下面统一报失败 */ }

  const skillCard = win.locator('.mcard.skill').filter({ hasText: '验收技能' }).first();
  check('导入后技能出现在列表里', await skillCard.count() > 0);
  const cardText = await skillCard.innerText().catch(() => '');
  check('技能带「来自市场」标记', cardText.includes('来自市场'), '实际=' + cardText.slice(0, 120));
  check('导入后默认是禁用的', cardText.includes('已禁用'), '实际=' + cardText.slice(0, 120));
  await win.screenshot({ path: join(outDir, 'm9-skill-imported.png') });

  /* ⑦ 启用它 */
  await skillCard.locator('button.skbtn').filter({ hasText: '启用' }).first().click();
  await win.waitForTimeout(1200);
  const after = await skillCard.innerText().catch(() => '');
  check('启用后「已禁用」标记消失', !after.includes('已禁用'), '实际=' + after.slice(0, 120));
  check('启用后仍保留「来自市场」标记', after.includes('来自市场'));

  /* ⑧ 控制台无报错 */
  check('控制台无 error', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
} catch (err) {
  check('验收流程跑完', false, err instanceof Error ? err.message : String(err));
} finally {
  await app.close().catch(() => {});
  marketServer.close();
}

console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
for (const f of failures) console.log('  - ' + f);
process.exit(failures.length === 0 ? 0 : 1);
