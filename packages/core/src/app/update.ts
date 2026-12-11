import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface UpdateManifest {
  version: string;
  url?: string;
  /** 安装包的 sha256(小写 hex) */
  sha256?: string;
  notes?: string;
  channel?: string;
  publishedAt?: string;
  /** 发布者私钥对规范载荷的签名(base64,Ed25519) */
  signature?: string;
}

export interface SignatureVerdict {
  verified: boolean;
  reason: string;
}

export interface DownloadVerdict {
  ok: boolean;
  path?: string;
  expected?: string;
  actual?: string;
  reason?: string;
}

export interface UpdateCheckResult {
  /** 检查本身是否完成(不代表有没有新版本) */
  ok: boolean;
  current: string;
  latest?: string;
  hasUpdate: boolean;
  url?: string;
  sha256?: string;
  notes?: string;
  channel?: string;
  checkedAt: number;
  source?: string;
  error?: string;
  /** 清单签名校验结果 */
  signature?: SignatureVerdict;
  /** 下载并校验 sha256 的结果(手动触发) */
  download?: DownloadVerdict;
}

interface ParsedVersion {
  nums: number[];
  prerelease: string;
}

/** 解析版本号,容忍 v 前缀与缺省位(0.2 → 0.2.0) */
export function parseVersion(input: string): ParsedVersion | null {
  const raw = String(input ?? '').trim().replace(/^v/i, '');
  if (!raw) return null;
  const [core = '', ...rest] = raw.split('-');
  const nums = core.split('.').map((n) => {
    const v = Number.parseInt(n, 10);
    return Number.isFinite(v) ? v : 0;
  });
  if (nums.length === 0) return null;
  while (nums.length < 3) nums.push(0);
  return { nums, prerelease: rest.join('-') };
}

/**
 * 比较两个版本号。
 * 返回 >0 表示 a 更新,<0 表示 b 更新,0 表示相同。
 * 预发布版(如 0.2.0-beta.1)排在同号正式版之前。
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;   // 正式版 > 预发布版
  if (!pb.prerelease) return -1;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

/**
 * 签名覆盖的规范载荷。
 *
 * 只覆盖版本号 / 安装包哈希 / 下载地址三样 —— 少即是多:
 * 载荷越小,不同实现算出来的签名越容易一致。
 */
export function canonicalUpdatePayload(m: {
  version: string;
  sha256?: string;
  url?: string;
}): string {
  return [
    'hermes-update-v1',
    m.version.trim(),
    (m.sha256 ?? '').trim().toLowerCase(),
    (m.url ?? '').trim()
  ].join('\n');
}

/**
 * 验证清单签名(Ed25519)。
 *
 * 解决"安装包不签名但仍要防篡改"的矛盾:清单由发布者私钥签名,
 * 客户端用内置公钥验证,清单被改过就验不过。
 */
export function verifyUpdateSignature(
  manifest: UpdateManifest,
  publicKeyPem: string
): SignatureVerdict {
  const key = (publicKeyPem ?? '').trim();
  if (!key) {
    return { verified: false, reason: '没有配置发布公钥,无法验证清单签名' };
  }
  if (!manifest.signature) {
    return { verified: false, reason: '清单没有签名' };
  }
  try {
    const pub = createPublicKey(key);
    const ok = verifySignature(
      null,
      Buffer.from(canonicalUpdatePayload(manifest), 'utf8'),
      pub,
      Buffer.from(manifest.signature, 'base64')
    );
    return ok
      ? { verified: true, reason: '签名有效' }
      : { verified: false, reason: '清单签名校验不通过(清单可能被改过)' };
  } catch (err) {
    return {
      verified: false,
      reason: '签名校验出错:' + (err instanceof Error ? err.message : String(err))
    };
  }
}

/** 清单响应体上限(256 KB) */
const MAX_MANIFEST_BYTES = 256 * 1024;
/** 安装包下载上限(1 GB) */
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
/** 下载时跟随重定向的最大跳数 */
const MAX_REDIRECTS = 5;

/**
 * 更新源 / 下载地址必须是 https(开发期允许 loopback 用 http)。
 *
 * 明文 http 上的清单可以被任意中间人改写 —— 改成攻击者自己的 exe,
 * 再配一个自洽的 sha256 就能骗过"只验哈希"。所以协议必须卡死。
 */
function assertSafeUpdateUrl(raw: string, what: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(what + '不是合法 URL');
  }
  const isLoopback =
    u.hostname === 'localhost' ||
    u.hostname === '127.0.0.1' ||
    u.hostname === '::1' ||
    u.hostname === '[::1]';
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && isLoopback) return u;
  throw new Error(what + '必须使用 https(开发期本地回环可用 http)');
}

/**
 * 发布公钥:配置了才能走更新。
 *
 * 签名校验是这条链上唯一能防"清单被换"的手段,所以不允许降级 ——
 * 公钥为空就直接拒绝,绝不退化成"只验 sha256"(sha256 本身来自清单,攻击者自洽即可)。
 */
function requirePublicKey(publicKey: string | undefined): string {
  const key = (publicKey ?? '').trim();
  if (!key) {
    throw new Error(
      '未配置发布公钥(updatePublicKey),拒绝下载/安装更新。' +
        '请在设置里填入发布方公钥,或在发布流程中固化公钥。'
    );
  }
  return key;
}

/**
 * 逐跳跟随重定向,且每一跳都重新校验协议。
 *
 * `redirect:'follow'` 会一路跟到任何地方 —— 公网 https 302 跳到内网或
 * 明文 http 都没人管。这里改成手动跟随,每跳都过 assertSafeUpdateUrl。
 */
async function safeFetch(rawUrl: string, what: string, init: RequestInit): Promise<Response> {
  let current = rawUrl;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const u = assertSafeUpdateUrl(current, what);
    const res = await fetch(u.toString(), { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(what + '返回重定向但没有 Location');
      // 相对 Location 相对于当前 URL 解析
      current = new URL(loc, u.toString()).toString();
      continue;
    }
    return res;
  }
  throw new Error(what + '重定向次数过多');
}

/**
 * 拉取更新清单(只允许 https,开发期 loopback 除外)。
 */
export async function fetchManifest(
  manifestUrl: string,
  timeoutMs = 10000
): Promise<UpdateManifest> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await safeFetch(manifestUrl, '更新源地址', {
      signal: controller.signal,
      headers: { accept: 'application/json' }
    });
    if (!res.ok) {
      throw new Error('更新源返回 ' + res.status);
    }
    // 先看 Content-Length,别把超大响应整个读进内存再判断
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_MANIFEST_BYTES) {
      throw new Error('更新清单过大');
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST_BYTES) {
      throw new Error('更新清单过大');
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('更新源不是合法 JSON');
    }
    const obj = (json ?? {}) as Record<string, unknown>;
    const version = typeof obj['version'] === 'string' ? obj['version'].trim() : '';
    if (!version) throw new Error('更新清单缺少 version 字段');
    const str = (k: string): string | undefined =>
      typeof obj[k] === 'string' ? (obj[k] as string) : undefined;
    return {
      version,
      url: str('url'),
      sha256: str('sha256'),
      notes: str('notes'),
      channel: str('channel'),
      publishedAt: str('publishedAt'),
      signature: str('signature')
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 下载安装包并校验 sha256(规格 §8)。
 *
 * 哈希对不上就删掉文件:留着等于把一个坏包交给用户。
 * 下载前先验清单签名 —— 清单被换过就根本不该下。
 */
export async function downloadAndVerify(
  manifest: UpdateManifest,
  opts: { dir: string; timeoutMs?: number; publicKey?: string }
): Promise<DownloadVerdict> {
  const url = (manifest.url ?? '').trim();
  if (!url) return { ok: false, reason: '清单里没有下载地址' };
  const expected = (manifest.sha256 ?? '').trim().toLowerCase();
  if (!expected) return { ok: false, reason: '清单里没有 sha256,无法校验' };
  try {
    requirePublicKey(opts.publicKey);
    const verdict = verifyUpdateSignature(manifest, (opts.publicKey ?? '').trim());
    if (!verdict.verified) {
      return { ok: false, reason: '清单签名没通过,拒绝下载:' + verdict.reason };
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15 * 60_000);
  let res: Response;
  try {
    res = await safeFetch(url, '下载地址', { signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, reason: '下载失败:' + (err instanceof Error ? err.message : String(err)) };
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    return { ok: false, reason: '下载返回 ' + res.status };
  }

  const safeName = (manifest.version || 'update').replace(/[^\w.-]/g, '_');
  const target = join(opts.dir, 'yueya-agent-' + safeName + '.exe');
  try {
    await mkdir(dirname(target), { recursive: true });
    const hash = createHash('sha256');
    let size = 0;
    const body = Readable.fromWeb(res.body as never);
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_DOWNLOAD_BYTES) body.destroy(new Error('安装包超过 1GB 上限'));
      else hash.update(chunk);
    });
    await pipeline(body, createWriteStream(target));
    const actual = hash.digest('hex');
    if (actual !== expected) {
      try { (await import('node:fs')).rmSync(target, { force: true }); } catch { /* 忽略 */ }
      return { ok: false, path: target, expected, actual, reason: 'sha256 不匹配,已删除下载文件' };
    }
    return { ok: true, path: target, expected, actual };
  } catch (err) {
    // 中断也要删:留着半截 exe,文件名却和正版一模一样,
    // 用户双击它就是个坏包。宁可下次重新下。
    try { rmSync(target, { force: true }); } catch { /* 忽略 */ }
    return { ok: false, reason: '下载中断:' + (err instanceof Error ? err.message : String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 校验已下载的安装包,并静默启动它。
 *
 * 两道校验都要再走一遍:
 *  1. 清单签名 —— 下载之后清单可能被换过
 *  2. 本地文件的 sha256 —— 下载的文件可能被动过
 *
 * 都过了才启动安装器。安装器用 /S 静默、/D 指定目录(/D 必须是最后一个参数且不加引号)。
 */
export async function installDownloadedUpdate(opts: {
  manifest: UpdateManifest;
  file: string;
  /** 安装目录;不填就用安装器自己的默认位置 */
  installDir?: string;
  /** 发布公钥:配了就必须验签 */
  publicKey?: string;
}): Promise<{ ok: boolean; reason?: string }> {
  if (!existsSync(opts.file)) {
    return { ok: false, reason: '下载的文件不在了,重新下载一次' };
  }
  const expected = (opts.manifest.sha256 ?? '').trim().toLowerCase();
  if (!expected) {
    return { ok: false, reason: '清单里没有 sha256,不能确认安装包完整性' };
  }
  // 签名校验强制:公钥为空直接拒绝,绝不降级到"只验 sha256"
  try {
    requirePublicKey(opts.publicKey);
    const verdict = verifyUpdateSignature(opts.manifest, (opts.publicKey ?? '').trim());
    if (!verdict.verified) {
      return { ok: false, reason: '清单签名没通过,放弃安装:' + verdict.reason };
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const actual = createHash('sha256').update(readFileSync(opts.file)).digest('hex');
  if (actual !== expected) {
    return { ok: false, reason: '安装包的 sha256 对不上,已放弃安装' };
  }
  const args = ['/S'];
  if (opts.installDir) args.push('/D=' + opts.installDir);
  try {
    const child = spawn(opts.file, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: '安装器启动失败:' + (err instanceof Error ? err.message : String(err)) };
  }
}
/**
 * 检查更新。没配更新源时返回 ok:false 并说明原因,不假装"已是最新"。
 */
export async function checkForUpdate(
  currentVersion: string,
  manifestUrl: string,
  opts?: { timeoutMs?: number; publicKey?: string }
): Promise<UpdateCheckResult> {
  const checkedAt = Date.now();
  const source = (manifestUrl ?? '').trim();
  if (!source) {
    return {
      ok: false,
      current: currentVersion,
      hasUpdate: false,
      checkedAt,
      error: '还没配置更新源'
    };
  }
  try {
    const manifest = await fetchManifest(source, opts?.timeoutMs);
    const cmp = compareVersions(manifest.version, currentVersion);
    return {
      ok: true,
      current: currentVersion,
      latest: manifest.version,
      hasUpdate: cmp > 0,
      url: manifest.url,
      sha256: manifest.sha256,
      notes: manifest.notes,
      channel: manifest.channel,
      checkedAt,
      source,
      signature: verifyUpdateSignature(manifest, opts?.publicKey ?? '')
    };
  } catch (err) {
    return {
      ok: false,
      current: currentVersion,
      hasUpdate: false,
      checkedAt,
      source,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
