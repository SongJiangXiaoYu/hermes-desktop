import { describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import {
  parseVersion, compareVersions, fetchManifest, checkForUpdate,
  verifyUpdateSignature, canonicalUpdatePayload, downloadAndVerify
} from '@hermes/core/app/update';

function startManifestServer(
  body: string,
  status = 200
): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve({
        url: 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0) + '/latest.json',
        close: () => server.close()
      });
    });
  });
}

describe('版本号解析与比较', () => {
  it('容忍 v 前缀与缺省位', () => {
    expect(parseVersion('v1.2.3')?.nums).toEqual([1, 2, 3]);
    expect(parseVersion('1.2')?.nums).toEqual([1, 2, 0]);
    expect(parseVersion('0.1.0')?.nums).toEqual([0, 1, 0]);
  });

  it('空串解析失败', () => {
    expect(parseVersion('')).toBeNull();
    expect(parseVersion('   ')).toBeNull();
  });

  it('按主次版本号比较', () => {
    expect(compareVersions('0.2.0', '0.1.9')).toBeGreaterThan(0);
    expect(compareVersions('0.1.9', '0.2.0')).toBeLessThan(0);
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0')).toBe(0);
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
  });

  it('预发布版排在正式版之前', () => {
    expect(compareVersions('0.2.0-beta.1', '0.2.0')).toBeLessThan(0);
    expect(compareVersions('0.2.0', '0.2.0-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('0.2.0-beta.2', '0.2.0-beta.1')).toBeGreaterThan(0);
  });
});

describe('更新清单拉取', () => {
  it('拒绝非 http(s) 协议', async () => {
    await expect(fetchManifest('file:///C:/Windows/win.ini')).rejects.toThrow(/http/);
  });

  it('拒绝非法 URL', async () => {
    await expect(fetchManifest('这不是地址')).rejects.toThrow(/URL/);
  });

  it('清单缺 version 字段时报错', async () => {
    const fake = await startManifestServer(JSON.stringify({ notes: '没有版本号' }));
    try {
      await expect(fetchManifest(fake.url)).rejects.toThrow(/version/);
    } finally {
      fake.close();
    }
  });

  it('清单不是 JSON 时报错', async () => {
    const fake = await startManifestServer('这不是 json');
    try {
      await expect(fetchManifest(fake.url)).rejects.toThrow(/JSON/);
    } finally {
      fake.close();
    }
  });

  it('HTTP 非 2xx 报错', async () => {
    const fake = await startManifestServer('{}', 500);
    try {
      await expect(fetchManifest(fake.url)).rejects.toThrow(/500/);
    } finally {
      fake.close();
    }
  });

  it('正常清单能被解析', async () => {
    const fake = await startManifestServer(JSON.stringify({
      version: '0.3.0', url: 'https://example.com/setup.exe', notes: '修了登录', channel: 'stable'
    }));
    try {
      const m = await fetchManifest(fake.url);
      expect(m.version).toBe('0.3.0');
      expect(m.notes).toBe('修了登录');
      expect(m.channel).toBe('stable');
    } finally {
      fake.close();
    }
  });
});

describe('检查更新', () => {
  it('没配更新源时如实说没配,而不是谎称已是最新', async () => {
    const r = await checkForUpdate('0.1.0', '');
    expect(r.ok).toBe(false);
    expect(r.hasUpdate).toBe(false);
    expect(r.error).toContain('更新源');
  });

  it('源里有更高版本时报告有更新', async () => {
    const fake = await startManifestServer(JSON.stringify({
      version: '0.9.0', url: 'https://example.com/setup.exe'
    }));
    try {
      const r = await checkForUpdate('0.1.0', fake.url);
      expect(r.ok).toBe(true);
      expect(r.hasUpdate).toBe(true);
      expect(r.latest).toBe('0.9.0');
      expect(r.current).toBe('0.1.0');
      expect(r.url).toBe('https://example.com/setup.exe');
    } finally {
      fake.close();
    }
  });

  it('源里版本更低或相等时报告无更新', async () => {
    const fake = await startManifestServer(JSON.stringify({ version: '0.1.0' }));
    try {
      const r = await checkForUpdate('0.1.0', fake.url);
      expect(r.ok).toBe(true);
      expect(r.hasUpdate).toBe(false);
    } finally {
      fake.close();
    }
  });

  it('源连不上时 ok=false 且带错误信息', async () => {
    const r = await checkForUpdate('0.1.0', 'http://127.0.0.1:1/latest.json');
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
});

describe('清单签名与下载校验(规格 §8)', () => {
  it('发布方签的清单能被公钥验证通过', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const manifest = {
      version: '1.2.0',
      url: 'https://example.com/setup.exe',
      sha256: 'a'.repeat(64)
    };
    const signature = sign(
      null,
      Buffer.from(canonicalUpdatePayload(manifest), 'utf8'),
      privateKey
    ).toString('base64');
    const verdict = verifyUpdateSignature({ ...manifest, signature }, publicKey);
    expect(verdict.verified).toBe(true);
  });

  it('清单被改过就验不过', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const manifest = {
      version: '1.2.0',
      url: 'https://example.com/setup.exe',
      sha256: 'a'.repeat(64)
    };
    const signature = sign(
      null,
      Buffer.from(canonicalUpdatePayload(manifest), 'utf8'),
      privateKey
    ).toString('base64');
    // 攻击者把下载地址换成自己的
    const tampered = { ...manifest, url: 'https://evil.example/setup.exe', signature };
    expect(verifyUpdateSignature(tampered, publicKey).verified).toBe(false);
  });

  it('没配公钥就说清楚,不能假装验过了', () => {
    const v = verifyUpdateSignature({ version: '1.0.0', signature: 'x' }, '');
    expect(v.verified).toBe(false);
    expect(v.reason).toContain('公钥');
  });

  it('下载后 sha256 对得上才算好', async () => {
    const body = 'hello installer';
    const sha = createHash('sha256').update(body).digest('hex');
    const fake = await startManifestServer(body);
    try {
      const dir = mkdtempSync(join(tmpdir(), 'hermes-dl-'));
      const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
      });
      const manifest = { version: '1.0.0', url: fake.url, sha256: sha };
      const signature = sign(
        null, Buffer.from(canonicalUpdatePayload(manifest), 'utf8'), privateKey
      ).toString('base64');
      const verdict = await downloadAndVerify(
        { ...manifest, signature },
        { dir, publicKey }
      );
      expect(verdict.ok).toBe(true);
      expect(verdict.actual).toBe(sha);
      expect(existsSync(verdict.path!)).toBe(true);
    } finally {
      fake.close();
    }
  });

  it('没配公钥就拒绝下载(签名强制,不降级到只验 sha256)', async () => {
    const body = 'hello installer';
    const sha = createHash('sha256').update(body).digest('hex');
    const fake = await startManifestServer(body);
    try {
      const dir = mkdtempSync(join(tmpdir(), 'hermes-dl3-'));
      const verdict = await downloadAndVerify(
        { version: '1.0.0', url: fake.url, sha256: sha },
        { dir }
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toContain('公钥');
    } finally {
      fake.close();
    }
  });

  it('下载地址必须是 https(loopback 除外)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-dl4-'));
    const verdict = await downloadAndVerify(
      {
        version: '1.0.0',
        url: 'http://evil.example/setup.exe',
        sha256: 'a'.repeat(64),
        signature: 'x'
      },
      { dir, publicKey: 'a-public-key' }
    );
    expect(verdict.ok).toBe(false);
  });

  it('sha256 对不上就把文件删掉,不能把坏包留给用户', async () => {
    const fake = await startManifestServer('tampered');
    try {
      const dir = mkdtempSync(join(tmpdir(), 'hermes-dl2-'));
      const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
      });
      const manifest = { version: '1.0.0', url: fake.url, sha256: 'b'.repeat(64) };
      const signature = sign(
        null, Buffer.from(canonicalUpdatePayload(manifest), 'utf8'), privateKey
      ).toString('base64');
      const verdict = await downloadAndVerify(
        { ...manifest, signature },
        { dir, publicKey }
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.path ? existsSync(verdict.path) : false).toBe(false);
    } finally {
      fake.close();
    }
  });
});
