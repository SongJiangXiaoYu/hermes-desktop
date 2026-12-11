import { describe, expect, it } from 'vitest';
import { join, sep } from 'node:path';
import { dataDir } from '@hermes/core/config/paths';

describe('测试数据目录隔离', () => {
  it('LOCALAPPDATA 被换成一次性临时目录', () => {
    const la = process.env.LOCALAPPDATA ?? '';
    const root = process.env.HERMES_TEST_ROOT ?? '';
    expect(root).not.toBe('');
    expect(la).not.toBe('');
    expect(la).toBe(join(root, 'LocalAppData'));
  });

  it('LOCALAPPDATA 不再指向真实用户目录', () => {
    const real = process.env.HERMES_TEST_REAL_LOCALAPPDATA ?? '';
    if (!real) return;              // 本机没有 LOCALAPPDATA 时无需断言
    expect(process.env.LOCALAPPDATA).not.toBe(real);
  });

  it('APPDATA 也被换成一次性临时目录', () => {
    const root = process.env.HERMES_TEST_ROOT ?? '';
    expect(process.env.APPDATA).toBe(join(root, 'AppData'));
  });

  it('playwright 浏览器路径仍指向真实安装位置', () => {
    const real = process.env.HERMES_TEST_REAL_LOCALAPPDATA ?? '';
    if (!real) return;
    // 本机自己设过 PLAYWRIGHT_BROWSERS_PATH 就原样保留,没设过才钉到真实安装位置
    const preset = process.env.HERMES_TEST_REAL_PLAYWRIGHT_BROWSERS_PATH ?? '';
    expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBe(preset || join(real, 'ms-playwright'));
  });

  it('hermes 实际写入的数据目录(凭据所在)也落在隔离根下', () => {
    const root = process.env.HERMES_TEST_ROOT ?? '';
    expect(root).not.toBe('');
    // 只断言 env 是不够的:万一 localAppData() 改成读 USERPROFILE/homedir,
    // 上面的断言照样全过,而 %LOCALAPPDATA%\HermesCore 已经被写坏了。
    // 这条把断言绑到 hermes 真正落盘的目录上。
    expect(dataDir().startsWith(root + sep)).toBe(true);
    expect(dataDir().endsWith('HermesCore')).toBe(true);
  });
});
