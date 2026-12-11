import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 托管密钥的本地实现(AES-256-GCM)。
 *
 * 规格(与路由侧 keyring 保持一致,两边必须一模一样,否则一边写的密文另一边解不开):
 *   - 主密钥由 YUEYA_PLATFORM_SECRET 派生(scryptSync + 固定盐)
 *   - iv 用 randomBytes(12) 每次重新生成
 *   - 落库格式 base64(iv | tag | 密文)
 *   - 掩码:保留前 4 位与后 4 位,中间固定 8 个 '*';短于等于 8 位的密钥只显示长度
 *
 * **明文永不落库、永不回显。**
 */

export const PLATFORM_SECRET_ENV = 'YUEYA_PLATFORM_SECRET';

const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
/** 固定盐:落库格式里没有盐的位置,所以盐必须是常量(换了盐老密文就解不开)。 */
const KEY_SALT = 'yueya-platform-keyring-v1';

/** 取平台密钥材料。没配置就抛错 —— 不降级成明文落库。 */
export function platformSecret(): string {
  const raw = process.env[PLATFORM_SECRET_ENV] ?? '';
  if (raw.trim() === '') {
    throw new Error('没有设置 ' + PLATFORM_SECRET_ENV + ',托管密钥不可用(不降级成明文落库)');
  }
  return raw;
}

/** 派生主密钥。 */
export function masterKey(): Buffer {
  return scryptSync(platformSecret(), KEY_SALT, KEY_LEN);
}

/** 加密:base64(iv | tag | 密文)。 */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, data]).toString('base64');
}

/** 解封:base64(iv | tag | 密文) → 明文。 */
export function decryptSecret(blob: string): string {
  const raw = Buffer.from(String(blob ?? ''), 'base64');
  if (raw.length <= IV_LEN + TAG_LEN) throw new Error('托管密钥密文格式不对');
  const iv = raw.subarray(0, IV_LEN);
  const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const data = raw.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/**
 * 展示用掩码:不含明文。
 *
 * 口径与 apps/router/src/keyring.ts 一致(两边写进库里的掩码要一样):
 * 保留前 4 位与后 4 位,中间固定 4 个星号;长度 ≤ 8 的短密钥只显示长度。
 */
export function maskKey(key: string): string {
  const s = String(key ?? '').trim();
  if (s === '') return '';
  if (s.length <= 8) return '****(长度 ' + s.length + ')';
  return s.slice(0, 4) + '****' + s.slice(-4);
}

/** 托管密钥行(与 platform-core 的 ProviderKeyRow 同形状)。 */
export interface ManagedKeyRow {
  provider: string;
  ciphertext: string;
  masked: string;
  updated_at: number;
}

/** 写入/覆盖某家供应商的托管密钥。 */
export function upsertManagedKey(db: DatabaseSync, provider: string, key: string): ManagedKeyRow {
  const plain = String(key ?? '');
  if (plain.trim() === '') throw new Error('密钥不能为空');
  const ciphertext = encryptSecret(plain);
  const masked = maskKey(plain);
  const now = Date.now();
  db.prepare(
    'INSERT INTO provider_keys(provider, ciphertext, masked, updated_at) VALUES(?,?,?,?)' +
      ' ON CONFLICT(provider) DO UPDATE SET' +
      ' ciphertext=excluded.ciphertext, masked=excluded.masked, updated_at=excluded.updated_at'
  ).run(provider, ciphertext, masked, now);
  return { provider, ciphertext, masked, updated_at: now };
}

/** 删除某家供应商的托管密钥。返回是否真的删掉了。 */
export function deleteManagedKey(db: DatabaseSync, provider: string): boolean {
  const res = db.prepare('DELETE FROM provider_keys WHERE provider = ?').run(provider);
  return Number(res.changes) > 0;
}

/** 读全部托管密钥行(密文,不回显明文)。 */
export function loadManagedKeys(db: DatabaseSync): Map<string, ManagedKeyRow> {
  const rows = db
    .prepare('SELECT provider, ciphertext, masked, updated_at FROM provider_keys')
    .all() as Array<Record<string, unknown>>;
  const out = new Map<string, ManagedKeyRow>();
  for (const row of rows) {
    const provider = String(row['provider']);
    out.set(provider, {
      provider,
      ciphertext: String(row['ciphertext'] ?? ''),
      masked: String(row['masked'] ?? ''),
      updated_at: Number(row['updated_at'] ?? 0)
    });
  }
  return out;
}
