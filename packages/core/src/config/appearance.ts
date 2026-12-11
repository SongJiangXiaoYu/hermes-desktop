/**
 * 对话背景图:文件落在数据目录里,设置里只记文件名。
 *
 * 图片是界面用 canvas 缩放之后以 data URL 传上来的 —— Core 不解码图片,
 * 也不去猜格式,只认 data:image/(png|jpeg|webp) 三种,别开一个能塞任意文件的口子。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './paths.js';

/** 背景图放在数据目录的这个子目录里 */
const DIR = 'appearance';

/** data URL 的媒体类型 → 落盘扩展名 */
const ALLOWED = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp']
]);

/** 单张背景图的上限(解码后) */
export const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024;

/** 头像上限(解码后):2MB 足够,头像不该很大 */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

/** 落盘时可能出现的文件名(只有这三个) */
const FILES = ['background.png', 'background.jpg', 'background.webp'];
/** 头像文件名(只有这三个) */
const AVATAR_FILES = ['avatar.png', 'avatar.jpg', 'avatar.webp'];

export function appearanceDir(): string {
  return join(dataDir(), DIR);
}

export interface SavedBackground {
  /** 落盘后的文件名 */
  file: string;
  /** 字节数 */
  bytes: number;
  /** 媒体类型 */
  mime: string;
}

/**
 * 解析图片 data URL。
 *
 * 只认受支持的三种类型,超过上限的一律不收 ——
 * 否则一个几百 MB 的 data URL 能把 Core 的内存吃干净。
 */
export function parseImageDataUrl(
  dataUrl: string,
  maxBytes: number = MAX_BACKGROUND_BYTES
): { mime: string; ext: string; bytes: Buffer } | null {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec((dataUrl ?? '').trim());
  if (!m) return null;
  const mime = m[1];
  const payload = m[2];
  if (!mime || !payload) return null;
  const ext = ALLOWED.get(mime);
  if (!ext) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(payload.replace(/\s+/g, ''), 'base64');
  } catch {
    return null;
  }
  if (!bytes.length || bytes.length > maxBytes) return null;
  return { mime, ext, bytes };
}

/**
 * 保存背景图。
 *
 * 换格式的时候把旧文件删掉 —— 同一时间只留一张,不留垃圾。
 */
export function saveBackgroundImage(dataUrl: string): SavedBackground | null {
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) return null;
  const dir = appearanceDir();
  mkdirSync(dir, { recursive: true });
  const file = 'background.' + parsed.ext;
  writeFileSync(join(dir, file), parsed.bytes);
  for (const old of FILES) {
    if (old === file) continue;
    removeFile(join(dir, old));
  }
  return { file, bytes: parsed.bytes.length, mime: parsed.mime };
}

/**
 * 读回背景图。
 *
 * 文件名是从设置里来的,可能被人手改过 —— 只认自己写的那三个名字,
 * 免得一个 ../ 之类的名字把数据目录外的文件读了进来。
 */
export function readBackgroundImage(
  file: string
): { bytes: Buffer; mime: string } | null {
  const name = (file ?? '').replace(/[\\/]/g, '');
  if (!FILES.includes(name)) return null;
  const p = join(appearanceDir(), name);
  if (!existsSync(p)) return null;
  try {
    const bytes = readFileSync(p);
    if (!bytes.length) return null;
    const mime = name.endsWith('.png')
      ? 'image/png'
      : name.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
    return { bytes, mime };
  } catch {
    return null;
  }
}

/** 删掉所有背景图文件 */
export function removeBackgroundImage(): void {
  const dir = appearanceDir();
  for (const name of FILES) removeFile(join(dir, name));
}

/* ── 用户头像 ──
 * 与背景图共用 appearance 目录与 data URL 解析,但单独限额、单独文件名。
 * 头像会在侧栏/个人中心多处显示,所以压到 2MB 上限。
 */

/** 保存头像,返回落盘文件名 */
export function saveAvatarImage(dataUrl: string): SavedBackground | null {
  const parsed = parseImageDataUrl(dataUrl, MAX_AVATAR_BYTES);
  if (!parsed) return null;
  const dir = appearanceDir();
  mkdirSync(dir, { recursive: true });
  const file = 'avatar.' + parsed.ext;
  writeFileSync(join(dir, file), parsed.bytes);
  for (const old of AVATAR_FILES) {
    if (old === file) continue;
    removeFile(join(dir, old));
  }
  return { file, bytes: parsed.bytes.length, mime: parsed.mime };
}

/** 读回头像,文件名白名单校验(防目录穿越) */
export function readAvatarImage(file: string): { bytes: Buffer; mime: string } | null {
  const name = (file ?? '').replace(/[\\/]/g, '');
  if (!AVATAR_FILES.includes(name)) return null;
  const p = join(appearanceDir(), name);
  if (!existsSync(p)) return null;
  try {
    const bytes = readFileSync(p);
    if (!bytes.length) return null;
    const mime = name.endsWith('.png')
      ? 'image/png'
      : name.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
    return { bytes, mime };
  } catch {
    return null;
  }
}

/** 删掉所有头像文件 */
export function removeAvatarImage(): void {
  const dir = appearanceDir();
  for (const name of AVATAR_FILES) removeFile(join(dir, name));
}

function removeFile(p: string): void {
  if (!existsSync(p)) return;
  try { rmSync(p, { force: true }); } catch { /* 忽略 */ }
}
