import { describe, expect, it } from 'vitest';
import {
  dataDir, dbPath, skillsDir, memoryDir, logsDir, binDir, backupsDir
} from '@hermes/core/config/paths';

describe('数据路径常量', () => {
  it('根目录固定为 %LOCALAPPDATA%\\HermesCore,与应用显示名解耦', () => {
    expect(dataDir().endsWith('HermesCore')).toBe(true);
  });

  it('各子路径都位于 dataDir 之下', () => {
    const d = dataDir();
    for (const p of [dbPath(), skillsDir(), memoryDir(), logsDir(), binDir(), backupsDir()]) {
      expect(p.startsWith(d)).toBe(true);
    }
  });

  it('db 文件名固定', () => {
    expect(dbPath().endsWith('hermes.db')).toBe(true);
  });
});
