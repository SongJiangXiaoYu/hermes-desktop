import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_BACKGROUND_BYTES,
  parseImageDataUrl,
  readBackgroundImage,
  removeBackgroundImage,
  saveBackgroundImage
} from '@hermes/core/config/appearance';

/** 一张 1×1 的 PNG(base64) */
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let sandbox = '';
let oldLocal: string | undefined;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'hermes-appearance-'));
  oldLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = sandbox;
});

afterEach(() => {
  if (oldLocal === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = oldLocal;
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

describe('背景图 · data URL 解析', () => {
  it('收 png / jpeg / webp', () => {
    expect(parseImageDataUrl(PNG_1PX)?.mime).toBe('image/png');
    expect(parseImageDataUrl('data:image/jpeg;base64,' + Buffer.from('abc').toString('base64'))?.ext).toBe('jpg');
    expect(parseImageDataUrl('data:image/webp;base64,' + Buffer.from('abc').toString('base64'))?.ext).toBe('webp');
  });

  it('不收 svg / 文本 / 空串', () => {
    expect(parseImageDataUrl('data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'))).toBeNull();
    expect(parseImageDataUrl('data:text/plain;base64,aGk=')).toBeNull();
    expect(parseImageDataUrl('')).toBeNull();
    expect(parseImageDataUrl('http://example.com/a.png')).toBeNull();
  });

  it('超过上限的一律不收', () => {
    // base64 每 4 个字符解出 3 字节,所以要多给一截才够撑破上限
    const huge = 'data:image/png;base64,' + 'A'.repeat(Math.ceil(MAX_BACKGROUND_BYTES * 4 / 3) + 16);
    expect(parseImageDataUrl(huge)).toBeNull();
  });
});

describe('背景图 · 存取', () => {
  it('存下来能原样读回', () => {
    const saved = saveBackgroundImage(PNG_1PX);
    expect(saved).not.toBeNull();
    expect(saved!.file).toBe('background.png');
    const back = readBackgroundImage(saved!.file);
    expect(back).not.toBeNull();
    expect(back!.mime).toBe('image/png');
    expect(back!.bytes.length).toBe(saved!.bytes);
  });

  it('换格式时旧文件被删掉(不留两份)', () => {
    saveBackgroundImage(PNG_1PX);
    const jpg = saveBackgroundImage('data:image/jpeg;base64,' + Buffer.from('abc').toString('base64'));
    expect(jpg!.file).toBe('background.jpg');
    expect(existsSync(join(sandbox, 'HermesCore', 'appearance', 'background.png'))).toBe(false);
    expect(existsSync(join(sandbox, 'HermesCore', 'appearance', 'background.jpg'))).toBe(true);
  });

  it('只认自己写的那几个文件名,路径穿越一概不认', () => {
    expect(readBackgroundImage('../settings.json')).toBeNull();
    expect(readBackgroundImage('background.exe')).toBeNull();
    expect(readBackgroundImage('')).toBeNull();
  });

  it('删掉之后读不出来', () => {
    const saved = saveBackgroundImage(PNG_1PX);
    removeBackgroundImage();
    expect(readBackgroundImage(saved!.file)).toBeNull();
  });
});
