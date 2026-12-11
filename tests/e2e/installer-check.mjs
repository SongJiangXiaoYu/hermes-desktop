/**
 * 安装包验收(M7):静默安装 → 从安装目录启动 → 卸载 → 验证数据保留。
 *
 * 全程隔离:LOCALAPPDATA 指向临时目录,安装目录与数据目录都在里面,
 * 不动用户真实环境。NSIS 的 $LOCALAPPDATA 读环境变量,隔离有效。
 *
 * 运行:node tests/e2e/installer-check.mjs <setup.exe 路径>
 */
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const setup = process.argv[2]
  ? resolve(process.argv[2])
  : join(repoRoot, 'apps', 'desktop', 'release',
      'YueyaQiaobian-Agent-0.1.2-setup.exe');

const failures = [];
const check = (name, cond, detail = '') => {
  console.log((cond ? '  [ok] ' : '  [FAIL] ') + name + (cond || !detail ? '' : ' — ' + detail));
  if (!cond) failures.push(name + (detail ? ' — ' + detail : ''));
};

if (!existsSync(setup)) {
  console.error('找不到安装包:' + setup);
  process.exit(1);
}

const sandbox = mkdtempSync(join(tmpdir(), 'hermes-inst-'));
const env = { ...process.env, LOCALAPPDATA: sandbox };
// 用 NSIS 的 /D 覆盖安装目录 —— NSIS 的 $LOCALAPPDATA 走系统 API,
// 不吃环境变量,想隔离只能显式指定目录
const installDir = join(sandbox, 'YueyaQiaobianAgent');
const appExe = join(installDir, 'YueyaQiaobianAgent.exe');
const dataDir = join(sandbox, 'HermesCore');

console.log('安装包:' + setup);
console.log('隔离目录:' + sandbox);

/* ① 静默安装 */
console.log('\n[1] 静默安装');
// /D 必须是最后一个参数,而且不能加引号
const inst = spawnSync(setup, ['/S', '/D=' + installDir], { env, cwd: sandbox, timeout: 180000 });
console.log('  安装进程退出码:' + inst.status);

// NSIS 静默安装可能先返回,真正落地要等一会儿
let waited = 0;
while (!existsSync(appExe) && waited < 60000) {
  // cwd 指到隔离目录:PowerShell 的模块分析缓存是相对路径落地的,
  // 不指的话会掉在当前工作目录里(跑验收时就是仓库根)。
  spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 3'], { timeout: 20000, cwd: sandbox });
  waited += 3000;
}
check('程序装到了预期目录', existsSync(appExe), appExe);

const appRoot = join(installDir, 'resources', 'app');
check('带了 Core 内核产物', existsSync(join(appRoot, 'dist', 'core', 'core.js')));
check('带了界面产物', existsSync(join(appRoot, 'dist', 'index.html')));
check('带了 Electron 主进程', existsSync(join(appRoot, 'dist', 'electron', 'main.js')));
check('打包了 ws 依赖', existsSync(join(appRoot, 'node_modules', 'ws')));
check('打包了 playwright-core', existsSync(join(appRoot, 'node_modules', 'playwright-core')));
// 托盘图标:主进程按 <appRoot>/resources/icon.png 找它,
// 少这一份的话装完托盘是空白的(以前指向 build/,打包后那个目录不存在)
check('带了托盘图标资源', existsSync(join(appRoot, 'resources', 'icon.png')));

// 快捷方式
const desktop = join(process.env.USERPROFILE ?? '', 'Desktop');
const startMenu = join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const hasShortcut = (dir, name) =>
  existsSync(dir) && readdirSync(dir).some((f) => f.includes(name) && f.endsWith('.lnk'));
check('建了桌面快捷方式', hasShortcut(desktop, '月牙桥边'));
check('建了开始菜单快捷方式', hasShortcut(startMenu, '月牙桥边'));

/* ② 从安装目录启动,确认能跑 */
console.log('\n[2] 从安装目录启动');
let app = null;
try {
  app = await electron.launch({
    executablePath: appExe,
    args: ['--user-data-dir=' + join(sandbox, 'profile')],
    env,
    cwd: installDir,
    timeout: 60000
  });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(3500);
  const status = await win.locator('.status').innerText();
  check('装完能启动并连上内核', status.includes('核心已连接'), '状态栏=' + status.replace(/\n/g, ' '));
  check('装完就写出了用户数据', existsSync(join(dataDir, 'hermes.db')));
} catch (err) {
  check('装完能启动并连上内核', false, err instanceof Error ? err.message : String(err));
} finally {
  await app?.close().catch(() => {});
}

/* ③ 卸载,验证数据保留 */
console.log('\n[3] 卸载并验证数据保留');
const uninstaller = readdirSync(installDir).find((f) => f.toLowerCase().startsWith('uninstall'));
if (uninstaller) {
  spawnSync(join(installDir, uninstaller), ['/S'], { env, cwd: installDir, timeout: 120000 });
} else {
  console.log('  (没找到卸载器,改用 setup.exe --uninstall)');
  spawnSync(setup, ['--uninstall', '/S'], { env, cwd: sandbox, timeout: 120000 });
}
let waited2 = 0;
while (existsSync(appExe) && waited2 < 60000) {
  spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 3'], { timeout: 20000, cwd: sandbox });
  waited2 += 3000;
}
check('卸载后程序目录被删掉', !existsSync(appExe), appExe);
check('卸载后用户数据仍保留', existsSync(join(dataDir, 'hermes.db')),
  '数据目录=' + dataDir);

console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
for (const f of failures) console.log('  - ' + f);
console.log('隔离目录(可自行删除):' + sandbox);
process.exit(failures.length === 0 ? 0 : 1);
