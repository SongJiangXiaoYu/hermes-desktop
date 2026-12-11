/**
 * 托管密钥:平台把上游密钥下发到调度服务,密文落库、明文永不回显。
 *
 * 为什么要有托管:自建部署用环境变量就够(一把 key 打进部署配置),
 * 但平台化之后运营方要在控制台里换密钥 —— 换完还要人去改环境变量、
 * 再重启服务,那不叫平台。
 *
 * 三条铁律:
 *   1. **托管优先于环境变量**:平台下发的那把是运营方在控制台里换过的那把;
 *      环境变量留作自建部署的兜底(没有托管时行为与今天完全一致)。
 *   2. **没有 YUEYA_PLATFORM_SECRET 就不许写**:宁可拒绝写入并说清原因,
 *      也不降级成明文落库 —— 明文落库之后,拿到库的人就拿到所有上游密钥。
 *   3. **明文只在进程内解封**:不写日志、不进返回值、不回显给调用方。
 *      界面只看得到掩码。
 *
 * 加密用 AES-256-GCM:带认证标签,密文被改过一点点就解不开 ——
 * 只加密不认证的话,被人改掉一个 bit 就能让上游收到乱七八糟的 Authorization。
 *
 * 落库格式:base64(iv | tag | 密文)。iv 每次写都重新随机生成 ——
 * 复用 iv 的 GCM 等于把认证密钥暴露出去。
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PLATFORM_PROVIDER_KEYS_TABLE } from '@hermes/platform-core';

/**
 * 平台主密钥的环境变量名。
 *
 * 它是整个托管体系的根:调度服务与平台进程读同一个值,才能解开彼此写的密文。
 * 换掉它 = 库里那些密文全都解不开(要重新下发一遍密钥)。
 */
export const PLATFORM_SECRET_ENV = 'YUEYA_PLATFORM_SECRET';

/** 派生主密钥用的固定盐。 */
const KEY_SALT = 'yueya-platform-keyring-v1';

/** AES-256-GCM 的 iv 长度(字节)。 */
const IV_BYTES = 12;

/** AES-256-GCM 的认证标签长度(字节)。 */
const TAG_BYTES = 16;

/**
 * 托管密钥缓存的存活时间(毫秒)。
 *
 * 与策略缓存同一个量级:平台换完密钥最多等 2 秒生效,
 * 而每个请求不必都去解一次密。
 */
export const KEY_CACHE_TTL_MS = 2000;

/** 一条托管密钥:明文只在进程内用,界面只看得到掩码。 */
export interface ManagedKey {
  provider: string;
  /** 明文:只在进程内解封使用,绝不写日志、绝不返回给调用方 */
  plain: string;
  /** 展示用掩码(不含明文) */
  masked: string;
  updatedAt: number;
}

/**
 * 派生出来的主密钥(缓存住)。
 *
 * 缓存是因为 scrypt 故意算得慢:每个请求都派生一次会把 CPU 吃满。
 * 派生一次要几十毫秒,而平台主密钥在进程生命周期里几乎不变。
 */
let cachedMaster: { secret: string; key: Buffer } | null = null;

/**
 * 当前登记的账本库。
 *
 * 与策略仓储是同一个库(托管密钥表就在账本库里) —— 但这里单独登记一份,
 * 是为了不让「密钥」与「策略」互相依赖:两个模块各自独立,谁都不需要另一个。
 */
let activeDb: DatabaseSync | null = null;

/** 每个库一份密钥缓存(按库分开,理由同 policy.ts 的快照)。 */
const caches = new WeakMap<DatabaseSync, { keys: Map<string, ManagedKey>; fetchedAt: number }>();

/** 登记当前库。openRouterDb 在建完表之后调它。 */
export function setKeyringDb(db: DatabaseSync | null): void {
  activeDb = db;
}

/**
 * 取主密钥。
 *
 * 没有 YUEYA_PLATFORM_SECRET(或它是空串)→ 直接抛。
 * **不返回空密钥、不返回明文兜底**:调用方必须知道「托管用不了」,
 * 而不是拿着一个空串去调上游(那会变成 401,还查不出真正的原因)。
 */
function masterKey(): Buffer {
  const secret = (process.env[PLATFORM_SECRET_ENV] ?? '').trim();
  if (secret === '') {
    throw new Error(
      '没有设置 ' + PLATFORM_SECRET_ENV + ',托管密钥不可用(不降级成明文落库)'
    );
  }
  if (cachedMaster && cachedMaster.secret === secret) return cachedMaster.key;
  const key = scryptSync(secret, KEY_SALT, 32);
  cachedMaster = { secret, key };
  return key;
}

/**
 * 加密一段明文,返回 base64(iv | tag | 密文)。
 *
 * iv 每次都重新随机:同一把主密钥下复用 iv 的 GCM 不再安全。
 */
export function encryptSecret(plain: string): string {
  const key = masterKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, body]).toString('base64');
}

/**
 * 解开 base64(iv | tag | 密文),返回明文。
 *
 * 认证标签对不上就抛:密文被改过、或者主密钥不对 ——
 * 这两种情况都必须显式失败,不能返回一段垃圾当成密钥去调上游。
 */
export function decryptSecret(encoded: string): string {
  const key = masterKey();
  const raw = Buffer.from(encoded, 'base64');
  if (raw.length <= IV_BYTES + TAG_BYTES) {
    throw new Error('托管密钥密文长度不对,解不开');
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const body = raw.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

/**
 * 展示用掩码:保留前 4 位与后 4 位,中间固定 4 个星号。
 *
 * 为什么保留两头:头部能看出是哪家的 key(sk- / sk-ant- 之类),
 * 尾部能让人在控制台里对上自己那把 key —— 两头都抹掉的话,
 * 运营方有五把 key 时根本分不清改没改对。
 *
 * **短密钥只显示长度**:长度小于等于 8 时,「前 4 + 后 4」几乎就是全文 ——
 * 那还掩什么,直接说它有多长。
 */
export function maskKey(plain: string): string {
  const s = plain.trim();
  if (s === '') return '';
  if (s.length <= 8) return '****(长度 ' + s.length + ')';
  return s.slice(0, 4) + '****' + s.slice(-4);
}

/**
 * 写入(或覆盖)一把托管密钥。
 *
 * 返回掩码 —— **不返回明文**:调用方拿到的只有能给人看的那一份。
 *
 * 没有 YUEYA_PLATFORM_SECRET 时抛错,库里**什么也不写**:
 * 明文落库是不能接受的降级(拿到库 = 拿到全部上游密钥)。
 */
export function upsertManagedKey(
  db: DatabaseSync,
  provider: string,
  plain: string
): { masked: string } {
  const trimmed = plain.trim();
  if (trimmed === '') throw new Error('密钥是空的,不写');
  // 先派生主密钥:没有平台主密钥时这里就抛了,后面一行也不会执行 ——
  // 「拒绝写入」必须是**真的不写**,不是「写了但记 0」。
  const ciphertext = encryptSecret(trimmed);
  const masked = maskKey(trimmed);
  db.prepare(
    'INSERT INTO ' +
      PLATFORM_PROVIDER_KEYS_TABLE +
      '(provider, ciphertext, masked, updated_at) VALUES(?,?,?,?)' +
      ' ON CONFLICT(provider) DO UPDATE SET' +
      ' ciphertext = excluded.ciphertext, masked = excluded.masked,' +
      ' updated_at = excluded.updated_at'
  ).run(provider, ciphertext, masked, Date.now());
  // 写完立刻作废缓存:平台刚换的密钥不该再等 2 秒才生效。
  caches.delete(db);
  return { masked };
}

/**
 * 删掉一把托管密钥。
 *
 * 删掉之后这个供应商就回到环境变量那条路(自建部署的兜底)。
 * 返回是否真的删掉了 —— 调用方要能区分「删掉了」与「本来就没有」。
 */
export function deleteManagedKey(db: DatabaseSync, provider: string): boolean {
  const res = db
    .prepare('DELETE FROM ' + PLATFORM_PROVIDER_KEYS_TABLE + ' WHERE provider = ?')
    .run(provider);
  caches.delete(db);
  return Number(res.changes) > 0;
}

/**
 * 读出这个库里的全部托管密钥(明文已在进程内解开)。
 *
 * 解不开的那一行**跳过**,不抛:一把坏掉的密钥不该让整个密钥托管功能瘫掉 ——
 * 但它也不能被当成「没有密钥」而悄悄放过去(那会让平台以为自己托管着呢),
 * 所以它只是不在这份清单里,平台那边看到的掩码还在。
 */
export function loadManagedKeys(db: DatabaseSync): Map<string, ManagedKey> {
  const out = new Map<string, ManagedKey>();
  let rows: Array<Record<string, unknown>>;
  try {
    rows = db
      .prepare(
        'SELECT provider, ciphertext, masked, updated_at FROM ' + PLATFORM_PROVIDER_KEYS_TABLE
      )
      .all() as Array<Record<string, unknown>>;
  } catch {
    // 表还没有(不是本进程建的库)→ 当作一把托管密钥都没有。
    return out;
  }
  for (const row of rows) {
    const provider = String(row['provider'] ?? '');
    if (provider === '') continue;
    try {
      out.set(provider, {
        provider,
        plain: decryptSecret(String(row['ciphertext'] ?? '')),
        masked: String(row['masked'] ?? ''),
        updatedAt: Number(row['updated_at'] ?? 0)
      });
    } catch {
      // 解不开(主密钥不对 / 密文被改过)→ 这把密钥不可用,跳过它。
    }
  }
  return out;
}

/**
 * 这个供应商的托管密钥(明文),没有就是空串。
 *
 * 缓存 2 秒:平台换完密钥最多等 2 秒生效,而每个请求不必都解一次密。
 * db 不传就用当前登记的那个库。
 */
export function managedKey(provider: string, db?: DatabaseSync | null): string {
  const target = db ?? activeDb;
  if (!target) return '';
  const cached = caches.get(target);
  const now = Date.now();
  let keys = cached && now - cached.fetchedAt < KEY_CACHE_TTL_MS ? cached.keys : null;
  if (!keys) {
    keys = loadManagedKeys(target);
    caches.set(target, { keys, fetchedAt: now });
  }
  return keys.get(provider)?.plain ?? '';
}
