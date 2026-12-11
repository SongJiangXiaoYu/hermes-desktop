import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dataDir } from '../config/paths.js';

export interface CredentialStore {
  get(providerId: string): string | undefined;
  set(providerId: string, apiKey: string): void;
  /** 批量写入:一次落盘、一次加密 */
  setMany(entries: Record<string, string>): void;
  /** 批量删除:一次落盘、一次加密 */
  removeMany(providerIds: string[]): void;
  remove(providerId: string): void;
  isEncrypted(): boolean;
}

interface CredentialFile {
  version: 1;
  encrypted: boolean;
  payload: string;
}

const FILE = 'credentials.enc';

// PowerShell 脚本:用双引号包裹字符串,避免嵌套引号冲突
// 注意:base64 走环境变量 HERMES_DPAPI_IN 传入,不用管道 ——
// PowerShell 的 $input 在 execFileSync 下取不到管道数据。
// 注意:ProtectedData 在 PowerShell 5.1 需先加载 System.Security 程序集
const PS_ENCRYPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$b = [Convert]::FromBase64String($env:HERMES_DPAPI_IN)',
  '$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($p))',
].join(';');

const PS_DECRYPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$b = [Convert]::FromBase64String($env:HERMES_DPAPI_IN)',
  '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($p))',
].join(';');

/**
 * @param payload  加密时传明文;解密时传 base64 密文
 * @param script    PS_ENCRYPT 或 PS_DECRYPT
 * @param isCipher  true 表示 payload 已是 base64,不再二次编码
 */
function dpapi(payload: string, script: string, isCipher = false): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const b64 = isCipher ? payload : Buffer.from(payload, 'utf8').toString('base64');
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        env: { ...process.env, HERMES_DPAPI_IN: b64 },
        // cwd 必须是临时目录:PowerShell 会把模块分析缓存写到 %LOCALAPPDATA% 下,
        // 而 %LOCALAPPDATA% 缺失时它就退化成一条**相对路径** ——
        // 于是产物落在当前工作目录里(那可能是用户的项目目录,甚至是仓库)。
        // 落在临时目录里才是安全的。
        cwd: tmpdir()
      }
    );
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * 文件型凭据存储。Windows 下用 DPAPI(CurrentUser)加密,
 * 密文落盘为 credentials.enc;其他平台退化为明文 JSON。
 */
export class FileCredentialStore implements CredentialStore {
  private cache: Record<string, string> | null = null;
  /** 凭据文件读不出来(被截断 / DPAPI 解不开)——这时绝不能覆盖写 */
  private corrupted = false;
  private readonly dir: string;

  /** @param dir 凭据文件所在目录;默认数据目录,测试可注入隔离目录 */
  constructor(dir: string = dataDir()) {
    this.dir = dir;
  }

  private filePath(): string {
    return join(this.dir, FILE);
  }

  private load(): Record<string, string> {
    if (this.cache) return this.cache;
    this.cache = {};
    const p = this.filePath();
    if (!existsSync(p)) return this.cache;
    try {
      const file = JSON.parse(readFileSync(p, 'utf8')) as CredentialFile;
      if (file.encrypted) {
        const plain = dpapi(file.payload, PS_DECRYPT, true);

        // dpapi() 返回的是 PS 输出的 base64,需再解一层才是原始 JSON
        if (plain) {
          const json = Buffer.from(plain, 'base64').toString('utf8');
          this.cache = JSON.parse(json) as Record<string, string>;
        }
      } else {
        this.cache = JSON.parse(file.payload) as Record<string, string>;
      }
    } catch {
      // 读失败 ≠ 没有凭据。文件可能只是被写了一半,或者换了台机器 DPAPI 解不开。
      // 这时若当成空继续走,下一次保存会把用户其余的 provider key 全抹掉。
      this.corrupted = true;
      this.cache = {};
    }
    return this.cache;
  }

  private save(data: Record<string, string>): void {
    // 之前读失败过就别覆盖:原文件可能还能抢救,盖掉等于永久丢数据
    if (this.corrupted && existsSync(this.filePath())) {
      throw new Error(
        '凭据文件读不出来,已拒绝写入(免得把其余凭据全抹掉)。' +
        '请检查或删除 ' + this.filePath() + ' 后重试。'
      );
    }
    this.cache = data;
    const plain = JSON.stringify(data);

    const cipher = dpapi(plain, PS_ENCRYPT);
    if (!cipher && process.platform === 'win32') {
      // Windows 上 DPAPI 必须可用。失败(企业策略禁用了 powershell、System.Security
      // 加载不了等)时绝不静默降级成明文 —— 那等于把用户 API Key 原文写盘。
      // 宁可报错拒绝写入,让用户知道出问题了。
      throw new Error(
        '凭据加密失败:Windows DPAPI 不可用,已拒绝写入(不会把 API Key 以明文落盘)。' +
        '可能是系统策略限制了加密组件,请检查后重试。'
      );
    }
    const file: CredentialFile = cipher
      ? { version: 1, encrypted: true, payload: cipher }
      : { version: 1, encrypted: false, payload: plain };
    mkdirSync(dirname(this.filePath()), { recursive: true });
    // 原子写:先写临时文件再 rename。
    // 直接 writeFileSync 是先截断再写,写到一半被杀就留下半截文件。
    const target = this.filePath();
    const tmp = target + '.tmp';
    writeFileSync(tmp, JSON.stringify(file), 'utf8');
    renameSync(tmp, target);
  }

  get(providerId: string): string | undefined {
    return this.load()[providerId];
  }

  set(providerId: string, apiKey: string): void {
    this.setMany({ [providerId]: apiKey });
  }

  /**
   * 批量写入。
   *
   * DPAPI 加密要拉起一次 PowerShell,单次约半秒 —— 逐条 set 的话,
   * 存 4 个字段就得等 2 秒。批量写只加密一次,界面不用干等。
   */
  setMany(entries: Record<string, string>): void {
    const data = { ...this.load() };
    for (const [k, v] of Object.entries(entries)) {
      data[k] = v;
    }
    this.save(data);
  }

  remove(providerId: string): void {
    this.removeMany([providerId]);
  }

  /** 批量删除:一次落盘、一次加密 */
  removeMany(providerIds: string[]): void {
    if (!providerIds.length) return;
    const data = { ...this.load() };
    for (const id of providerIds) delete data[id];
    this.save(data);
  }

  isEncrypted(): boolean {
    const p = this.filePath();
    if (!existsSync(p)) return false;
    try {
      const file = JSON.parse(readFileSync(p, 'utf8')) as CredentialFile;
      return file.encrypted;
    } catch {
      return false;
    }
  }
}
