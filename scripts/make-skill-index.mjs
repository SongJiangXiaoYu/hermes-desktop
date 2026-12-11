/**
 * 生成技能市场索引(skills-index.json)并用发布私钥签名。
 *
 * 用法:
 *   node scripts/make-skill-index.mjs --skill <SKILL.md 路径> --url <下载地址>
 *   node scripts/make-skill-index.mjs --skill-dir <技能目录> --url-base <地址前缀>
 *   node scripts/make-skill-index.mjs --skill-dir skills/ --url-base https://cdn/skills/
 *
 * 密钥对与更新清单共用(%LOCALAPPDATA%\HermesRelease\),私钥绝不进仓库。
 * 公钥要填进应用「设置 → 应用 → 技能市场 → 受信公钥」。
 *
 * ⚠️ 签名载荷必须与 Core 侧**逐字节一致**:
 *   packages/core/src/skills/market.ts 的 canonicalSkillIndexPayload
 *   格式:hermes-skill-index-v1\n<版本>\n<id>\t<名称>\t<版本>\t<sha256>(按 id 升序)
 *   改这里必须同步改那边,否则客户端验不过。
 */
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

// 密钥目录:默认在用户数据目录,可用环境变量覆盖(测试与 CI 用)
const KEY_DIR = process.env.HERMES_RELEASE_KEY_DIR ??
  join(process.env.LOCALAPPDATA ?? '', 'HermesRelease');
const PRIV = join(KEY_DIR, 'release-private.pem');
const PUB = join(KEY_DIR, 'release-public.pem');

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** 控制字符不参与签名 —— 与 Core 侧 stripControl 保持一致 */
const stripControl = (s) => String(s ?? '').replace(/[\t\r\n]/g, '').trim();

/** 签名载荷:与 Core 的 canonicalSkillIndexPayload 完全一致 */
function canonicalIndexPayload(index) {
  const entries = [...index.skills].sort((a, b) => {
    const x = stripControl(a.id);
    const y = stripControl(b.id);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const rows = entries.map((e) => [
    stripControl(e.id),
    stripControl(e.name),
    stripControl(e.version ?? ''),
    String(e.sha256).trim().toLowerCase()
  ].join('\t'));
  return ['hermes-skill-index-v1', stripControl(index.version), ...rows].join('\n');
}

/** 从 SKILL.md 的 frontmatter 取 name / description */
function readFrontmatter(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const meta = {};
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
  }
  return meta;
}

if (args.includes('--help')) {
  console.log('用法:');
  console.log('  --skill <SKILL.md> --url <下载地址>');
  console.log('  --skill-dir <目录> --url-base <地址前缀>');
  console.log('  [--version <索引版本>] [--out <输出目录>]');
  process.exit(0);
}

if (!existsSync(PRIV)) {
  console.error('还没有发布私钥,先跑一次:node scripts/make-update-manifest.mjs --genkey');
  process.exit(1);
}

const version = (arg('--version') ?? new Date().toISOString().slice(0, 10)).trim();
const outDir = resolve(arg('--out') ?? process.cwd());

/** 待发布的技能:文件路径 + 下载地址 + id */
const pending = [];

const oneSkill = arg('--skill');
const oneUrl = arg('--url');
if (oneSkill) {
  if (!oneUrl) {
    console.error('--skill 必须配 --url');
    process.exit(1);
  }
  pending.push({ file: resolve(oneSkill), url: oneUrl, id: basename(resolve(oneSkill, '..')) });
}

const skillDir = arg('--skill-dir');
const urlBase = arg('--url-base');
if (skillDir) {
  if (!urlBase) {
    console.error('--skill-dir 必须配 --url-base');
    process.exit(1);
  }
  const base = resolve(skillDir);
  const dirs = readdirSync(base).filter((d) => {
    try { return statSync(join(base, d)).isDirectory(); } catch { return false; }
  });
  for (const d of dirs) {
    const file = join(base, d, 'SKILL.md');
    if (!existsSync(file)) continue;
    pending.push({ file, url: urlBase.replace(/\/$/, '') + '/' + d + '/SKILL.md', id: d });
  }
}

if (!pending.length) {
  console.error('没找到要发布的技能。');
  console.error('用法:--skill <SKILL.md> --url <地址>,或 --skill-dir <目录> --url-base <前缀>');
  process.exit(1);
}

const skills = pending.map((p) => {
  const text = readFileSync(p.file, 'utf8');
  const meta = readFrontmatter(text);
  const name = (meta['name'] ?? '').trim();
  if (!name) {
    console.error('SKILL.md 缺少 name:' + p.file);
    process.exit(1);
  }
  return {
    id: stripControl(p.id),
    name,
    description: (meta['description'] ?? '').trim(),
    version: (meta['version'] ?? '').trim() || '1.0.0',
    url: p.url,
    sha256: createHash('sha256').update(readFileSync(p.file)).digest('hex')
  };
});

const index = { version, publisher: arg('--publisher') ?? 'Hermes', skills };
index.signature = sign(
  null,
  Buffer.from(canonicalIndexPayload(index), 'utf8'),
  createPrivateKey(readFileSync(PRIV, 'utf8'))
).toString('base64');

mkdirSync(outDir, { recursive: true });
const file = join(outDir, 'skills-index.json');
writeFileSync(file, JSON.stringify(index, null, 2), 'utf8');

console.log('索引已写入:' + file);
console.log('条目数:' + skills.length);
console.log('');
console.log('把下面的公钥贴进应用「设置 → 应用 → 技能市场 → 受信公钥」:');
console.log(readFileSync(PUB, 'utf8'));
