/**
 * 对话背景图的自动调整规则(纯函数,不碰 DOM,便于自动化测试)。
 *
 * 模糊和遮罩是**两件不同的事**,不能合成一个值:
 *
 * ① 模糊管的是「细节」—— 图越花(繁简度越高)越要糊,不然正文压在高对比细节上读不了;
 *    但纯色图糊多少次都一样,因为它根本没有细节。
 * ② 遮罩管的是「明暗」—— 图越亮越要盖一层,不然浅色主题下的正文糊在白底上。
 *
 * 所以亮度只影响遮罩,繁简度只影响模糊;亮度对模糊只有一点点次要影响。
 */

/** 模糊度范围(px) */
export const BLUR_MIN = 0;
export const BLUR_MAX = 24;
/** 遮罩浓度范围(0~1) */
export const SCRIM_MIN = 0;
export const SCRIM_MAX = 1;

export type BackgroundTheme = 'dark' | 'light';

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function clamp01(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, 0, 1) : 0;
}

/** 模糊度夹到合法范围 */
export function clampBlur(v: unknown): number {
  return clamp(Number(v), BLUR_MIN, BLUR_MAX);
}

/** 遮罩浓度夹到合法范围 */
export function clampScrim(v: unknown): number {
  return clamp(Number(v), SCRIM_MIN, SCRIM_MAX);
}

/**
 * 自动模糊度(px)。
 *
 * @param luma     图片平均亮度 0~1
 * @param contrast 图片繁简度 0~1
 * @param theme    当前主题(浅色正文是深色,需要压得更稳一点)
 */
export function autoBlurFor(
  luma: number,
  contrast: number,
  theme: BackgroundTheme
): number {
  const l = clamp01(luma);
  const c = clamp01(contrast);
  // 参考「背景几乎清晰可辨」的观感:极轻模糊,主体细节保留。
  // 繁简度是主项,但幅度再收敛(最多约 +2px)。
  const busy = Math.pow(c, 0.8) * 2;
  // 亮图上的细节稍微柔化即可(保留"亮图略糊于暗图"的单调性)
  const bright = Math.pow(l, 2) * 2;
  // 浅色主题正文是深色,背景补一点点
  const themePart = theme === 'light' ? 1 : 0;
  return clampBlur(Math.round(busy + bright + themePart));
}

/**
 * 自动遮罩浓度(0~1)。
 *
 * 不是"随便盖一层"——是按图片亮度**反推**需要盖多少,盖到正文能看清为止:
 *
 * 深色主题:正文是浅色,背景要压到足够暗(相对亮度 ≤ 0.28);
 * 浅色主题:正文是深色,背景要提到足够亮(≥ 0.72)。
 *
 * 所以亮图盖得多、暗图几乎不用盖;遮罩颜色由主题决定,这里只给浓度。
 */
// 深色主题:允许背景更亮一些(用户要能看清背景图),只压到相对亮度 ≤ 0.46
export const TARGET_DARK = 0.46;
export const SCRIM_DARK = 0.03;
export const TARGET_LIGHT = 0.72;
export const SCRIM_LIGHT = 0.96;
/** 安全余量:图片不是纯色,均值会骗人 —— 调小以保留背景可辨识度 */
const MARGIN = 0.04;

export function autoScrimFor(luma: number, theme: BackgroundTheme): number {
  const l = clamp01(luma);
  if (theme === 'light') {
    const s = (TARGET_LIGHT - l) / Math.max(0.02, SCRIM_LIGHT - l);
    return clampScrim(s + MARGIN);
  }
  const s = (l - TARGET_DARK) / Math.max(0.02, l - SCRIM_DARK);
  return clampScrim(s + MARGIN);
}

/** 把浓度格式化成百分比,界面上一眼看懂 */
export function scrimPercent(v: number): string {
  return Math.round(clampScrim(v) * 100) + '%';
}
