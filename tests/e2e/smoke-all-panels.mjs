/**
 * 逐面板冒烟:把六个面板都点一遍,收集控制台报错、未捕获异常与失败请求。
 *
 * 静态审计看不出"一打开就报红"这类问题,这个脚本补上这一块。
 *
 * 运行:node tests/e2e/smoke-all-panels.mjs
 */
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const appRoot = join(repoRoot, 'apps', 'desktop');
const outDir = join(repoRoot, 'docs', 'mockups');
mkdirSync(outDir, { recursive: true });

const sandbox = mkdtempSync(join(tmpdir(), 'hermes-smoke-'));

const app = await electron.launch({
  executablePath: require('electron'),
  args: [appRoot, '--user-data-dir=' + join(sandbox, 'profile')],
  cwd: repoRoot,
  env: { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox }
});

const consoleErrors = [];
const pageErrors = [];
const badResponses = [];

try {
  const win = await app.firstWindow();
  win.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      consoleErrors.push('[' + msg.type() + '] ' + msg.text());
    }
  });
  win.on('pageerror', (err) => {
    pageErrors.push(String(err && err.message ? err.message : err));
  });
  win.on('response', (res) => {
    const st = res.status();
    if (st >= 400) {
      badResponses.push(st + ' ' + res.url().replace(/^https?:\/\/127\.0\.0\.1:\d+/, ''));
    }
  });

  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(2500);

  const panels = ['对话', '技能', '记忆', '定时', '网关', '设置'];
  for (const label of panels) {
    await win.click('button[aria-label="' + label + '"]');
    await win.waitForTimeout(1200);
    const empty = await win.locator('.vempty, .empty').count();
    const cards = await win.locator('.mcard, .prow, .sitem, .mitem').count();
    console.log('  ' + label + ': 卡片 ' + cards + ' / 空态 ' + empty);
    await win.screenshot({ path: join(outDir, 'smoke-' + label + '.png') });
  }

  console.log('\n== 控制台 error/warning ==');
  console.log(consoleErrors.length ? consoleErrors.join('\n') : '(无)');
  console.log('\n== 未捕获异常 ==');
  console.log(pageErrors.length ? pageErrors.join('\n') : '(无)');
  console.log('\n== 失败请求(状态码 >= 400)==');
  console.log(badResponses.length ? badResponses.join('\n') : '(无)');
} finally {
  await app.close().catch(() => {});
}
