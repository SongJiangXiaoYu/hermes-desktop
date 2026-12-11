/**
 * 把 Core 的编译产物复制进桌面端的 dist/。
 *
 * 打包时 Electron 应用只带自己的目录,monorepo 里的 packages/core/dist
 * 不会跟过去 —— 所以构建链里显式复制一次,主进程再按 dist/core/core.js 去找。
 */
import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '..');
const repoRoot = resolve(appRoot, '..', '..');

const src = join(repoRoot, 'packages', 'core', 'dist', 'core.js');
const dstDir = join(appRoot, 'dist', 'core');
const dst = join(dstDir, 'core.js');

if (!existsSync(src)) {
  console.error('[copy-core] 找不到 Core 产物: ' + src);
  console.error('[copy-core] 先执行 npm run build --workspace=@hermes/core');
  process.exit(1);
}

mkdirSync(dstDir, { recursive: true });
cpSync(src, dst);
console.log(
  '[copy-core] ' + dst + ' (' + Math.round(statSync(dst).size / 1024) + ' KB)'
);
