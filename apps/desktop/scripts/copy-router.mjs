/**
 * 把调度服务(yueya-router)的编译产物复制进桌面端的 dist/。
 *
 * 打包时 Electron 应用只带自己的目录,monorepo 里的 apps/router/dist
 * 不会跟过去 —— 所以构建链里显式复制一次,主进程再按 dist/router/router.js 去找。
 *
 * 调度服务是桌面端内嵌的一部分:它做 AI 决策、按难度挑模型、记账。
 * 没有它,桌面端就只能直连一家厂商 —— 那就没有「决策模型」这回事了。
 */
import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '..');
const repoRoot = resolve(appRoot, '..', '..');

const src = join(repoRoot, 'apps', 'router', 'dist', 'router.js');
const dstDir = join(appRoot, 'dist', 'router');
const dst = join(dstDir, 'router.js');

if (!existsSync(src)) {
  console.error('[copy-router] 找不到调度服务产物: ' + src);
  console.error('[copy-router] 先执行 npm run build --workspace=@hermes/router');
  process.exit(1);
}

mkdirSync(dstDir, { recursive: true });
cpSync(src, dst);
console.log(
  '[copy-router] ' + dst + ' (' + Math.round(statSync(dst).size / 1024) + ' KB)'
);
