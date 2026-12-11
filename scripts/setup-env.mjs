import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Windows 上 npm/node 是 .cmd 批处理,execFileSync 不能直接执行,
// 故显式解析为 cmd.exe /c 调用 —— 不用 shell:true,避免参数注入与 DEP0190。
function run(cmd, args, cwd = root, env) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  const mergedEnv = { ...process.env, ...(env ?? {}) };
  if (process.platform === 'win32') {
    execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
      cwd,
      stdio: 'inherit',
      env: mergedEnv
    });
  } else {
    execFileSync(cmd, args, { cwd, stdio: 'inherit', env: mergedEnv });
  }
}

// 1) 安装 workspace 依赖
run('npm', ['install', '--registry=https://registry.npmmirror.com']);

// 2) Electron 的二进制下载脚本可能被 npm 跳过 postinstall,这里显式补跑
const electronDir = join(root, 'node_modules', 'electron');
if (existsSync(join(electronDir, 'dist', 'electron.exe'))) {
  console.log('[skip] Electron 二进制已存在');
} else {
  console.log('[fetch] Electron 二进制…');
  // @electron/get 读 ELECTRON_MIRROR 环境变量;npm 11 已弃用 .npmrc 里的
  // electron_mirror(会告警且未来失效),故用环境变量显式指定。
  run('node', [join(electronDir, 'install.js')], root, {
    ELECTRON_MIRROR: 'https://cdn.npmmirror.com/binaries/electron/'
  });
}

// 3) 字体本地化:从 @fontsource 包复制 woff2
const fontSrc = join(root, 'node_modules');
const fontDst = join(root, 'packages', 'ui', 'src', 'assets', 'fonts');
mkdirSync(fontDst, { recursive: true });

const FONT_SETS = [
  { pkg: '@fontsource/newsreader', prefix: 'newsreader-latin', weights: ['400', '600'] },
  { pkg: '@fontsource/ibm-plex-sans', prefix: 'ibm-plex-sans-latin', weights: ['400', '500', '600'] },
  { pkg: '@fontsource/ibm-plex-mono', prefix: 'ibm-plex-mono-latin', weights: ['400', '500'] }
];

for (const { pkg, prefix, weights } of FONT_SETS) {
  const dir = join(fontSrc, ...pkg.split('/'), 'files');
  if (!existsSync(dir)) {
    console.warn(`[warn] 字体包不存在,跳过: ${pkg}`);
    continue;
  }
  for (const w of weights) {
    const src = join(dir, `${prefix}-${w}-normal.woff2`);
    if (!existsSync(src)) {
      console.warn(`[warn] 字体文件不存在,跳过: ${src}`);
      continue;
    }
    copyFileSync(src, join(fontDst, `${prefix}-${w}.woff2`));
    console.log(`[font] ${prefix}-${w}.woff2`);
  }
}

console.log(`\n[done] 共复制 ${readdirSync(fontDst).length} 个字体文件到 ${fontDst}`);
