/**
 * 设置页与首启向导共用的测试夹具。
 *
 * 单独放一处:AppSettings 的字段一直在长,两个文件各抄一份,迟早有一份漏字段
 * (漏了就是「类型说缺一个,运行时却是 undefined」这种坑)。
 */
import type { AppSettings, ToolRow } from '@hermes/ui/components/settingsModel';

/** 一份完整的设置 —— 字段全填,少一个字段就编译不过。 */
export const SETTINGS: AppSettings = {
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
  onboarded: false,
  permissionRole: 'standard',
  verificationEnabled: true,
  outputSafetyEnabled: true,
  uid: '',
  rechargeUrl: ''
};

export const TOOLS: ToolRow[] = [
  { name: 'read_file', description: '读文件', tier: 'safe', enabled: true },
  { name: 'shell', description: '执行命令', tier: 'ask', enabled: false }
];

export const MODEL_OPTIONS = [
  { id: 'minimax', label: 'MiniMax', models: ['MiniMax-M3.1-Flash'] }
];

export const PATHS = {
  dataDir: 'C:\\Users\\test\\AppData\\Local\\HermesCore',
  skillsDir: 'C:\\skills',
  notesDir: 'C:\\notes',
  workspaceRoot: 'C:\\Users\\test\\workspace'
};
