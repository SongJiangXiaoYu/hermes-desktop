import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform as osPlatform, arch as osArch, release as osRelease } from 'node:os';

/**
 * 环境检测 —— 决定 Agent 开箱能不能用。
 *
 * 用户拿到应用,系统里不一定装了 node / python / git / 浏览器内核,
 * 而很多 Agent 能力(跑脚本、浏览器自动化、克隆代码)都依赖它们。
 * 与其默认它们存在,不如这里探出来,界面如实告诉用户缺什么、怎么补。
 *
 * 参考 Kimi / MiniMax Code / DeepSeek / WorkBuddy 的做法:
 * 启动时给一份"环境就绪度"清单,缺的给安装指引,而不是等用到时报错。
 */

export interface EnvToolResult {
  /** 工具 id(node / python / git / chromium) */
  id: string;
  /** 显示名 */
  label: string;
  /** 是否可用 */
  available: boolean;
  /** 版本号(可用时) */
  version?: string;
  /** 安装路径或来源(可用时) */
  source?: string;
  /** 缺了什么 / 怎么补(不可用时) */
  hint?: string;
  /** Agent 里哪些能力依赖它 */
  usedBy: string;
  /** 必需等级:core = 缺了基本不能用;optional = 缺了部分功能不可用 */
  severity: 'core' | 'optional';
}

export interface EnvironmentReport {
  os: { platform: string; arch: string; release: string };
  /** Agent 自带运行时(它就是 Node 跑的,一定有) */
  runtime: { name: string; version: string };
  tools: EnvToolResult[];
  /** 汇总:有多少项可用 */
  summary: { total: number; available: number };
  /** 浏览器内核是否可用(决定 browser_* 工具能不能用) */
  browserReady: boolean;
}

/** 跑一个版本探测命令,拿到第一行输出;超时/失败返回 null。 */
function probe(cmd: string, args: string[], timeoutMs = 4000): string | null {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return (out ?? '').trim().split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

/** 从探测输出里抠出版本号(x.y.z)。 */
function extractVersion(text: string | null): string | undefined {
  if (!text) return undefined;
  const m = /(\d+\.\d+(?:\.\d+)?)/.exec(text);
  return m?.[1];
}

/** 探测 python:Windows 上先试 py 启动器,再试 python,再试 python3。 */
function probePython(): { available: boolean; version?: string; source?: string } {
  const candidates = process.platform === 'win32'
    ? [['py', ['--version']], ['python', ['--version']], ['python3', ['--version']]]
    : [['python3', ['--version']], ['python', ['--version']]];
  for (const [cmd, args] of candidates as Array<[string, string[]]>) {
    const out = probe(cmd, args);
    if (out) {
      return { available: true, version: extractVersion(out), source: cmd };
    }
  }
  return { available: false };
}

/** 探测 playwright 的 Chromium 内核:看 %LOCALAPPDATA%\ms-playwright 下有没有装。 */
function probeChromium(): { available: boolean; version?: string; source?: string } {
  const dir = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'ms-playwright')
    : join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(dir)) return { available: false };
  try {
    const entries = readdirSync(dir).filter((d) => /^chromium[-_]/i.test(d));
    if (entries.length === 0) return { available: false };
    // 取最新的一个(chromium-1255 > chromium-1169)
    entries.sort();
    const latest = entries[entries.length - 1]!;
    const exe = join(dir, latest, process.platform === 'win32' ? 'chrome-win/chrome.exe' : 'chrome');
    const version = /^chromium[-_](\d+)/i.exec(latest)?.[1];
    return {
      available: existsSync(exe),
      version,
      source: join(dir, latest)
    };
  } catch {
    return { available: false };
  }
}

/** 汇总一次完整的环境检测。 */
export function detectEnvironment(): EnvironmentReport {
  const nodeOut = probe('node', ['--version']);
  const python = probePython();
  const gitOut = probe('git', ['--version']);
  const chromium = probeChromium();

  const tools: EnvToolResult[] = [
    {
      id: 'node',
      label: 'Node.js',
      available: Boolean(nodeOut),
      version: extractVersion(nodeOut),
      source: nodeOut ? 'node' : undefined,
      hint: nodeOut ? undefined : 'Agent 跑脚本/前端项目要它。去 nodejs.org 装 LTS 版。',
      usedBy: '运行 Node 脚本、npm 项目',
      severity: 'optional'
    },
    {
      id: 'python',
      label: 'Python',
      available: python.available,
      version: python.version,
      source: python.source,
      hint: python.available ? undefined : 'Agent 跑 Python 脚本/数据任务要它。去 python.org 装,装时勾选 Add to PATH。',
      usedBy: '运行 Python 脚本、数据分析',
      severity: 'optional'
    },
    {
      id: 'git',
      label: 'Git',
      available: Boolean(gitOut),
      version: extractVersion(gitOut),
      source: gitOut ? 'git' : undefined,
      hint: gitOut ? undefined : 'Agent 拉取/查看代码仓库要它。去 git-scm.com 装。',
      usedBy: '克隆代码、查看 git 状态',
      severity: 'optional'
    },
    {
      id: 'chromium',
      label: '浏览器内核 (Chromium)',
      available: chromium.available,
      version: chromium.version,
      source: chromium.source,
      hint: chromium.available ? undefined : '浏览器自动化(browser_*)要它。在终端跑 npx playwright install chromium(约 150 MB)。',
      usedBy: 'browser_* 浏览器自动化',
      severity: 'optional'
    }
  ];

  return {
    os: { platform: osPlatform(), arch: osArch(), release: osRelease() },
    runtime: { name: 'Node.js (Agent 运行时)', version: process.version.replace(/^v/, '') },
    tools,
    summary: {
      total: tools.length,
      available: tools.filter((t) => t.available).length
    },
    browserReady: chromium.available
  };
}
