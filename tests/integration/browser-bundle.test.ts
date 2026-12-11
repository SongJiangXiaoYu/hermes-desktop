import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * 可选浏览器内核的打包路径验收。
 *
 * 跑 npm run build:browser 之后,dist/browser 里躺着一份 Chromium。
 * 这里验证它**真的能被启动** —— 之前只检查过"文件拷过去了",
 * 没验证过内核能不能从那个目录跑起来(修订号对不上就会在运行时报"内核没装")。
 *
 * 没打过包就跳过,不拖累常规测试。
 */
const repoRoot = resolve(__dirname, '..', '..');
const browserDir = join(repoRoot, 'apps', 'desktop', 'dist', 'browser');
const bundled = existsSync(browserDir);

describe.skipIf(!bundled)('可选浏览器内核', () => {
  it('从 dist/browser 启动 Chromium 并打开一个页面', async () => {
    process.env.PLAYWRIGHT_BROWSERS_PATH = browserDir;
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      // 用 setContent 而不是 data: URL —— 中文塞进 data: URL 要另做 URL 编码,容易测到别的东西
      await page.setContent('<title>yueya</title><h1>ok</h1>');
      expect(await page.title()).toBe('yueya');
      expect(await page.textContent('h1')).toBe('ok');
    } finally {
      await browser.close();
    }
  }, 120000);
});
