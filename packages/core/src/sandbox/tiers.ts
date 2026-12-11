/**
 * 权限分类器 —— 规格 v0.2 §3.3.2 的唯一真源。
 *
 * 判定顺序(先命中者生效):
 *   1. 工具自声明档位(TOOL_DEFAULT_TIERS)
 *   2. 参数级升档(命中危险模式 → dangerous)
 *   3. 参数级降档(明确的只读子集 → safe)
 *
 * YOLO(会话级放行)只影响 ask 档,dangerous 永不被批量放行 ——
 * 这条约束在**内核逻辑层**强制,UI 只是把同样的规则显示出来。
 */

import { homedir } from 'node:os';

export type ToolTier = 'safe' | 'ask' | 'dangerous';

/** 会话级权限级别(参考 MiniMax Code 的三档):主动询问 / 智能授权 / 始终授权 */
export type PermissionLevel = 'ask' | 'smart' | 'allow';

export type TierRule = 'declaration' | 'escalate' | 'downgrade' | 'unknown' | 'yolo';

export interface TierVerdict {
  tier: ToolTier;
  /** 人类可读理由,UI 直接展示 */
  reason: string;
  /** 命中的规则 */
  rule: TierRule;
}

/** 工具自声明档位表(唯一真源) */
export const TOOL_DEFAULT_TIERS: Readonly<Record<string, ToolTier>> = Object.freeze({
  read_file: 'safe',
  list_dir: 'safe',
  glob: 'safe',
  grep: 'safe',
  web_fetch: 'safe',
  web_search: 'safe',
  browser_navigate: 'safe',
  browser_screenshot: 'safe',
  browser_click: 'safe',
  browser_fill: 'safe',
  browser_type: 'safe',
  read_mcp_tool: 'safe',
  remember: 'safe',
  recall: 'safe',
  write_file: 'ask',
  edit_file: 'ask',
  shell: 'ask',
  write_mcp_tool: 'ask',
  http_request: 'ask'
});

/**
 * 危险命令模式:命中即 dangerous。
 *
 * 这里的正则故意放宽 —— 宁可误报也不能漏过:
 * - rm 的 -r/-f 分开写、--recursive/--force 长选项、-rf/-fr/-r -f 都要认
 * - rd / rmdir 的 /s(rd 是 rmdir 的缩写,老版本漏了)
 * - del 的 /s 与 /f 任意顺序
 */
export const DANGEROUS_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = Object.freeze([
  // rm 递归 + 强制(-r 与 -f 无论合并/分开/长选项)
  ['rm -rf', /\brm\b[^\n]*?(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b/],
  ['rm -r -f', /\brm\b[^\n]*?-[a-zA-Z]*r\b[^\n]*?-[a-zA-Z]*f\b|\brm\b[^\n]*?-[a-zA-Z]*f\b[^\n]*?-[a-zA-Z]*r\b/],
  ['rm --recursive --force', /\brm\b[^\n]*?--recursive\b[^\n]*?--force\b|\brm\b[^\n]*?--force\b[^\n]*?--recursive\b/],
  ['rm 递归删除', /\brm\b[^\n]*?(?:-[a-zA-Z]*r\b|--recursive\b)/],
  // rd / rmdir 递归(rd 是 rmdir 缩写,必须单独列出)
  ['rd /s', /\brd\s+\/s\b/i],
  ['rmdir /s', /\brmdir\s+\/s\b/i],
  // del 递归删除(/s 与 /f 任意顺序、任意组合)
  ['del /s', /\bdel\b[^\n]*?\/s\b/i],
  ['del /f', /\bdel\b[^\n]*?\/f\b[^\n]*?\/s\b|\bdel\b[^\n]*?\/s\b[^\n]*?\/f\b/i],
  ['Remove-Item -Recurse', /\bremove-item\b[^\n|;]*-recurse/i],
  ['reg add/delete', /\breg\s+(add|delete)\b/i],
  ['format', /\bformat\s+[a-z]:/i],
  ['diskpart', /\bdiskpart\b/i],
  ['mkfs', /\bmkfs(\.\w+)?\b/i],
  ['shutdown', /\bshutdown\b/i],
  ['schtasks /create', /\bschtasks\b[^\n]*\/create\b/i],
  ['Invoke-Expression', /\binvoke-expression\b|\biex\b/i],
  ['curl | sh', /\bcurl\b[^\n]*\|\s*(sh|bash)\b/i],
  ['wget | bash', /\bwget\b[^\n]*\|\s*(sh|bash)\b/i],
  ['通配符递归删除', /\brm\b[^\n]*\*\.[a-z0-9]+[^\n]*-[a-zA-Z]*r/i]
]);

/**
 * 语义级判定:这条命令是不是"递归/强制删除"。
 *
 * 用 token 解析而不是正则拼凑 —— 正则漏过 `rd /s /q`、`rm -r -f` 这类
 * 等价写法后,yolo 会把它们当普通 ask 档放行,变成零确认删除。
 * 命中即强制 dangerous,且 yolo 对其无效(见 classify)。
 */
export function isRecursiveDelete(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  // 切出第一个可执行名(bash -c "..." 也取内层)
  const chain = cmd.split(/[;&|`]|&&|\|\|/);
  for (const seg of chain) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    // 跳过前导 env 赋值 / sudo / 修饰符
    let i = 0;
    while (i < tokens.length && /^(sudo|env|command|nohup|time)$/.test(tokens[i]!)) i++;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
    const name = (tokens[i] ?? '').toLowerCase();
    if (!name) continue;
    const args = tokens.slice(i + 1).map((t) => t.toLowerCase());
    const joined = args.join(' ');

    // rm:出现 -r/--recursive 且出现 -f/--force → 危险;单独 -r 也是递归删除
    if (name === 'rm') {
      const hasRec = args.some((a) => /^-[a-z]*r/.test(a) || a === '--recursive');
      const hasForce = args.some((a) => /^-[a-z]*f/.test(a) || a === '--force');
      if (hasRec && hasForce) return true;
      if (hasRec) return true;
    }
    // rd / rmdir:/s 即递归
    if (name === 'rd' || name === 'rmdir') {
      if (args.some((a) => a === '/s' || a === '-s')) return true;
    }
    // del:/s 即递归(常与 /f /q 连用)
    if (name === 'del' || name === 'erase') {
      if (args.some((a) => a === '/s' || a === '-s')) return true;
    }
    // PowerShell Remove-Item / rm -r 别名
    if (name === 'remove-item' || name === 'ri' || name === 'rm' ) {
      if (/(^|\s)-(recurse|rec)(\s|$)/i.test(' ' + joined)) return true;
    }
  }
  return false;
}

/** 明确的只读命令白名单:从 ask 降为 safe */
const SAFE_SHELL_COMMAND =
  /^(ls|dir|cat|type|pwd|echo|whoami|hostname|clear|date|find|rg|grep|wc|head|tail|ping|nslookup|tracert)\b|^\s*git\s+(status|log|diff|show|branch)\b|^\s*(node|npm|python)\s+--version\b/i;

/** 能把命令串起来的元字符:出现它们就不是"一条命令"了 */
const SHELL_CHAIN = /[;&|`]|\|\||&&|\$\(|\r?\n/;

/** 输出重定向:也是写操作,不能当成只读命令 */
const SHELL_REDIRECT = />/;

/** 命令里引用了绝对路径(盘符、UNC、Unix 根、家目录)。
 *  盘符后有没有斜杠都算 —— `C:Windows\win.ini` 这种盘符相对路径也要拦。
 *  用 (?<![0-9A-Za-z]) 避免把时间 `12:30` 之类误判成盘符。 */
const ABSOLUTE_PATH =
  /(^|[\s"'`=])([a-zA-Z]:[\\/]|\\\\|~|\/)|(?<![0-9A-Za-z])[A-Za-z]:[\\/A-Za-z0-9_.-]/;

/** 环境变量引用(%TEMP% / $HOME / $env:TEMP):运行时才展开成绝对路径 */
const ENV_REF = /%[A-Za-z_][A-Za-z0-9_]*%|\$[A-Za-z_][A-Za-z0-9_]*|\$env:[A-Za-z_][A-Za-z0-9_]*/i;

/** 路径里带上级引用 */
const PARENT_REF = /\.\.[\\/]/;

/** find 的破坏性子选项 */
const FIND_DESTRUCTIVE = /\s-(delete|exec|execdir|ok|fprint|fprintf|fls)\b/i;

/** 删除类动词 */
const DELETE_VERB = /\b(rm|rmdir|del|erase|remove-item|unlink)\b/i;

/** 系统目录:写入即 dangerous */
const SYSTEM_DIRS = [
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\System32',
  'C:\\Users\\Public',
  'C:\\Boot'
];

/** 启动项:写入即 dangerous */
const STARTUP_MARKERS = [
  '\\startup\\',
  '\\start menu\\programs\\startup',
  '\\currentversion\\run',
  '\\currentversion\\runonce'
];

/** 浏览器提交类目标关键词:命中即从 safe 升为 ask */
const BROWSER_SENSITIVE =
  /(支付|付款|下单|购买|结算|提交订单|登录|登陆|发布|发表|publish|pay|checkout|purchase|login|sign\s?in|submit)/i;

function normalizePath(p: string): string {
  return p.replace(/\//g, '\\').toLowerCase();
}

/** 命中危险命令模式,返回模式名;没命中返回 null */
export function isDangerousCommand(command: string): string | null {
  for (const [name, re] of DANGEROUS_PATTERNS) {
    if (re.test(command)) return name;
  }
  // 语义级递归/强制删除兜底(rd /s /q、rm -r -f 这类等价写法)
  if (isRecursiveDelete(command)) return '递归/强制删除';
  // 删除用户主目录 / 系统目录下的内容
  if (DELETE_VERB.test(command)) {
    const norm = normalizePath(command);
    if (norm.includes(normalizePath(homedir()))) return '用户主目录';
    for (const d of SYSTEM_DIRS) {
      if (norm.includes(normalizePath(d))) return '系统目录';
    }
  }
  return null;
}

/**
 * 这条命令是不是"一条老老实实的只读命令"。
 *
 * 降档到 safe 意味着**不弹窗直接执行**,所以判得必须严:
 * - 不能用元字符再起一条命令(ls; rm -rf / 也是以 ls 开头)
 * - 不能引用工作目录之外的路径(绝对路径、~、上级目录)
 * - find 不能带 -delete / -exec 这类破坏性子选项
 * 少一条,沙箱就会被绕过去:只读命令能读工作目录外的文件。
 */
export function isReadOnlyShellCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  if (SHELL_CHAIN.test(cmd)) return false;
  if (SHELL_REDIRECT.test(cmd)) return false;
  if (ABSOLUTE_PATH.test(cmd)) return false;
  if (ENV_REF.test(cmd)) return false;
  if (PARENT_REF.test(cmd)) return false;
  if (/\bfind\b/i.test(cmd) && FIND_DESTRUCTIVE.test(cmd)) return false;
  return SAFE_SHELL_COMMAND.test(cmd);
}

/** 目标路径是否落在系统目录或启动项 */
export function isProtectedPath(target: string): string | null {
  const norm = normalizePath(target);
  for (const d of SYSTEM_DIRS) {
    if (norm.includes(normalizePath(d))) return '系统目录';
  }
  for (const m of STARTUP_MARKERS) {
    if (norm.includes(m)) return '启动项';
  }
  return null;
}

/** 从参数里挑出可能带目标的字段 */
function targetText(args: Record<string, unknown>): string {
  const keys = ['path', 'target', 'url', 'text', 'label', 'selector', 'query', 'value', 'title'];
  const parts: string[] = [];
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string') parts.push(v);
  }
  return parts.join(' ');
}

export interface ClassifyInput {
  toolId: string;
  args?: Record<string, unknown>;
  /** 会话级 YOLO:只放行 ask 档(等价 level='allow',保留向后兼容) */
  yolo?: boolean;
  /** 会话级权限级别:ask 连只读也问 / smart 只读自动放行(默认) / allow 需确认的也自动放行 */
  level?: PermissionLevel;
  /** 外部工具(MCP 等)自己声明的档位;不在内置档位表里的工具才用得上 */
  declaredTiers?: Record<string, ToolTier>;
}

export function classify(input: ClassifyInput): TierVerdict {
  const args = input.args ?? {};
  const declared = TOOL_DEFAULT_TIERS[input.toolId] ?? input.declaredTiers?.[input.toolId];
  const level: PermissionLevel = input.level ?? (input.yolo ? 'allow' : 'smart');

  // 1) 工具自声明档位
  let tier: ToolTier = declared ?? 'ask';
  let rule: TierRule = declared ? 'declaration' : 'unknown';
  let reason = declared
    ? '工具 ' + input.toolId + ' 自声明档位为 ' + tier
    : '未知工具,保守按 ask 处理';

  // 2) 参数级升档
  if (input.toolId === 'shell') {
    const command = String(args['command'] ?? '');
    const hit = isDangerousCommand(command);
    if (hit) {
      return {
        tier: 'dangerous',
        reason: '命令命中危险模式「' + hit + '」',
        rule: 'escalate'
      };
    }
    // 重定向写文件:echo x > C:\\Windows\\... 也是往系统目录写
    const redir = />>?\s*("([^"]+)"|'([^']+)'|(\S+))/.exec(command);
    if (redir) {
      const target = redir[2] ?? redir[3] ?? redir[4] ?? '';
      const ph = isProtectedPath(target);
      if (ph) {
        return {
          tier: 'dangerous',
          reason: '命令把输出写进' + ph + '目标:' + target,
          rule: 'escalate'
        };
      }
    }
  }
  if (input.toolId === 'write_file' || input.toolId === 'edit_file') {
    const hit = isProtectedPath(String(args['path'] ?? ''));
    if (hit) {
      return {
        tier: 'dangerous',
        reason: '目标位于' + hit + ',属于不可逆或系统级变更',
        rule: 'escalate'
      };
    }
  }
  if (input.toolId.startsWith('browser_') && BROWSER_SENSITIVE.test(targetText(args))) {
    // 升到 ask,但不提前 return —— 会话级 YOLO 对 ask 档是放行的(规格 §3.3.2)
    tier = 'ask';
    rule = 'escalate';
    reason = '目标疑似支付/登录/发布类操作,需确认';
  }

  // 3) 参数级降档
  if (tier === 'ask' && input.toolId === 'shell') {
    const command = String(args['command'] ?? '').trim();
    // 递归/强制删除永不降档 —— 即便上面的模式漏判,也不许走"只读"或 yolo 通道
    if (!isRecursiveDelete(command) && isReadOnlyShellCommand(command)) {
      tier = 'safe';
      rule = 'downgrade';
      reason = '命令为明确的只读操作';
    }
  }

  // 权限级别:ask 连只读也要问;allow 把需确认的也放行(递归删除除外)
  if (level === 'ask' && tier === 'safe') {
    tier = 'ask';
    rule = 'escalate';
    reason = '权限级别为「主动询问」,只读操作也需确认';
  }
  if (level === 'allow' && tier === 'ask') {
    const cmd = input.toolId === 'shell' ? String(args['command'] ?? '') : '';
    if (!cmd || !isRecursiveDelete(cmd)) {
      tier = 'safe';
      rule = 'yolo';
      reason = '权限级别为「始终授权」,需确认的操作自动放行';
    }
  }

  return { tier, reason, rule };
}

/** UI 只读接口:档位说明,避免 UI 与内核各写一份规则 */
export function describeTiers(): Array<{ tier: ToolTier; label: string; behavior: string }> {
  return [
    { tier: 'safe', label: '安全', behavior: '自动执行。只读、无外部副作用。' },
    { tier: 'ask', label: '需确认', behavior: '弹窗确认。有外部副作用但可逆或影响局部。' },
    { tier: 'dangerous', label: '危险', behavior: '确认 + 显式警告。不可逆或影响系统级,永不被批量放行。' }
  ];
}
