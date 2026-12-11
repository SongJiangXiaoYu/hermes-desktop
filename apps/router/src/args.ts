/**
 * 命令行参数解析。
 *
 * 两种写法都认:
 *   --name=value
 *   --name value
 *
 * 认不出来的 --xxx 一律报错退出。静默忽略等于把 --quota 1 当成默认额度:
 * 操作者以为给测试者限了 1 美元,实际发出去 5 美元。
 */

export interface RouterArgs {
  db?: string;
  label?: string;
  quota?: string;
  port?: string;
  host?: string;
  /**
   * 计费模式:'local'(用户自己的 key)/ 'hosted'(运营方出上游钱)。
   *
   * 取值由 parseBillingMode 校验 —— 写错的一律报错,不默默落到默认值上。
   */
  billingMode?: string;
  /**
   * 握手模式:stdout 首行打印一行 JSON 握手(端口 + 令牌 + 账本路径)。
   *
   * 给「宿主进程内嵌调度服务」用 —— 宿主读首行就拿到端口与令牌,
   * 不用人复制粘贴,也不用再开一个命令去签令牌。
   */
  handshake?: boolean;
}

export type ParseResult =
  | { ok: true; args: RouterArgs }
  | { ok: false; error: string };

const KNOWN_FLAGS: readonly string[] = [
  'db', 'label', 'quota', 'port', 'host', 'handshake', 'billing-mode'
];

/** 开关型参数:自己带布尔值,不跟下一个词。 */
const BOOLEAN_FLAGS: readonly string[] = ['handshake'];

function assign(out: RouterArgs, name: string, value: string): void {
  if (name === 'db') out.db = value;
  else if (name === 'label') out.label = value;
  else if (name === 'quota') out.quota = value;
  else if (name === 'port') out.port = value;
  else if (name === 'host') out.host = value;
  else if (name === 'billing-mode') out.billingMode = value;
}

function assignBoolean(out: RouterArgs, name: string, value: boolean): void {
  if (name === 'handshake') out.handshake = value;
}

/** 解析 argv(不含命令名)。认不出来的参数一律报错,不静默忽略。 */
export function parseArgs(argv: string[]): ParseResult {
  const out: RouterArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    if (!KNOWN_FLAGS.includes(name)) {
      return { ok: false, error: '无法识别的参数: --' + name };
    }
    // 开关型参数:自己带布尔值,不跟下一个词。
    if (BOOLEAN_FLAGS.includes(name)) {
      if (eq < 0) {
        assignBoolean(out, name, true);
        continue;
      }
      const raw = token.slice(eq + 1).trim().toLowerCase();
      if (raw === 'true') assignBoolean(out, name, true);
      else if (raw === 'false') assignBoolean(out, name, false);
      else {
        return { ok: false, error: '参数 --' + name + ' 只接受 true 或 false,当前是: ' + raw };
      }
      continue;
    }
    if (eq >= 0) {
      assign(out, name, token.slice(eq + 1));
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      return { ok: false, error: '参数 --' + name + ' 缺少取值' };
    }
    assign(out, name, value);
    i++;
  }
  return { ok: true, args: out };
}

export type QuotaResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

/** 额度必须是非负数字;NaN、负数、空串都报错,别把坏值塞进账本。 */
export function parseQuota(raw: string | undefined): QuotaResult {
  if (raw === undefined) return { ok: true, value: 5 };
  // 空串(以及只有空格的串)会被 Number('') 变成 0 —— 不拦的话 --quota= 会
  // 静默建一个 0 美元账号,操作者以为限额没生效,其实额度已经是 0 了。
  if (raw.trim() === '') {
    return { ok: false, error: '--quota 必须是非负数字,当前是: ' + raw };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: '--quota 必须是非负数字,当前是: ' + raw };
  }
  return { ok: true, value: n };
}
