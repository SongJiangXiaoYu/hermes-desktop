/**
 * 构建脚本(平台)。
 *
 * 三件事:
 *   1. 控制台:vite build(React,复用 packages/ui 的令牌与字体)
 *   2. 服务端:esbuild 打包 src/cli.ts → dist/platform.js
 *   3. 种子:esbuild 打包 scripts/seed.ts → dist/seed.js
 *
 * **跨 app 引用的两处真源**靠 esbuild alias 解决:
 *   - apps/router/src/models.ts 的 ROUTER_MODELS(模型表唯一真源)
 *   - apps/router/src/metrics.ts 的 aggregateMetrics(聚合口径唯一真源)
 *   这两个文件我们**只读**,不改。
 *
 * 托管密钥:apps/router/src/keyring.ts 存在就用它(路由侧真正读的那一份),
 * 不存在就落到 apps/platform/src/keyring-local.ts(同规格的本地实现)。
 */

import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const repoRoot = resolve(appDir, '../..');

const routerKeyring = resolve(repoRoot, 'apps/router/src/keyring.ts');
const localKeyring = resolve(appDir, 'src/keyring-local.ts');

/** 路由侧的 keyring 只有在导出齐了那几个函数时才用 —— 否则宁可本地实现。 */
function routerKeyringUsable() {
  if (!existsSync(routerKeyring)) return false;
  const src = readFileSync(routerKeyring, 'utf8');
  return ['maskKey', 'upsertManagedKey', 'deleteManagedKey', 'loadManagedKeys'].every(
    (name) => new RegExp('\\b' + name + '\\b').test(src)
  );
}

const usingRouterKeyring = routerKeyringUsable();

const alias = {
  '@hermes/platform-core': resolve(repoRoot, 'packages/platform-core/src/index.ts'),
  '@hermes/router-core': resolve(repoRoot, 'packages/router-core/src/index.ts'),
  '@hermes/router-keyring': usingRouterKeyring ? routerKeyring : localKeyring
};

const only = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? 'all';

console.log('[build] 托管密钥实现: ' + (usingRouterKeyring ? 'apps/router/src/keyring.ts' : 'apps/platform/src/keyring-local.ts'));

if (only === 'all' || only === 'console') {
  console.log('[build] 控制台(vite build)…');
  await viteBuild({ configFile: resolve(appDir, 'vite.config.ts') });
  console.log('[build] 控制台完成 → apps/platform/dist/console');
}

async function bundle(entry, outfile) {
  await esbuild({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['node:sqlite'],
    alias,
    outfile,
    logLevel: 'warning'
  });
  console.log('[build] ' + outfile.replace(repoRoot + '\\', '').replace(repoRoot + '/', ''));
}

if (only === 'all' || only === 'server') {
  await bundle(resolve(appDir, 'src/cli.ts'), resolve(appDir, 'dist/platform.js'));
}

if (only === 'all' || only === 'seed') {
  await bundle(resolve(appDir, 'scripts/seed.ts'), resolve(appDir, 'dist/seed.js'));
}

console.log('[build] 完成');
