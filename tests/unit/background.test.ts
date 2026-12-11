import { describe, expect, it } from 'vitest';
import {
  autoBlurFor,
  autoScrimFor,
  clampBlur,
  clampScrim,
  scrimPercent,
  BLUR_MAX,
  BLUR_MIN,
  TARGET_DARK,
  SCRIM_DARK,
  TARGET_LIGHT,
  SCRIM_LIGHT
} from '@hermes/ui/components/background';

describe('背景图 · 自动模糊度', () => {
  it('花图比纯色图糊得更狠', () => {
    const flat = autoBlurFor(0.5, 0, 'dark');
    const busy = autoBlurFor(0.5, 1, 'dark');
    expect(busy).toBeGreaterThan(flat);
  });

  it('亮图比暗图糊得更多一点', () => {
    expect(autoBlurFor(0.9, 0.2, 'dark')).toBeGreaterThan(autoBlurFor(0.1, 0.2, 'dark'));
  });

  it('浅色主题比深色主题糊得更狠(正文是深色,背景得压得更稳)', () => {
    expect(autoBlurFor(0.5, 0.5, 'light')).toBeGreaterThan(autoBlurFor(0.5, 0.5, 'dark'));
  });

  it('结果永远落在合法范围里', () => {
    for (const l of [-1, 0, 0.5, 1, 5]) {
      for (const c of [-1, 0, 0.5, 1, 5]) {
        const b = autoBlurFor(l, c, 'dark');
        expect(b).toBeGreaterThanOrEqual(BLUR_MIN);
        expect(b).toBeLessThanOrEqual(BLUR_MAX);
        expect(Number.isInteger(b)).toBe(true);
      }
    }
  });

  it('坏输入不炸', () => {
    expect(Number.isFinite(autoBlurFor(Number.NaN, Number.NaN, 'dark'))).toBe(true);
  });
});

describe('背景图 · 自动遮罩', () => {
  it('亮图的遮罩比暗图浓', () => {
    expect(autoScrimFor(0.95, 'dark')).toBeGreaterThan(autoScrimFor(0.05, 'dark'));
  });

  it('浓度落在 0~1', () => {
    for (const l of [-1, 0, 0.5, 1, 5]) {
      const s = autoScrimFor(l, 'dark');
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
    }
  });

  it('浅色主题:暗图的遮罩比亮图浓(方向正好反过来)', () => {
    expect(autoScrimFor(0.05, 'light')).toBeGreaterThan(autoScrimFor(0.95, 'light'));
  });

  it('遮罩盖完之后,背景落到正文看得清的亮度区间', () => {
    // 深色主题:正文是浅色,盖完的 gamma 亮度压到目标区间内
    // (目标值从模块导出,避免调参后测试硬编码漂移)
    for (const l of [0, 0.2, 0.5, 0.8, 1]) {
      const s = autoScrimFor(l, 'dark');
      const result = (1 - s) * l + s * SCRIM_DARK;
      expect(result).toBeLessThanOrEqual(TARGET_DARK + 1e-9);
    }
    // 浅色主题:正文是深色,盖完必须够亮
    for (const l of [0, 0.2, 0.5, 0.8, 1]) {
      const s = autoScrimFor(l, 'light');
      const result = (1 - s) * l + s * SCRIM_LIGHT;
      expect(result).toBeGreaterThanOrEqual(TARGET_LIGHT - 1e-9);
    }
  });

  it('百分比写得让人看得懂', () => {
    expect(scrimPercent(0.42)).toBe('42%');
  });
});

describe('背景图 · 夹取', () => {
  it('模糊度夹到范围', () => {
    expect(clampBlur(-5)).toBe(BLUR_MIN);
    expect(clampBlur(999)).toBe(BLUR_MAX);
    expect(clampBlur(12)).toBe(12);
  });

  it('遮罩夹到范围', () => {
    expect(clampScrim(-1)).toBe(0);
    expect(clampScrim(9)).toBe(1);
    expect(clampScrim(0.3)).toBeCloseTo(0.3);
  });
});
