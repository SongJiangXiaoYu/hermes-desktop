import type { DatabaseSync } from 'node:sqlite';
import * as remote from '@hermes/router-keyring';
import * as local from './keyring-local.js';

/**
 * 托管密钥适配层。
 *
 * 优先用路由侧的 apps/router/src/keyring.ts(它才是调度服务真正读的那一份);
 * 那份还不存在时,落到本地的同规格实现(keyring-local.ts)。
 *
 * 适配层做两件事:
 *   1. 换实现(构建期用 alias 决定 @hermes/router-keyring 指向谁);
 *   2. 换**返回形状**(两边返回的东西名字可能不一样,控制台不该关心)。
 *
 * 签名约定(路由侧若用别的签名,这里改一处即可):
 *   upsertManagedKey(db, provider, key) → { provider, masked, updatedAt }
 *   deleteManagedKey(db, provider) → boolean
 *   loadManagedKeys(db) → Map | Record | Array
 *   maskKey(key) → string
 */

interface RemoteKeyring {
  maskKey?: (key: string) => string;
  upsertManagedKey?: (db: DatabaseSync, provider: string, key: string) => unknown;
  deleteManagedKey?: (db: DatabaseSync, provider: string) => unknown;
  loadManagedKeys?: (db: DatabaseSync) => unknown;
}

const remoteModule = remote as unknown as RemoteKeyring;

/** 当前用的是哪一份实现(给健康检查与报告看)。 */
export const KEYRING_SOURCE = remoteModule.upsertManagedKey
  ? 'apps/router/src/keyring.ts'
  : 'apps/platform/src/keyring-local.ts(本地实现,待与路由侧对接)';

export interface ManagedKeyView {
  provider: string;
  masked: string;
  updatedAt: number;
}

function maskedOf(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value !== '') return value;
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const masked = rec['masked'];
    if (typeof masked === 'string' && masked !== '') return masked;
  }
  return fallback;
}

export function maskKey(key: string): string {
  if (remoteModule.maskKey) return remoteModule.maskKey(key);
  return local.maskKey(key);
}

export function upsertManagedKey(db: DatabaseSync, provider: string, key: string): ManagedKeyView {
  if (remoteModule.upsertManagedKey) {
    const res = remoteModule.upsertManagedKey(db, provider, key);
    const rec = (res && typeof res === 'object' ? (res as Record<string, unknown>) : {}) as Record<string, unknown>;
    return {
      provider: String(rec['provider'] ?? provider),
      masked: maskedOf(res, local.maskKey(key)),
      updatedAt: Number(rec['updatedAt'] ?? rec['updated_at'] ?? Date.now())
    };
  }
  const row = local.upsertManagedKey(db, provider, key);
  return { provider: row.provider, masked: row.masked, updatedAt: row.updated_at };
}

export function deleteManagedKey(db: DatabaseSync, provider: string): boolean {
  if (remoteModule.deleteManagedKey) {
    const res = remoteModule.deleteManagedKey(db, provider);
    if (typeof res === 'boolean') return res;
    if (res && typeof res === 'object') {
      const rec = res as Record<string, unknown>;
      return Number(rec['deleted'] ?? rec['changes'] ?? 0) > 0;
    }
    return false;
  }
  return local.deleteManagedKey(db, provider);
}

/** 托管了密钥的供应商(只读掩码,不回显明文)。 */
export function loadManagedKeyViews(db: DatabaseSync): Map<string, ManagedKeyView> {
  const out = new Map<string, ManagedKeyView>();
  const rows = db
    .prepare('SELECT provider, masked, updated_at FROM provider_keys')
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const provider = String(row['provider']);
    out.set(provider, {
      provider,
      masked: String(row['masked'] ?? ''),
      updatedAt: Number(row['updated_at'] ?? 0)
    });
  }
  return out;
}

/**
 * 取某家供应商的托管密钥**明文**(只有健康探针与路由侧要用)。
 *
 * 优先走路由侧的解封能力;它不可用或解封失败时,本地按同规格解封。
 * 解不开就返回 null —— 调用方要如实说「没有可用密钥」,不能当成空串继续。
 */
export function readManagedKey(db: DatabaseSync, provider: string): string | null {
  if (remoteModule.loadManagedKeys) {
    try {
      const all = remoteModule.loadManagedKeys(db);
      const hit = pickProvider(all, provider);
      const plain = plaintextOf(hit);
      if (plain !== null) return plain;
    } catch {
      // 路由侧解封失败:落到本地同规格解封。
    }
  }
  try {
    const row = db
      .prepare('SELECT ciphertext FROM provider_keys WHERE provider = ?')
      .get(provider) as Record<string, unknown> | undefined;
    const blob = String(row?.['ciphertext'] ?? '');
    if (blob === '') return null;
    return local.decryptSecret(blob);
  } catch {
    return null;
  }
}

function pickProvider(all: unknown, provider: string): unknown {
  if (!all) return undefined;
  if (all instanceof Map) return all.get(provider);
  if (Array.isArray(all)) {
    return all.find((item) => {
      if (!item || typeof item !== 'object') return false;
      return String((item as Record<string, unknown>)['provider']) === provider;
    });
  }
  if (typeof all === 'object') {
    const rec = all as Record<string, unknown>;
    return rec[provider];
  }
  return undefined;
}

function plaintextOf(hit: unknown): string | null {
  if (typeof hit === 'string') return hit === '' ? null : hit;
  if (!hit || typeof hit !== 'object') return null;
  const rec = hit as Record<string, unknown>;
  for (const field of ['plaintext', 'plain', 'key', 'secret', 'value']) {
    const v = rec[field];
    if (typeof v === 'string' && v !== '') return v;
  }
  return null;
}
