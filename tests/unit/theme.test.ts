import { describe, expect, it } from 'vitest';
import {
  applyTheme, nextTheme, resolveTheme, themeLabel, THEME_STORAGE_KEY
} from '@hermes/ui/theme';

describe('主题系统', () => {
  it('只有深色与浅色两套', () => {
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');
  });

  it('未知值回落到深色,不进非法主题', () => {
    expect(resolveTheme('blue')).toBe('dark');
    expect(resolveTheme(undefined)).toBe('dark');
    expect(resolveTheme(null)).toBe('dark');
    expect(resolveTheme(123)).toBe('dark');
  });

  it('两套主题互相切换', () => {
    expect(nextTheme('dark')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
  });

  it('主题写到根元素的 data-theme 上', () => {
    const attrs: Record<string, string> = {};
    const fake = { setAttribute: (n: string, v: string) => { attrs[n] = v; } };
    applyTheme('light', fake);
    expect(attrs['data-theme']).toBe('light');
  });

  it('有中文名,便于设置页显示', () => {
    expect(themeLabel('dark')).toBe('深色');
    expect(themeLabel('light')).toBe('浅色');
  });

  it('存储键固定,换主题后重启保持', () => {
    expect(THEME_STORAGE_KEY).toBe('hermes.theme');
  });
});
