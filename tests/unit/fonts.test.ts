import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const FONT_DIR = '<LOCAL_PATH>';
const CSS_PATH = join(FONT_DIR, 'fonts.css');

describe('字体本地打包(规格 v0.2 §4.3.1)', () => {
  it('fonts.css 存在', () => {
    expect(existsSync(CSS_PATH)).toBe(true);
  });

  it('运行时零外部请求:CSS 中不得出现 http(s) 引用', () => {
    const css = readFileSync(CSS_PATH, 'utf8');
    expect(css).not.toMatch(/https?:\/\//);
  });

  it('三款字体的所需字重都已打包', () => {
    const files = readdirSync(FONT_DIR).filter((f) => f.endsWith('.woff2'));
    const expected = [
      'newsreader-latin-400.woff2',
      'newsreader-latin-600.woff2',
      'ibm-plex-sans-latin-400.woff2',
      'ibm-plex-sans-latin-500.woff2',
      'ibm-plex-sans-latin-600.woff2',
      'ibm-plex-mono-latin-400.woff2',
      'ibm-plex-mono-latin-500.woff2'
    ];
    for (const e of expected) {
      expect(files, '缺少字体文件 ' + e).toContain(e);
    }
  });

  it('每个 @font-face 的 url 都指向存在的本地文件', () => {
    const css = readFileSync(CSS_PATH, 'utf8');
    const urls = [...css.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]!);
    expect(urls.length).toBeGreaterThanOrEqual(7);
    for (const u of urls) {
      expect(existsSync(join(FONT_DIR, u.replace('./', ''))), 'CSS 引用了不存在的文件 ' + u).toBe(true);
    }
  });
});