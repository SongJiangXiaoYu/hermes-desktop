/**
 * 品牌名渐变验收:确认「月牙桥边 Agent」整句从左到右是白 → 星空黑的渐变。
 *
 * 像素层面的结论(左端比右端亮多少)由外层用 PIL 量,这里只验界面状态。
 *
 * 运行:node tests/e2e/brand-check.mjs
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

const sandbox = mkdtempSync(join(tmpdir(), 'hermes-e2e-brand-'));

console.log('launching electron…');
let app = await electron.launch({
  executablePath: require('electron'),
  args: [appRoot, '--user-data-dir=' + join(sandbox, 'profile')],
  cwd: repoRoot,
  env: { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox }
});

try {
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(2500);

  const brand = win.locator('.topbar .brand .name');
  check('品牌名在顶栏里', (await brand.count()) === 1);
  check('文案没被改', (await brand.innerText()).replace(/\s+/g, ' ') === '月牙桥边 Agent',
    '实际=' + (await brand.innerText()));

  /* 深色主题:白 → 星空黑 */
  const dark = await brand.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      image: cs.backgroundImage,
      clip: cs.webkitBackgroundClip || cs.backgroundClip,
      fill: cs.webkitTextFillColor || cs.color
    };
  });
  check('用的是渐变', dark.image.includes('linear-gradient'), dark.image);
  check('渐变方向是从左到右(90deg)', dark.image.includes('90deg'), dark.image);
  check('起点是白', /rgba?\(255,\s*255,\s*255(,\s*1)?\)|#fff/i.test(dark.image), dark.image);
  check('终点是星空黑', /14,\s*14,\s*16|#0e0e10/i.test(dark.image), dark.image);
  check('文字本身是透明的(靠背景裁剪出渐变)',
    dark.fill === 'rgba(0, 0, 0, 0)' || dark.fill === 'transparent', 'fill=' + dark.fill);
  check('背景裁剪到文字', dark.clip === 'text', 'clip=' + dark.clip);
  await brand.screenshot({ path: join(outDir, 'm13-brand-dark.png') });
  // 顶栏左半截的实拍(带上下文,别只看字本身)
  await win.screenshot({
    path: join(outDir, 'm13-brand-dark-bar.png'),
    clip: { x: 0, y: 0, width: 420, height: 56 }
  });

  /* 浅色主题:起点换成墨色,末端仍是星空黑 */
  await win.click('button[aria-label="设置"]');
  await win.waitForTimeout(800);
  const card = win.locator('section.mcard').filter({ has: win.locator('h4:has-text("外观")') }).first();
  await card.locator('select.msel').first().selectOption('light');
  await win.waitForTimeout(1000);
  const light = await brand.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { image: cs.backgroundImage };
  });
  check('浅色主题也还是渐变', light.image.includes('linear-gradient'), light.image);
  check('浅色主题起点不是白(否则压在亮底上会看不见)',
    !/rgba?\(255,\s*255,\s*255(,\s*1)?\)/.test(light.image), light.image);
  check('浅色主题终点仍是星空黑', /14,\s*14,\s*16|#0e0e10/i.test(light.image), light.image);
  await win.screenshot({ path: join(outDir, 'm13-brand-light.png') });
  await win.screenshot({
    path: join(outDir, 'm13-brand-light-bar.png'),
    clip: { x: 0, y: 0, width: 420, height: 56 }
  });

  console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
  for (const f of failures) console.log('  - ' + f);
} finally {
  await app.close().catch(() => {});
  if (failures.length === 0) {
    try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}
