import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 数据目录固定为 %LOCALAPPDATA%\HermesCore,不随应用显示名变化
 * (改目录名会导致用户升级后丢失历史)。
 * 对应设计规格 v0.2 §2.2 决策 5。
 */
/**
 * 用户数据根目录。
 *
 * Windows:LOCALAPPDATA。
 * macOS:~/Library/Application Support(XDG 不用)。
 * Linux:$XDG_DATA_HOME 或 ~/.local/share。
 *
 * 之前只认 LOCALAPPDATA,在 macOS/Linux 上直接抛错 —— 跨平台打包配置加了也跑不起来。
 */
export function localAppData(): string {
  const win = process.env.LOCALAPPDATA;
  if (win) return win;
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support');
  }
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return xdg;
  return join(homedir(), '.local', 'share');
}

export function dataDir(): string {
  return join(localAppData(), 'HermesCore');
}

export function dbPath(): string {
  return join(dataDir(), 'hermes.db');
}

export function skillsDir(): string {
  return join(dataDir(), 'skills');
}

export function memoryDir(): string {
  return join(dataDir(), 'memory');
}

export function logsDir(): string {
  return join(dataDir(), 'logs');
}

export function binDir(): string {
  return join(dataDir(), 'bin');
}

export function backupsDir(): string {
  return join(dataDir(), 'backups');
}
