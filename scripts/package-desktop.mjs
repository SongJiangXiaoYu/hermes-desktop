/**
 * 桌面端打包入口(Windows / NSIS + zip)。
 *
 * 为什么要有这个脚本:
 *  1. 二进制下载走 npmmirror —— electron 与 electron-builder 的产物在国内网络下
 *     直连 GitHub 会超时,必须显式指定镜像,否则换台机器打包就会卡死。
 *  2. electron-builder 只认命令行,不认 npm script 里的环境变量前缀 ——
 *     这里在 Node 里设好 env 再 spawn,Windows / mac / Linux 通用,不用引 cross-env。
 *  3. 固定在 apps/desktop 目录下执行(electron-builder 以当前目录为工程根)。
 *
 * 用法:
 *   node scripts/package-desktop.mjs                    # 默认:不含浏览器内核
 *   node scripts/package-desktop.mjs --with-browser     # 把 Chromium 一起打进去
 *   node scripts/package-desktop.mjs --mac --arm64      # 打成 macOS 版本(需在 macOS 上跑)
 *   node scripts/package-desktop.mjs --linux            # 打成 Linux 版本(需在 Linux 上跑)
 *   node scripts/package-desktop.mjs --publish never
 *
 * 为什么要 --with-browser 这个开关:
 *   浏览器内核(约 740MB)拷进 dist/browser 之后,electron-builder 的 files 规则
 *   会把 dist 底下的一切都打进安装包 —— 于是同样的代码,取决于本机有没有跑过
 *   build:browser,会打出 120MB 或 860MB 两个不同的包。
 *   产物必须只由仓库状态决定,所以默认排除,要带就显式说。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const appRoot = join(repoRoot, 'apps', 'desktop');

// 二进制镜像:不设就直连 GitHub,国内必超时
process.env.ELECTRON_MIRROR ??= 'https://cdn.npmmirror.com/binaries/electron/';
process.env.ELECTRON_BUILDER_BINARIES_MIRROR ??=
  'https://npmmirror.com/mirrors/electron-builder-binaries/';

// Electron 主进程产物:早期是 main.js,改成 CJS 输出后是 main.cjs —— 两种都认
const mainEntry = ['main.cjs', 'main.js']
  .map((f) => join(appRoot, 'dist', 'electron', f))
  .find((p) => existsSync(p));
if (!mainEntry) {
  console.error('[package-desktop] 找不到 apps/desktop/dist/electron/main.{cjs,js}');
  console.error('[package-desktop] 先执行: npm run build --workspace=@hermes/desktop');
  process.exit(1);
}

/**
 * 直接跑 electron-builder 的 CLI 入口,不用 npx。
 *
 * npx 在 Windows 上是 npx.cmd —— Node 出于 CVE-2024-27980 的修复,
 * 不允许在不开 shell 的情况下执行 .cmd;开 shell 的话参数又只做拼接不转义。
 * 干脆用当前 node 直接跑 CLI 的 js 文件:跨平台、无 shell、参数原样传递。
 */
function resolveBuilderCli() {
  const require = createRequire(join(appRoot, 'package.json'));
  let pkgPath;
  try {
    pkgPath = require.resolve('electron-builder/package.json');
  } catch {
    pkgPath = join(repoRoot, 'node_modules', 'electron-builder', 'package.json');
  }
  if (!existsSync(pkgPath)) {
    console.error('[package-desktop] 找不到 electron-builder,先 npm install');
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin['electron-builder'];
  return join(dirname(pkgPath), bin);
}

/** 浏览器内核目录 */
const browserDir = join(appRoot, 'dist', 'browser');
const withBrowser = process.argv.includes('--with-browser');

/**
 * 改写 build.files:默认排除 dist/browser,要带才把它放回去。
 *
 * 配置从 apps/desktop/package.json 的 build 段读出来再改 ——
 * 那儿是唯一真源,不在脚本里另抄一份配置。
 */
function buildConfig(withBrowserKernels) {
  const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
  const build = { ...(pkg.build ?? {}) };
  const files = Array.isArray(build.files) ? [...build.files] : [];
  const EXCLUDE = '!dist/browser/**';
  const i = files.indexOf(EXCLUDE);
  if (i >= 0) files.splice(i, 1);
  if (withBrowserKernels) {
    if (!existsSync(browserDir)) {
      console.error('[package-desktop] 要带浏览器内核,但 dist/browser 不存在');
      console.error('[package-desktop] 先执行: npm run build:full --workspace=@hermes/desktop');
      console.error('[package-desktop] (注意:单独跑 build 会清空 dist,把内核冲掉)');
      process.exit(1);
    }
  } else {
    files.push(EXCLUDE);
    if (existsSync(browserDir)) {
      console.log('[package-desktop] 本次**不含**浏览器内核(dist/browser 已排除)');
      console.log('[package-desktop] 想带上就加 --with-browser');
    }
  }
  build.files = files;
  return build;
}

const cli = resolveBuilderCli();
const build = buildConfig(withBrowser);
const cfgFile = join(tmpdir(), 'hermes-builder-config.json');
writeFileSync(cfgFile, JSON.stringify(build, null, 2), 'utf8');

// 平台:默认 Windows;--mac / --linux 换目标(只能在对应系统上构建)
const argv = process.argv.slice(2);
const platform = argv.includes('--mac') ? 'mac' : argv.includes('--linux') ? 'linux' : 'win';
const archFlag = argv.includes('--arm64') ? '--arm64' : '--x64';
const rest = argv.filter((a) =>
  a !== '--with-browser' && a !== '--mac' && a !== '--linux' && a !== '--arm64'
);

const args = [cli, '--' + platform, archFlag, '--config', cfgFile, ...rest];
console.log('[package-desktop] ' + args.join(' '));

const child = spawn(process.execPath, args, {
  cwd: appRoot,
  stdio: 'inherit',
  windowsHide: true
});

child.on('exit', (code) => process.exit(code ?? 1));
child.on('error', (err) => {
  console.error('[package-desktop] 启动失败:', err.message);
  process.exit(1);
});
