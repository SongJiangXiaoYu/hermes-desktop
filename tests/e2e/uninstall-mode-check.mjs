/**
 * 卸载三选项验收(M8)。
 *
 * 策略文件写在**安装目录**下(两行:模式 + 数据目录路径),
 * 卸载器从 $INSTDIR 读 —— 所以这里可以把数据目录指到临时目录,
 * 不会碰到用户真实的 %LOCALAPPDATA%\\HermesCore。
 *
 * 运行:node tests/e2e/uninstall-mode-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const setup = join(repoRoot, 'apps', 'desktop', 'release', 'YueyaQiaobian-Agent-0.1.2-setup.exe');

const failures = [];
const check = (name, cond, detail = '') => {
  console.log((cond ? '  [ok] ' : '  [FAIL] ') + name + (cond || !detail ? '' : ' — ' + detail));
  if (!cond) failures.push(name + (detail ? ' — ' + detail : ''));
};

if (!existsSync(setup)) {
  console.error('找不到安装包,先打一次:' + setup);
  process.exit(1);
}

function scenario(mode) {
  const sandbox = mkdtempSync(join(tmpdir(), 'hermes-uninst-'));
  const installDir = join(sandbox, 'app');
  const dataDir = join(sandbox, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'credentials.enc'), '{}', 'utf8');
  writeFileSync(join(dataDir, 'hermes.db'), 'fake', 'utf8');
  mkdirSync(join(dataDir, 'skills'), { recursive: true });

  const inst = spawnSync(setup, ['/S', '/D=' + installDir], {
    env: { ...process.env },
    cwd: sandbox,
    timeout: 180000
  });
  const exe = join(installDir, 'YueyaQiaobianAgent.exe');
  if (!existsSync(exe)) {
    check('模式 ' + mode + ': 安装成功', false, '退出码 ' + inst.status);
    return;
  }

  // 写卸载策略(模拟应用里的设置)
  writeFileSync(
    join(installDir, 'uninstall-mode.ini'),
    '[uninstall]\r\nmode=' + mode + '\r\npath=' + dataDir + '\r\n',
    'utf8'
  );

  const un = readdirSync(installDir).find((f) => f.toLowerCase().startsWith('uninstall'));
  if (!un) {
    check('模式 ' + mode + ': 找到卸载器', false);
    return;
  }
  spawnSync(join(installDir, un), ['/S'], { cwd: installDir, timeout: 120000 });

  // 卸载器会把自己复制到临时目录再跑,父进程先退出 —— 要等它真的干完
  const waitStart = Date.now();
  while (Date.now() - waitStart < 60000) {
    if (!existsSync(exe)) break;
    // cwd 指到隔离目录:PowerShell 的模块分析缓存是相对路径落地的,
    // 不指的话会掉在当前工作目录里(跑验收时就是仓库根)。
    spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 2'], { timeout: 10000, cwd: sandbox });
  }

  return {
    dataDir,
    creds: existsSync(join(dataDir, 'credentials.enc')),
    db: existsSync(join(dataDir, 'hermes.db')),
    skills: existsSync(join(dataDir, 'skills')),
    app: existsSync(exe)
  };
}

console.log('[1] 模式 keep:数据全留');
const keep = scenario('keep');
if (keep) {
  check('keep: 程序被删掉', !keep.app);
  check('keep: 凭据还在', keep.creds);
  check('keep: 会话库还在', keep.db);
}

console.log('[2] 模式 keep-credentials:只留凭据');
const keepCreds = scenario('keep-credentials');
if (keepCreds) {
  check('keep-credentials: 凭据还在', keepCreds.creds);
  check('keep-credentials: 会话库被清掉', !keepCreds.db);
  check('keep-credentials: 技能目录被清掉', !keepCreds.skills);
}

console.log('[3] 模式 clean:全清');
const clean = scenario('clean');
if (clean) {
  check('clean: 数据目录被删掉', !existsSync(clean.dataDir), clean.dataDir);
}

console.log('\n' + (failures.length === 0 ? '全部通过' : '失败 ' + failures.length + ' 项'));
for (const f of failures) console.log('  - ' + f);
process.exit(failures.length === 0 ? 0 : 1);
