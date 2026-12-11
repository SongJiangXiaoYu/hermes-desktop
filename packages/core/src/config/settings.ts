import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { newUid, normalizeUid } from '@hermes/router-core';
import { dataDir } from './paths.js';

/**
 * 应用级设置(非机密)。
 *
 * 机密走 credentials.enc(DPAPI 加密),这里只放明文即可 —— 但仍然是
 * 用户数据,同样落在数据目录里,卸载保留策略对它一视同仁。
 */
export interface AppSettings {
  /** 默认 provider id */
  defaultProvider: string;
  /** 默认模型 */
  defaultModel: string;
  /** 熔断后的备用 provider id,空串表示不设 */
  fallbackProvider: string;
  /** 会话默认是否宽松(YOLO)模式 */
  safeMode: boolean;
  /** 界面字号缩放,1 = 100% */
  fontScale: number;
  /** 主题:跟随系统 / 深色 / 浅色 */
  theme: 'system' | 'dark' | 'light';
  /** 工作目录根 */
  workspaceRoot: string;
  /** 危险档命令的预授权白名单(仍会逐次确认,这里只是提前放行) */
  dangerousAllowlist: string[];
  /** 被关掉的内置工具名 */
  disabledTools: string[];
  /** 发布者公钥(PEM):验证更新清单的签名 */
  updatePublicKey: string;
  /** 卸载时保留什么:全留 / 只留凭据 / 全删 */
  uninstallMode: 'keep' | 'keep-credentials' | 'clean';
  /** 技能市场索引地址:留空 = 不启用市场 */
  skillMarketUrl: string;
  /** 技能市场受信公钥(PEM 列表) */
  skillTrustedKeys: string[];
  /** 辅助模型 · 上下文摘要:provider(留空 = 不用辅助模型) */
  auxSummaryProvider: string;
  /** 辅助模型 · 上下文摘要:模型 id */
  auxSummaryModel: string;
  /** 辅助模型 · 会话标题:provider(留空 = 不用辅助模型) */
  auxTitleProvider: string;
  /** 辅助模型 · 会话标题:模型 id */
  auxTitleModel: string;
  /** 辅助模型 · 技能自生成:provider(留空 = 不用辅助模型) */
  auxSkillProvider: string;
  /** 辅助模型 · 技能自生成:模型 id */
  auxSkillModel: string;
  /** 单次模型请求超时(毫秒);0 = 用默认值 */
  requestTimeoutMs: number;
  /** 模型失败后的重试次数 */
  modelRetryCount: number;
  /** 连续失败多少次熔断该 provider */
  circuitBreakerThreshold: number;
  /** 对话背景图:数据目录里的文件名,空串 = 用默认背景 */
  backgroundImage: string;
  /** 背景图的调整方式:自动(按图片亮度/繁简算) / 手动 */
  backgroundAdjust: 'auto' | 'manual';
  /** 手动模糊度(px),只在手动模式下生效 */
  backgroundBlur: number;
  /** 手动遮罩浓度(0~1),只在手动模式下生效 */
  backgroundScrim: number;
  /** 选图时测得的平均亮度(0~1) */
  backgroundLuma: number;
  /** 选图时测得的繁简度(0~1) */
  backgroundContrast: number;
  /** 用户显示名(用户中心 / 头像 / 问候语);空串 = 未设置 */
  userName: string;
  /** 用户头像文件名(存在数据目录 appearance/ 下);空串 = 未设置 */
  avatarImage: string;
  /** 是否已注册本地账户(设置了口令)。未注册时无需登录,向后兼容 */
  accountRegistered: boolean;
  /** 账户口令的 salt(hex),与 passwordHash 配套 */
  accountSalt: string;
  /** 账户口令 scrypt 摘要(hex) */
  accountPasswordHash: string;
  /** 是否已走过首启向导;false 且没配任何模型时首启弹向导 */
  onboarded: boolean;
  /** 权限角色:安全优先 / 标准助手 / 开发者 */
  permissionRole: 'careful' | 'standard' | 'developer';
  /** 是否做答案验收(关掉就一律不验:一次验收是一次真实的上游调用) */
  verificationEnabled: boolean;
  /**
   * 是否做输出安全审核(Core 层的本地规则检查)。
   *
   * 关掉 = **不检查、不发事件**:界面上不许再显示「通过」——
   * 没检查过的东西不能说它通过了。
   */
  outputSafetyEnabled: boolean;
  /**
   * 终端用户的 UID —— 平台侧按用户对账的唯一凭据。
   *
   * 空串 = 用本机生成的:第一次发请求前生成一个,存回这里,之后一直复用。
   * 用户端可以覆盖(填了就用填的)—— 平台按这个值对账。
   */
  uid: string;
  /**
   * 充值入口(链接)—— 额度用完时给用户一个**能点的下一步**。
   *
   * 空串 = 没设:那时界面说「请在客户端充值后重试」。
   *
   * 为什么放在设置里:调度服务不知道每个用户的充值页在哪(那是平台侧的事),
   * 客户端知道 —— 所以这个值由客户端填,界面照着显示。
   */
  rechargeUrl: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  defaultProvider: 'minimax',
  defaultModel: 'MiniMax-M3.1-Flash',
  fallbackProvider: '',
  safeMode: true,
  fontScale: 1,
  theme: 'dark',
  workspaceRoot: '',
  dangerousAllowlist: [],
  disabledTools: [],
  updatePublicKey: '',
  uninstallMode: 'keep',
  skillMarketUrl: '',
  skillTrustedKeys: [],
  auxSummaryProvider: '',
  auxSummaryModel: '',
  auxTitleProvider: '',
  auxTitleModel: '',
  auxSkillProvider: '',
  auxSkillModel: '',
  requestTimeoutMs: 0,
  modelRetryCount: 0,
  circuitBreakerThreshold: 0,
  backgroundImage: '',
  backgroundAdjust: 'auto',
  backgroundBlur: 3,
  backgroundScrim: 0.28,
  backgroundLuma: 0,
  backgroundContrast: 0,
  userName: '',
  avatarImage: '',
  accountRegistered: false,
  accountSalt: '',
  accountPasswordHash: '',
  onboarded: false,
  permissionRole: 'standard',
  verificationEnabled: true,
  outputSafetyEnabled: true,
  uid: '',
  rechargeUrl: ''
};

const FILE = 'settings.json';

/** 把任意输入收进合法范围,避免坏文件把界面搞崩 */
export function normalizeSettings(raw: unknown): AppSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number, dflt: number): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, n));
  };
  const str = (v: unknown, dflt: string): string =>
    typeof v === 'string' ? v.trim() : dflt;
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const theme = o['theme'];
  const uninstallMode = o['uninstallMode'];
  return {
    defaultProvider: str(o['defaultProvider'], DEFAULT_SETTINGS.defaultProvider),
    defaultModel: str(o['defaultModel'], DEFAULT_SETTINGS.defaultModel),
    fallbackProvider: str(o['fallbackProvider'], DEFAULT_SETTINGS.fallbackProvider),
    safeMode: typeof o['safeMode'] === 'boolean' ? o['safeMode'] : DEFAULT_SETTINGS.safeMode,
    fontScale: num(o['fontScale'], 0.85, 1.3, DEFAULT_SETTINGS.fontScale),
    theme: theme === 'light' || theme === 'dark' || theme === 'system'
      ? theme
      : DEFAULT_SETTINGS.theme,
    workspaceRoot: str(o['workspaceRoot'], DEFAULT_SETTINGS.workspaceRoot),
    dangerousAllowlist: arr(o['dangerousAllowlist']),
    disabledTools: arr(o['disabledTools']),
    updatePublicKey: str(o['updatePublicKey'], DEFAULT_SETTINGS.updatePublicKey),
    uninstallMode:
      uninstallMode === 'clean' || uninstallMode === 'keep-credentials'
        ? uninstallMode
        : DEFAULT_SETTINGS.uninstallMode,
    skillMarketUrl: str(o['skillMarketUrl'], DEFAULT_SETTINGS.skillMarketUrl),
    // 公钥列表:过滤掉空串,免得贴了一半的 PEM 也算一把钥匙
    skillTrustedKeys: arr(o['skillTrustedKeys']).filter((k) => k.trim().length > 0),
    auxSummaryProvider: str(o['auxSummaryProvider'], DEFAULT_SETTINGS.auxSummaryProvider),
    auxSummaryModel: str(o['auxSummaryModel'], DEFAULT_SETTINGS.auxSummaryModel),
    auxTitleProvider: str(o['auxTitleProvider'], DEFAULT_SETTINGS.auxTitleProvider),
    auxTitleModel: str(o['auxTitleModel'], DEFAULT_SETTINGS.auxTitleModel),
    auxSkillProvider: str(o['auxSkillProvider'], DEFAULT_SETTINGS.auxSkillProvider),
    auxSkillModel: str(o['auxSkillModel'], DEFAULT_SETTINGS.auxSkillModel),
    // 0 = 用默认值(默认值的真源在 params.ts)
    requestTimeoutMs: num(o['requestTimeoutMs'], 0, 600_000, DEFAULT_SETTINGS.requestTimeoutMs),
    modelRetryCount: num(o['modelRetryCount'], 0, 10, DEFAULT_SETTINGS.modelRetryCount),
    circuitBreakerThreshold: num(o['circuitBreakerThreshold'], 0, 100, DEFAULT_SETTINGS.circuitBreakerThreshold),
    // 背景图只记文件名(存在数据目录里),不记绝对路径 —— 换机搬家后还能用
    backgroundImage: str(o['backgroundImage'], DEFAULT_SETTINGS.backgroundImage),
    backgroundAdjust: o['backgroundAdjust'] === 'manual' ? 'manual' : 'auto',
    backgroundBlur: num(o['backgroundBlur'], 0, 24, DEFAULT_SETTINGS.backgroundBlur),
    backgroundScrim: num(o['backgroundScrim'], 0, 1, DEFAULT_SETTINGS.backgroundScrim),
    backgroundLuma: num(o['backgroundLuma'], 0, 1, DEFAULT_SETTINGS.backgroundLuma),
    backgroundContrast: num(o['backgroundContrast'], 0, 1, DEFAULT_SETTINGS.backgroundContrast),
    userName: str(o['userName'], DEFAULT_SETTINGS.userName).slice(0, 40),
    avatarImage: str(o['avatarImage'], DEFAULT_SETTINGS.avatarImage),
    accountRegistered: typeof o['accountRegistered'] === 'boolean'
      ? o['accountRegistered'] : DEFAULT_SETTINGS.accountRegistered,
    accountSalt: str(o['accountSalt'], DEFAULT_SETTINGS.accountSalt),
    accountPasswordHash: str(o['accountPasswordHash'], DEFAULT_SETTINGS.accountPasswordHash),
    onboarded: typeof o['onboarded'] === 'boolean' ? o['onboarded'] : DEFAULT_SETTINGS.onboarded,
    permissionRole:
      o['permissionRole'] === 'careful' || o['permissionRole'] === 'developer'
        ? o['permissionRole']
        : DEFAULT_SETTINGS.permissionRole,
    // 关掉验收的用户显式优先:一律不验(省掉那一次真实的上游调用)
    verificationEnabled: typeof o['verificationEnabled'] === 'boolean'
      ? o['verificationEnabled']
      : DEFAULT_SETTINGS.verificationEnabled,
    // 输出检查同理:关掉就不检查、不发事件(界面不许显示「通过」)
    outputSafetyEnabled: typeof o['outputSafetyEnabled'] === 'boolean'
      ? o['outputSafetyEnabled']
      : DEFAULT_SETTINGS.outputSafetyEnabled,
    // UID 按字符串处理(去空白)。合法性由 normalizeUid 判 —— 非法的一律当空串,
    // 不在这里悄悄改写用户填的值。
    uid: str(o['uid'], DEFAULT_SETTINGS.uid),
    // 充值入口:空串 = 没设(界面会说「请在客户端充值后重试」)。
    rechargeUrl: str(o['rechargeUrl'], DEFAULT_SETTINGS.rechargeUrl)
  };
}

/**
 * 把卸载策略写到**安装目录**下,卸载器从 $INSTDIR 读。
 *
 * 两行:第 1 行模式,第 2 行数据目录路径。
 * 写安装目录而不是数据目录,是为了让卸载器知道"删哪" ——
 * 数据目录将来搬了家,卸载依然跟着走。
 */
export function writeUninstallMode(
  mode: AppSettings['uninstallMode'],
  installDir: string | undefined,
  dataDir: string
): void {
  if (!installDir) return;
  try {
    mkdirSync(installDir, { recursive: true });
    writeFileSync(
      join(installDir, 'uninstall-mode.ini'),
      '[uninstall]\r\n' +
      'mode=' + mode + '\r\n' +
      'path=' + dataDir.replace(/[;\r\n]/g, '') + '\r\n',
      'utf8'
    );
  } catch {
    // 写不出去不影响主流程(卸载就退回"全部保留")
  }
}

export class SettingsStore {
  private cache: AppSettings | null = null;

  constructor(private readonly dir: string = dataDir()) {}

  private filePath(): string {
    return join(this.dir, FILE);
  }

  get(): AppSettings {
    if (this.cache) return this.cache;
    const p = this.filePath();
    if (!existsSync(p)) {
      this.cache = { ...DEFAULT_SETTINGS };
      return this.cache;
    }
    try {
      this.cache = normalizeSettings(JSON.parse(readFileSync(p, 'utf8')));
    } catch {
      // 坏文件当默认值,不阻塞启动
      this.cache = { ...DEFAULT_SETTINGS };
    }
    return this.cache;
  }

  /** 局部更新并落盘 */
  update(patch: Partial<AppSettings>): AppSettings {
    const next = normalizeSettings({ ...this.get(), ...patch });
    this.cache = next;
    try {
      mkdirSync(dirname(this.filePath()), { recursive: true });
      writeFileSync(this.filePath(), JSON.stringify(next, null, 2), 'utf8');
    } catch {
      // 写不出去不阻塞
    }
    return next;
  }
}

/**
 * 取这一台机器的 UID(平台侧按用户对账的凭据)。
 *
 * 口径只有两条:
 *   · 设置里有一个**合法的** → 用它(用户端可以覆盖:平台按这个值对账);
 *   · 没有,或者填的**不合法**(超长、带控制字符)→ **替换成本机自动生成的那个**:
 *     生成本机 UID **存回设置并覆盖用户填的那一份**(**只生成一次**,之后一直复用)。
 *
 * 「填了不合法 → 被替换」是刻意的:用户填的那个不能用,但那一跳
 * **照样要带 UID** —— 不带的话这一跳在账本里 uid='',按用户对账就归不了户,
 * 平台侧会漏掉这一笔。**用户填的那份不保留**(会被覆盖):设置页与接入指南都写明了
 * 这一条 —— 后果要说在明处,不能让人以为自己的输入还在。
 *
 * 没有设置对象(老配置/测试)→ 空串:那一跳就不带 UID 头。
 */
export function resolveUid(settings?: SettingsStore): string {
  if (!settings) return '';
  const stored = normalizeUid(settings.get().uid);
  if (stored) return stored;
  // 空 或者 填了但非法 → 替换成本机自动生成的那个:生成本机 UID 存回设置(覆盖用户填的那份)。
  const uid = newUid();
  settings.update({ uid });
  return uid;
}
