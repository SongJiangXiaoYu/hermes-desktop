/**
 * 生成更新清单(latest.json)并用发布私钥签名。
 *
 * 用法:
 *   node scripts/make-update-manifest.mjs --genkey
 *   node scripts/make-update-manifest.mjs --setup <安装包> --url <下载地址> [--notes 说明]
 *
 * 密钥对放在 %LOCALAPPDATA%\\HermesRelease\\ —— 私钥绝不进仓库。
 * 公钥要填进应用「设置 → 应用 → 发布公钥」,应用据此验证清单签名。
 *
 * 签名载荷与 Core 的 canonicalUpdatePayload 完全一致:
 *   hermes-update-v1\\n<版本>\\n<sha256>\\n<url>
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const KEY_DIR = join(process.env.LOCALAPPDATA ?? '', 'HermesRelease');
const PRIV = join(KEY_DIR, 'release-private.pem');
const PUB = join(KEY_DIR, 'release-public.pem');

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function genKey() {
  mkdirSync(KEY_DIR, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  writeFileSync(PRIV, privateKey, 'utf8');
  writeFileSync(PUB, publicKey, 'utf8');
  console.log('私钥:' + PRIV);
  console.log('公钥:' + PUB);
  console.log('\n把公钥内容贴到应用「设置 → 应用 → 发布公钥」:');
  console.log(publicKey);
}

if (args.includes('--genkey')) {
  genKey();
  process.exit(0);
}

const setupPath = arg('--setup');
const url = arg('--url');
const notes = arg('--notes') ?? '';
const channel = arg('--channel') ?? 'stable';
const out = arg('--out') ?? resolve(process.cwd(), 'release-manifest');

if (!setupPath || !url) {
  console.error('用法:--setup <安装包路径> --url <下载地址> [--notes 说明] [--channel stable]');
  process.exit(1);
}
if (!existsSync(setupPath)) {
  console.error('找不到安装包:' + setupPath);
  process.exit(1);
}
if (!existsSync(PRIV)) {
  console.error('还没有发布私钥,先跑一次 --genkey');
  process.exit(1);
}

const version = (arg('--version') ?? '0.1.2').trim();
const sha256 = createHash('sha256').update(readFileSync(setupPath)).digest('hex');

const manifest = {
  version,
  url,
  sha256,
  notes,
  channel,
  publishedAt: new Date().toISOString()
};

// 签名载荷:与 Core 的 canonicalUpdatePayload 保持一致
const payload = ['hermes-update-v1', version, sha256, url].join('\n');
const signature = sign(null, Buffer.from(payload, 'utf8'),
  createPrivateKey(readFileSync(PRIV, 'utf8'))).toString('base64');

manifest.signature = signature;

mkdirSync(out, { recursive: true });
const file = join(out, 'latest.json');
writeFileSync(file, JSON.stringify(manifest, null, 2), 'utf8');
console.log('清单已写入:' + file);
console.log(JSON.stringify(manifest, null, 2));