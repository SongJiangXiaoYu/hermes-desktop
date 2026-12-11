/**
 * 主题:深色(默认)/ 浅色,写在根元素的 data-theme 上,localStorage 记住。
 *
 * 做法照抄 packages/ui/src/theme.ts(同一套设计令牌的配套行为)。
 */

export type ThemeName = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'hermes.theme';

export function resolveTheme(value: unknown): ThemeName {
  return value === 'light' ? 'light' : 'dark';
}

export function storedTheme(): ThemeName {
  try {
    return resolveTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme: ThemeName): void {
  document.documentElement.setAttribute('data-theme', theme);
}

export function themeLabel(theme: ThemeName): string {
  return theme === 'light' ? '浅色' : '深色';
}

/** 切到另一个主题并记住。 */
export function toggleTheme(): ThemeName {
  const next: ThemeName = storedTheme() === 'dark' ? 'light' : 'dark';
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* 存不下就算了,本次会话仍然生效 */
  }
  applyTheme(next);
  return next;
}
