import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_REAL_MODEL_TOKEN_LENGTH,
  isRealModelDisabled,
  realModelSkipReason,
  resolveRealModelToken,
  shouldRunRealModel
} from '../helpers/real-model-token.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const helperPath = join(repoRoot, 'tests', 'helpers', 'real-model-token.ts');
const realModelTestPath = join(repoRoot, 'tests', 'integration', 'real-model.test.ts');

/** 一条"像样的凭据":长度过了最小值,内容本身是假的。 */
const TOKEN = 'sk-hermes-hygiene-test-token-0123456789';

/**
 * 去掉注释,只留代码。
 *
 * 为什么:护栏要盯的是**代码里有没有偷偷去读登录态**,
 * 而不是文档里有没有提到"登录态"这几个字 —— 注释里当然可以解释历史。
 * 整行注释与块注释去掉,剩下的就是真会执行的代码。
 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/**
 * 递归列出源码文件(跳过 node_modules / dist)。
 *
 * 护栏要扫的是「整个仓库里有没有人新加了一个会往当前工作目录里写东西的
 * PowerShell 调用点」—— 只盯一两个文件,别人在别处加一个就漏过去了。
 */
function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      listSourceFiles(p, out);
    } else if (/\.(ts|tsx|mjs)$/.test(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

describe('真模型验收的凭据判定(纯函数)', () => {
  it('没有显式环境变量 ⇒ 不跑(返回空串)', () => {
    expect(resolveRealModelToken({})).toBe('');
    expect(shouldRunRealModel({})).toBe(false);
  });

  it('给的是空白 ⇒ 当没给', () => {
    expect(resolveRealModelToken({ HERMES_REAL_MODEL_TOKEN: '   ' })).toBe('');
    expect(shouldRunRealModel({ HERMES_REAL_MODEL_TOKEN: '   ' })).toBe(false);
  });

  it('给的是过短的占位符 ⇒ 当没给(免得白打生产端点换一个看不懂的 401)', () => {
    expect(resolveRealModelToken({ HERMES_REAL_MODEL_TOKEN: 'sk-test' })).toBe('');
    expect(MIN_REAL_MODEL_TOKEN_LENGTH).toBeGreaterThan(0);
  });

  it('给了显式凭据 ⇒ 原样返回那个值(只去首尾空白)', () => {
    expect(resolveRealModelToken({ HERMES_REAL_MODEL_TOKEN: TOKEN })).toBe(TOKEN);
    expect(resolveRealModelToken({ HERMES_REAL_MODEL_TOKEN: '  ' + TOKEN + '  ' })).toBe(TOKEN);
  });

  it('给了显式凭据 ⇒ 跑', () => {
    expect(shouldRunRealModel({ HERMES_REAL_MODEL_TOKEN: TOKEN })).toBe(true);
    expect(shouldRunRealModel({ HERMES_REAL_MODEL: '1', HERMES_REAL_MODEL_TOKEN: TOKEN })).toBe(true);
  });

  it('只有 HERMES_REAL_MODEL=1、没有凭据 ⇒ 不跑(没凭据就没有真验收)', () => {
    expect(resolveRealModelToken({ HERMES_REAL_MODEL: '1' })).toBe('');
    expect(shouldRunRealModel({ HERMES_REAL_MODEL: '1' })).toBe(false);
  });

  it('HERMES_REAL_MODEL=0 ⇒ 显式关闭优先于一切', () => {
    expect(isRealModelDisabled({ HERMES_REAL_MODEL: '0' })).toBe(true);
    expect(isRealModelDisabled({ HERMES_REAL_MODEL: 'off' })).toBe(true);
    expect(isRealModelDisabled({ HERMES_REAL_MODEL: '1' })).toBe(false);
    expect(shouldRunRealModel({ HERMES_REAL_MODEL: '0', HERMES_REAL_MODEL_TOKEN: TOKEN })).toBe(false);
  });

  it('跳过的理由要说清楚是「没显式要求跑真模型」,不是含糊的「跳过」', () => {
    expect(realModelSkipReason({})).toContain('没显式要求跑真模型');
    expect(realModelSkipReason({})).toContain('HERMES_REAL_MODEL_TOKEN');
    // 显式要求了却没给凭据 —— 说的是另一件事,不能混成同一句
    expect(realModelSkipReason({ HERMES_REAL_MODEL: '1' })).toContain('HERMES_REAL_MODEL_TOKEN');
    expect(realModelSkipReason({ HERMES_REAL_MODEL: '0', HERMES_REAL_MODEL_TOKEN: TOKEN }))
      .toContain('已显式关闭');
  });

  it('判定是纯函数:全局环境变量里就算有凭据,不传进来也拿不到', () => {
    const saved = process.env.HERMES_REAL_MODEL_TOKEN;
    process.env.HERMES_REAL_MODEL_TOKEN = TOKEN;
    try {
      expect(resolveRealModelToken({})).toBe('');
      expect(shouldRunRealModel({})).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.HERMES_REAL_MODEL_TOKEN;
      else process.env.HERMES_REAL_MODEL_TOKEN = saved;
    }
  });
});

describe('护栏:不许把「回退去读登录态」加回来', () => {
  it('凭据模块不碰文件系统、不碰登录态', () => {
    const code = codeOnly(readFileSync(helperPath, 'utf8'));
    expect(code).not.toMatch(/node:fs/);
    expect(code).not.toMatch(/readFileSync|existsSync|mkdtempSync|writeFileSync/);
    expect(code).not.toMatch(/USERPROFILE|homedir|accessToken|mcode-public/i);
  });

  it('真模型验收文件不再读登录态,改用纯函数判定', () => {
    const code = codeOnly(readFileSync(realModelTestPath, 'utf8'));
    expect(code).not.toMatch(/mcode-public|accessToken/i);
    expect(code).not.toMatch(/USERPROFILE/);
    expect(code).toMatch(/resolveRealModelToken/);
    expect(code).toMatch(/shouldRunRealModel/);
  });

  it('起 core 的钩子写在组里 —— 跳过时不会顺带起一个 core', () => {
    // 钩子写在文件层级的话,只要文件里有任何一条用例在跑,钩子就会跟着跑
    // (哪怕真模型那组已经被跳过),于是会拿空凭据去配真实端点,留下一句看不懂的 400。
    const code = codeOnly(readFileSync(realModelTestPath, 'utf8'));
    const suiteAt = code.indexOf('describe.skipIf');
    // 找的是调用点 'beforeAll(' —— import 语句里也写着 beforeAll,那不是钩子
    const hookAt = code.indexOf('beforeAll(');
    expect(suiteAt, '找不到那组用例的 describe.skipIf').toBeGreaterThan(-1);
    expect(hookAt, '找不到 beforeAll 钩子').toBeGreaterThan(-1);
    expect(hookAt, 'beforeAll 必须写在 describe.skipIf 之后(即在那组里面)')
      .toBeGreaterThan(suiteAt);
  });
});

describe('护栏:PowerShell 不许往当前工作目录里写东西', () => {
  it('每个 powershell 调用点都带 cwd —— 产物落在临时目录,不会掉进仓库', () => {
    // 成因:PowerShell 的模块分析缓存路径是 %LOCALAPPDATA% 下的相对子路径;
    // %LOCALAPPDATA% 缺失时它退化成**相对路径**,于是产物落在当前工作目录里
    // (跑测试时当前工作目录就是仓库根)。cwd 指到临时目录就断了这条路。
    //
    // 扫描范围:packages/core/src 与 tests。
    // apps/ 不在范围内 —— apps/router 是另一条线的未提交在制品,不能碰。
    const roots = [join(repoRoot, 'packages', 'core', 'src'), join(repoRoot, 'tests')];
    const offenders: string[] = [];
    let checked = 0;
    for (const root of roots) {
      for (const file of listSourceFiles(root)) {
        const src = readFileSync(file, 'utf8');
        const re = /(?:execFileSync|spawnSync|spawn|exec)\(\s*['"]powershell['"]/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) {
          checked++;
          // 调用点后面的一小段窗口里必须出现 cwd:
          const win = src.slice(m.index, m.index + 800);
          if (!/cwd\s*:/.test(win)) {
            offenders.push(file.slice(repoRoot.length + 1) + ' @' + m.index);
          }
        }
      }
    }
    expect(checked, '一个 powershell 调用点都没扫到 —— 扫描规则该更新了').toBeGreaterThan(0);
    expect(offenders, '这些 powershell 调用点没带 cwd:产物会落在当前工作目录').toEqual([]);
  });

  it('全局把网关基址钉在本机 —— 存了平台凭据也不会去打生产端点', () => {
    // HTTP 类网关平台的默认基址是生产端点(Slack/Discord/飞书/企业微信的官方 API)。
    // 测试里存了凭据 → 适配器注册 → 网关每 2 秒轮询 → 每次跑测试都真的在问 Slack。
    const setup = readFileSync(join(repoRoot, 'tests', 'setup', 'isolate-data-dir.ts'), 'utf8');
    expect(setup).toContain('HERMES_GATEWAY_BASE_URL');
    // core 注册适配器时必须把这个基址传下去(否则钉了也没用)
    const core = readFileSync(join(repoRoot, 'packages', 'core', 'src', 'index.ts'), 'utf8');
    expect(core).toContain('HERMES_GATEWAY_BASE_URL');
  });
});
