/**
 * 真实模型产品级验收:驱动真实 Electron 窗口,用**真模型**跑一轮对话。
 *
 * 与 Core 级(real-model.test.ts)互补:那个验协议链路,这个验用户看到的东西 ——
 * 配置 Key → 界面发问 → 真模型回话 → 文字落到界面上。
 *
 * 凭据来源(按顺序):
 *   1. 环境变量 HERMES_REAL_MODEL_TOKEN
 *   2. MiniMax Code 自己的登录态(.minimax/auth/prod/cn/mcode-public/auth.json)
 *      那是账号级 OAuth 令牌,不是平台 sk- Key,会过期。
 *
 * 没有凭据就跳过,不拿假模型冒充真验收。
 *
 * 运行:node tests/e2e/real-model-check.mjs
 */
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const appRoot = join(repoRoot, 'apps', 'desktop');
const outDir = join(repoRoot, 'docs', 'mockups');
mkdirSync(outDir, { recursive: true });

const REAL_BASE = 'https://agent.minimax.cn/mavis/api/v1/llm';

function readToken() {
  const fromEnv = (process.env.HERMES_REAL_MODEL_TOKEN ?? '').trim();
  if (fromEnv) return fromEnv;
  const p = join(
    process.env.USERPROFILE ?? '', '.minimax', 'auth', 'prod', 'cn', 'mcode-public', 'auth.json'
  );
  if (!existsSync(p)) return '';
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const rec = Object.values(raw.records ?? {})[0];
    return (rec?.accessToken ?? '').trim();
  } catch {
    return '';
  }
}

const TOKEN = readToken();
if (TOKEN.length < 20) {
  console.log('跳过:没有可用的真实模型凭据。');
  console.log('设置 HERMES_REAL_MODEL_TOKEN,或先用 MiniMax Code 登录。');
  process.exit(0);
}

const failures = [];
const check = (name, cond, detail = '') => {
  if (cond) {
    console.log('  [ok] ' + name);
  } else {
    console.log('  [FAIL] ' + name + (detail ? ' — ' + detail : ''));
    failures.push(name + (detail ? ' — ' + detail : ''));
  }
};

const sandbox = mkdtempSync(join(tmpdir(), 'hermes-e2e-real-'));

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

  /* ① 设置页:配 MiniMax 的 Key 与端点 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(900);
  const mmRow = win.locator('div.prow').filter({ has: win.locator('.pname:has-text("MiniMax")') });
  // provider 清单是异步拉回来的,先等它渲染出来再断言
  await mmRow.first().waitFor({ timeout: 15000 }).catch(() => {});
  check('设置页有 MiniMax 这一行', await mmRow.count() > 0);

  await mmRow.locator('input.pinput[type="password"]').fill(TOKEN);
  await mmRow.locator('button.pbtn.primary').click();
  try {
    await mmRow.locator('.pstat.on').filter({ hasText: '已配置' }).first()
      .waitFor({ timeout: 20000 });
  } catch { /* 下面统一报失败 */ }
  const statText = await mmRow.locator('.pstat').first().innerText();
  check('MiniMax 显示已配置', statText.includes('已配置'), '状态=' + statText);

  await mmRow.locator('input.pinput[type="text"]').fill(REAL_BASE);
  await mmRow.locator('button.pbtn').filter({ hasText: '保存端点' }).click();
  await win.waitForTimeout(1200);

  /* ② 对话面板:发一条真消息 */
  await win.click('button[aria-label="对话"]');
  await win.waitForTimeout(900);
  await win.locator('textarea.ctext').fill('用一句话回答:1+1 等于几?');
  await win.locator('button.send').click();

  let reply = '';
  try {
    // 等助手气泡出正文:第一块 .bot 是流式气泡,最后一块是落库后的正式回复
    await win.locator('.bot .bwrap p').filter({ hasText: '2' }).first()
      .waitFor({ timeout: 120000 });
  } catch { /* 下面统一报失败 */ }
  const bubbles = win.locator('.bot .bwrap p');
  const count = await bubbles.count();
  if (count > 0) reply = await bubbles.last().innerText();
  check('模型在界面上回了话', reply.trim().length > 0, '回复=' + JSON.stringify(reply.slice(0, 80)));
  check('回复里含正确答案 2', reply.includes('2'), '回复=' + JSON.stringify(reply.slice(0, 80)));
  console.log('    <模型回复> ' + reply.slice(0, 160).replace(/\n/g, ' '));
  await win.screenshot({ path: join(outDir, 'm9-real-model.png') });

  /* ③ 控制台无报错 */
  check('控制台无 error', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
} catch (err) {
  check('验收流程跑完', false, err instanceof Error ? err.message : String(err));
} finally {
  await app.close().catch(() => {});
}

console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
for (const f of failures) console.log('  - ' + f);
process.exit(failures.length === 0 ? 0 : 1);
