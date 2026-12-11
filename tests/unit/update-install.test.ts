import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalUpdatePayload, installDownloadedUpdate } from '@hermes/core/app/update';
import { generateKeyPairSync, sign } from 'node:crypto';

function keypair() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
}

describe('更新安装(校验后才启动安装器)', () => {
  it('文件不在 → 拒绝', async () => {
    const r = await installDownloadedUpdate({
      manifest: { version: '9.9.9', sha256: 'a'.repeat(64) },
      file: join(tmpdir(), '不存在的安装包.exe')
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('重新下载');
  });

  it('sha256 对不上 → 拒绝,不启动安装器', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-upd-'));
    const file = join(dir, 'setup.exe');
    writeFileSync(file, '假装是安装包', 'utf8');
    const { publicKey, privateKey } = keypair();
    const manifest = { version: '9.9.9', sha256: 'b'.repeat(64), url: 'https://x/setup.exe' };
    const signature = sign(
      null, Buffer.from(canonicalUpdatePayload(manifest), 'utf8'), privateKey
    ).toString('base64');
    const r = await installDownloadedUpdate({
      manifest: { ...manifest, signature },
      file,
      publicKey
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('sha256');
  });

  it('清单签名不过 → 拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-upd2-'));
    const file = join(dir, 'setup.exe');
    const body = '假装是安装包';
    writeFileSync(file, body, 'utf8');
    const sha = createHash('sha256').update(body).digest('hex');
    const { publicKey, privateKey } = keypair();
    const manifest = { version: '9.9.9', sha256: sha, url: 'https://x/setup.exe' };
    // 用别的密钥签 → 验不过
    const other = keypair();
    const badSig = sign(
      null, Buffer.from(canonicalUpdatePayload(manifest), 'utf8'), other.privateKey
    ).toString('base64');
    const r = await installDownloadedUpdate({
      manifest: { ...manifest, signature: badSig },
      file,
      publicKey
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('签名');
  });

  it('校验都过就启动安装器', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-upd3-'));
    const file = join(dir, 'setup.exe');
    // 拿一个真实存在的 exe 当安装器:它认得 /S 会直接报错退出,无害
    copyFileSync(join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'cmd.exe'), file);
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    const { publicKey, privateKey } = keypair();
    const manifest = { version: '9.9.9', sha256: sha, url: 'https://x/setup.exe' };
    const signature = sign(
      null, Buffer.from(canonicalUpdatePayload(manifest), 'utf8'), privateKey
    ).toString('base64');
    const r = await installDownloadedUpdate({
      manifest: { ...manifest, signature },
      file,
      installDir: dir,
      publicKey
    });
    expect(r.ok).toBe(true);
  });

  it('没配公钥 → 拒绝安装(签名是强制的,绝不降级到只验 sha256)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-upd4-'));
    const file = join(dir, 'setup.exe');
    copyFileSync(join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'cmd.exe'), file);
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    const r = await installDownloadedUpdate({
      manifest: { version: '9.9.9', sha256: sha, url: 'https://x/setup.exe' },
      file,
      installDir: dir
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('公钥');
  });

  it('清单没签名 → 即便配了公钥也拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-upd5-'));
    const file = join(dir, 'setup.exe');
    copyFileSync(join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'cmd.exe'), file);
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    const { publicKey } = keypair();
    const r = await installDownloadedUpdate({
      manifest: { version: '9.9.9', sha256: sha, url: 'https://x/setup.exe' },
      file,
      installDir: dir,
      publicKey
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('签名');
  });
});