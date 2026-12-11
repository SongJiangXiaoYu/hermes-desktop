/**
 * 主题系统:深色(近黑)+ 浅色(白),两套都走玻璃质感。
 * 主题写在根元素的 data-theme 上,所有颜色由 CSS 变量派生。
 */

export type ThemeName = 'dark' | 'light';

export const THEMES: readonly ThemeName[] = ['dark', 'light'];

export const THEME_STORAGE_KEY = 'hermes.theme';

/** 把任意输入规整成合法主题名,未知一律回深色 */
export function resolveTheme(value: unknown): ThemeName {
  return value === 'light' ? 'light' : 'dark';
}

/** 切换到另一个主题 */
export function nextTheme(current: ThemeName): ThemeName {
  return current === 'dark' ? 'light' : 'dark';
}

/** 把主题写到根元素上(整个界面靠 CSS 变量换肤) */
export function applyTheme(theme: ThemeName, root: { setAttribute(name: string, value: string): void }): void {
  root.setAttribute('data-theme', theme);
}

/** 主题的中文名,UI 上直接显示 */
export function themeLabel(theme: ThemeName): string {
  return theme === 'light' ? '浅色' : '深色';
}
