/**
 * 技能市场:签名索引与可信导入(M9.1)。
 *
 * 把 M8 更新通道的信任原语原样搬过来(规范载荷 + Ed25519 + 流式 sha256 +
 * 对不上就删文件),只换载荷前缀 —— 更新清单的钥匙不该能签技能。
 *
 * 技能在月牙桥边 Agent 里不是代码,是**注入模型上下文的 markdown**。
 * 所以社区技能的风险点是内容被改写:装坏了会报错,技能被改写只会让 Agent
 * 悄悄做错事。这就是为什么签名与预览比什么都重要。
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseSkillMarkdown, renderSkillMarkdown, slug, type SkillFile } from './format.js';

export interface SkillMarketEntry {
  id: string;
  name: string;
  description?: string;
  version?: string;
  url: string;
  sha256: string;
  /** 条目自己的签名(索引没签名时靠它) */
  signature?: string;
}

export interface SkillMarketIndex {
  version: string;
  publisher?: string;
  signature?: string;
  skills: SkillMarketEntry[];
}

export interface SkillSignatureVerdict {
  verified: boolean;
  reason: string;
}

/** 剥掉控制字符:它们不参与签名,否则同一份内容能算出多个载荷 */
function stripControl(s: string): string {
  return (s ?? '').replace(/[\t\r\n]/g, '').trim();
}

/**
 * 索引签名载荷:版本 + 每个条目一行(按 id 升序)。
 *
 * 行式、少即是多 —— 载荷越小,不同实现越容易算出同一个结果。
 * 不把 url 放进载荷:url 只是"去哪儿取",取回来的内容由 sha256 钉死。
 */
export function canonicalSkillIndexPayload(index: {
  version: string;
  skills: SkillMarketEntry[];
}): string {
  const entries = [...(index.skills ?? [])].sort((a, b) => {
    const x = stripControl(a.id);
    const y = stripControl(b.id);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const rows = entries.map((e) => [
    stripControl(e.id),
    stripControl(e.name),
    stripControl(e.version ?? ''),
    (e.sha256 ?? '').trim().toLowerCase()
  ].join('\t'));
  return ['hermes-skill-index-v1', (index.version ?? '').trim(), ...rows].join('\n');
}

/** 条目签名载荷 */
export function canonicalSkillPayload(entry: SkillMarketEntry): string {
  return [
    'hermes-skill-v1',
    stripControl(entry.id),
    stripControl(entry.version ?? ''),
    (entry.sha256 ?? '').trim().toLowerCase()
  ].join('\n');
}

function verifyWith(
  payload: string,
  signatureB64: string | undefined,
  keys: string[]
): SkillSignatureVerdict {
  const list = (keys ?? []).map((k) => (k ?? '').trim()).filter(Boolean);
  if (!list.length) return { verified: false, reason: '没有配置受信公钥,无法验证签名' };
  if (!signatureB64) return { verified: false, reason: '没有签名' };
  let sig: Buffer;
  try {
    sig = Buffer.from(signatureB64, 'base64');
  } catch {
    return { verified: false, reason: '签名不是合法的 base64' };
  }
  const payloadBuf = Buffer.from(payload, 'utf8');
  for (const pem of list) {
    try {
      if (verifySignature(null, payloadBuf, createPublicKey(pem), sig)) {
        return { verified: true, reason: '签名有效' };
      }
    } catch {
      // 这把钥匙解不开就试下一把
    }
  }
  return { verified: false, reason: '签名校验不通过(内容可能被改过)' };
}

export function verifySkillIndexSignature(
  index: SkillMarketIndex,
  trustedKeys: string[]
): SkillSignatureVerdict {
  const keys = (trustedKeys ?? []).filter((k) => (k ?? '').trim());
  if (!index?.signature) {
    if (!keys.length) return { verified: false, reason: '没有配置受信公钥,无法验证索引签名' };
    return { verified: false, reason: '索引没有签名' };
  }
  const v = verifyWith(canonicalSkillIndexPayload(index), index.signature, trustedKeys);
  return v.verified ? { verified: true, reason: '索引签名有效' } : v;
}

export function verifySkillEntrySignature(
  entry: SkillMarketEntry,
  trustedKeys: string[]
): SkillSignatureVerdict {
  const keys = (trustedKeys ?? []).filter((k) => (k ?? '').trim());
  if (!entry?.signature) {
    if (!keys.length) return { verified: false, reason: '没有配置受信公钥,无法验证签名' };
    return { verified: false, reason: '该条目没有作者签名' };
  }
  const v = verifyWith(canonicalSkillPayload(entry), entry.signature, trustedKeys);
  return v.verified ? { verified: true, reason: '作者签名有效' } : v;
}

/** 索引体积上限(512 KB) */
const MAX_INDEX_BYTES = 512 * 1024;
/** 技能文件体积上限(2 MB —— 技能是 markdown,不该有这么大) */
const MAX_SKILL_BYTES = 2 * 1024 * 1024;

/**
 * 拉取技能市场索引。
 *
 * 纪律与更新通道一致:只允许 http/https、有超时、
 * 先看 Content-Length 再读 body(别把超大响应整个读进内存)。
 */
export async function fetchSkillIndex(url: string, timeoutMs = 10000): Promise<SkillMarketIndex> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('技能市场地址不是合法 URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('技能市场只支持 http / https');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(u.toString(), {
      signal: controller.signal,
      headers: { accept: 'application/json' }
    });
    if (!res.ok) throw new Error('技能市场返回 ' + res.status);
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_INDEX_BYTES) {
      throw new Error('技能索引过大');
    }
    const text = await res.text();
    if (text.length > MAX_INDEX_BYTES) throw new Error('技能索引过大');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('技能市场返回的不是合法 JSON');
    }
    const obj = (json ?? {}) as Record<string, unknown>;
    const version = typeof obj['version'] === 'string' ? obj['version'].trim() : '';
    if (!version) throw new Error('技能索引缺少 version 字段');
    const rawSkills = Array.isArray(obj['skills']) ? obj['skills'] : [];
    const skills: SkillMarketEntry[] = [];
    for (const item of rawSkills) {
      const o = (item ?? {}) as Record<string, unknown>;
      const id = typeof o['id'] === 'string' ? o['id'].trim() : '';
      const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
      const entryUrl = typeof o['url'] === 'string' ? o['url'].trim() : '';
      const sha256 = typeof o['sha256'] === 'string' ? o['sha256'].trim().toLowerCase() : '';
      if (!id) throw new Error('技能索引里有条目缺少 id');
      if (!entryUrl) throw new Error('技能索引里有条目缺少 url');
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('技能索引里有条目的 sha256 不合法');
      skills.push({
        id,
        name: name || id,
        description: typeof o['description'] === 'string' ? o['description'] : '',
        version: typeof o['version'] === 'string' ? o['version'].trim() : '',
        url: entryUrl,
        sha256,
        signature: typeof o['signature'] === 'string' ? o['signature'] : undefined
      });
    }
    return {
      version,
      publisher: typeof obj['publisher'] === 'string' ? obj['publisher'] : '',
      signature: typeof obj['signature'] === 'string' ? obj['signature'] : undefined,
      skills
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 下载技能文件并校验 sha256。
 *
 * 哈希对不上就删文件:留着等于把一个被改过的内容交给用户。
 * 中断同样删 —— 半截的技能文件留着,文件名却和正版一模一样。
 */
export async function downloadSkillFile(
  entry: SkillMarketEntry,
  opts: { dir: string; timeoutMs?: number }
): Promise<{ ok: boolean; path?: string; expected?: string; actual?: string; reason?: string }> {
  const expected = (entry.sha256 ?? '').trim().toLowerCase();
  if (!expected) return { ok: false, reason: '条目里没有 sha256,无法校验' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60000);
  let res: Response;
  try {
    res = await fetch(entry.url, { signal: controller.signal, redirect: 'follow' });
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, reason: '下载失败:' + (err instanceof Error ? err.message : String(err)) };
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    return { ok: false, reason: '下载返回 ' + res.status };
  }
  const safe = (entry.id || 'skill').replace(/[^\w.-]/g, '_');
  const target = join(opts.dir, 'market-' + safe + '.md');
  try {
    await mkdir(opts.dir, { recursive: true });
    const hash = createHash('sha256');
    let size = 0;
    const body = Readable.fromWeb(res.body as never);
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_SKILL_BYTES) body.destroy(new Error('技能文件超过 2MB 上限'));
      else hash.update(chunk);
    });
    await pipeline(body, createWriteStream(target));
    const actual = hash.digest('hex');
    if (actual !== expected) {
      try { rmSync(target, { force: true }); } catch { /* 忽略 */ }
      return { ok: false, path: target, expected, actual, reason: 'sha256 不匹配,已删除下载文件' };
    }
    return { ok: true, path: target, expected, actual };
  } catch (err) {
    try { rmSync(target, { force: true }); } catch { /* 忽略 */ }
    return { ok: false, reason: '下载中断:' + (err instanceof Error ? err.message : String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

export interface SkillImportResult {
  ok: boolean;
  path?: string;
  name?: string;
  enabled?: boolean;
  reason?: string;
  trust?: string;
}

/**
 * 从市场导入一个技能。
 *
 * 三条硬规则都在这里落地:
 *  1. 索引没签名 → 条目必须自带有效签名,否则拒绝;
 *  2. sha256 对不上 → 拒绝(文件已被下载函数删掉);
 *  3. 同名但不是市场来源 → 拒绝,绝不覆盖用户自己写的技能。
 *
 * 导入的技能一律 enabled: false —— 技能正文会进模型上下文,
 * 等于给它指挥 Agent 的能力,用户读过再启用。
 */
export async function importSkillFromMarket(
  entry: SkillMarketEntry,
  opts: { skillsDir: string; indexVerified: boolean; trustedKeys: string[]; timeoutMs?: number }
): Promise<SkillImportResult> {
  let trust = '索引签名有效';
  if (!opts.indexVerified) {
    const v = verifySkillEntrySignature(entry, opts.trustedKeys);
    if (!v.verified) {
      return { ok: false, reason: '索引未签名,且该条目没有有效的作者签名:' + v.reason };
    }
    trust = '作者签名有效';
  } else if (entry.signature) {
    const v = verifySkillEntrySignature(entry, opts.trustedKeys);
    if (!v.verified) trust = '条目签名无效(索引签名已覆盖)';
  }

  const tmpDir = join(opts.skillsDir, '.market-tmp');
  const dl = await downloadSkillFile(entry, { dir: tmpDir, timeoutMs: opts.timeoutMs });
  if (!dl.ok || !dl.path) {
    return { ok: false, reason: dl.reason ?? '下载失败' };
  }

  let parsed: SkillFile;
  try {
    parsed = parseSkillMarkdown(readFileSync(dl.path, 'utf8'));
  } catch (err) {
    rmSync(dl.path, { force: true });
    return { ok: false, reason: '技能文件解析失败:' + (err instanceof Error ? err.message : String(err)) };
  }
  if (!parsed.name.trim()) {
    rmSync(dl.path, { force: true });
    return { ok: false, reason: '技能文件缺少 name' };
  }

  const skillDir = join(opts.skillsDir, slug(parsed.name));
  const target = join(skillDir, 'SKILL.md');

  // 不覆盖用户自己的技能:同名且来源不是市场 → 拒绝
  if (existsSync(target)) {
    let existingSource = '';
    try {
      existingSource = parseSkillMarkdown(readFileSync(target, 'utf8')).source ?? '';
    } catch {
      // 读不出来就当不是市场来源,保守拒绝
    }
    if (existingSource !== 'market') {
      rmSync(dl.path, { force: true });
      return {
        ok: false,
        reason: '已存在同名技能「' + parsed.name + '」,且不是从市场导入的 —— 请先删除或改名'
      };
    }
  }

  const meta: SkillFile = {
    ...parsed,
    enabled: false,
    source: 'market',
    sourceVersion: entry.version ?? '',
    signed: true
  };
  try {
    mkdirSync(skillDir, { recursive: true });
    const tmp = target + '.tmp';
    writeFileSync(tmp, renderSkillMarkdown(meta), 'utf8');
    renameSync(tmp, target);
    rmSync(dl.path, { force: true });
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  } catch (err) {
    try { rmSync(dl.path, { force: true }); } catch { /* 忽略 */ }
    return { ok: false, reason: '写入技能目录失败:' + (err instanceof Error ? err.message : String(err)) };
  }
  return { ok: true, path: target, name: parsed.name, enabled: false, trust };
}
