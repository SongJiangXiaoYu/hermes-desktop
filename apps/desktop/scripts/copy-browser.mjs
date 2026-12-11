/**
 * 可选:把 Playwright 的 Chromium 拷进应用的 dist/browser/。
 *
 * 不带浏览器内核时安装包约 120MB;带上之后约 570MB,
 * 但 browser_* 工具开箱即用,不用再跑 npx playwright install chromium。
 *
 * 用法:npm run build:browser --workspace=@hermes/desktop
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '..');
const registry = join(process.env.LOCALAPPDATA ?? '', 'ms-playwright');
const dest = join(appRoot, 'dist', 'browser');

if (!existsSync(registry)) {
  console.error('[copy-browser] 找不到 ' + registry + ',先跑 npx playwright install chromium');
  process.exit(1);
}

/**
 * playwright-core 要的是哪个修订号 —— 从它自己的 browsers.json 里读。
 *
 * 以前靠"装的最大那个"猜:用户机器上若还有别的 Playwright 版本留下的更新内核,
 * 就会拷错修订号,打包出来的应用照样报"浏览器内核没装"。
 */
function expectedRevision(dirName) {
  try {
    const require = createRequire(import.meta.url);
    const json = JSON.parse(readFileSync(require.resolve('playwright-core/browsers.json'), 'utf8'));
    for (const b of json.browsers ?? []) {
      if (dirName === 'chromium-' && b.name === 'chromium') return String(b.revision);
      if (dirName === 'chromium_headless_shell-' && b.name === 'chromium-headless-shell') {
        return String(b.revision);
      }
    }
  } catch {
    // 读不到就退回猜
  }
  return '';
}

const PREFIXES = ['chromium-', 'chromium_headless_shell-'];
const picked = [];
for (const prefix of PREFIXES) {
  const installed = readdirSync(registry).filter((d) => d.startsWith(prefix)).sort();
  if (!installed.length) continue;
  const want = expectedRevision(prefix);
  let dir = want && installed.includes(prefix + want) ? prefix + want : installed[installed.length - 1];
  if (want && dir !== prefix + want) {
    console.warn(
      '[copy-browser] 警告:playwright-core 要的是 ' + prefix + want +
      ',本机没有,退回 ' + dir + ' —— 打包后 browser_* 工具可能找不到内核'
    );
  }
  picked.push(join(registry, dir));
}

// ffmpeg:录视频时用,可选
const ffmpeg = readdirSync(registry).filter((d) => d.startsWith('ffmpeg-')).sort();
if (ffmpeg.length) picked.push(join(registry, ffmpeg[ffmpeg.length - 1]));

if (!picked.length) {
  console.error('[copy-browser] 没有可拷贝的 Chromium');
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const src of picked) {
  const name = src.split(/[\\/]/).pop();
  cpSync(src, join(dest, name), { recursive: true });
  console.log('[copy-browser] ' + name + ' -> dist/browser/' + name);
}
console.log('[copy-browser] 完成,目标目录:' + dest);
