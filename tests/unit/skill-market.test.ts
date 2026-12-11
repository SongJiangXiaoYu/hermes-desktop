import { describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import {
  canonicalSkillIndexPayload, canonicalSkillPayload,
  verifySkillIndexSignature, verifySkillEntrySignature,
  fetchSkillIndex, downloadSkillFile, importSkillFromMarket
} from '@hermes/core/skills/market';

function keypair() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
}

describe('技能市场签名原语', () => {
  it('索引载荷确定性:同内容两次生成一致', () => {
    const index = { version: 'v', skills: [
      { id: 'a', name: 'A', version: '1', url: 'u', sha256: 'aa' },
      { id: 'b', name: 'B', version: '1', url: 'u', sha256: 'bb' }
    ] };
    expect(canonicalSkillIndexPayload(index)).toBe(canonicalSkillIndexPayload(index));
  });

  it('索引载荷与条目顺序无关(按 id 排序)', () => {
    const a = { id: 'a', name: 'A', version: '1', url: 'u', sha256: 'aa' };
    const b = { id: 'b', name: 'B', version: '1', url: 'u', sha256: 'bb' };
    expect(canonicalSkillIndexPayload({ version: 'v', skills: [a, b] }))
      .toBe(canonicalSkillIndexPayload({ version: 'v', skills: [b, a] }));
  });

  it('索引被签过就能验过', () => {
    const { publicKey, privateKey } = keypair();
    const index = { version: 'v', skills: [
      { id: 'a', name: 'A', version: '1', url: 'u', sha256: 'aa' }
    ] };
    const signature = sign(
      null, Buffer.from(canonicalSkillIndexPayload(index), 'utf8'), privateKey
    ).toString('base64');
    expect(verifySkillIndexSignature({ ...index, signature }, [publicKey]).verified).toBe(true);
  });

  it('索引被改过就验不过', () => {
    const { publicKey, privateKey } = keypair();
    const index = { version: 'v', skills: [
      { id: 'a', name: 'A', version: '1', url: 'u', sha256: 'aa' }
    ] };
    const signature = sign(
      null, Buffer.from(canonicalSkillIndexPayload(index), 'utf8'), privateKey
    ).toString('base64');
    const tampered = { ...index, skills: [{ ...index.skills[0]!, sha256: 'bb' }], signature };
    expect(verifySkillIndexSignature(tampered, [publicKey]).verified).toBe(false);
  });

  it('没配公钥就说没配,不能装作验过了', () => {
    const v = verifySkillIndexSignature({ version: 'v', skills: [], signature: 'x' }, []);
    expect(v.verified).toBe(false);
    expect(v.reason).toContain('公钥');
  });

  it('条目签名独立于索引签名', () => {
    const { publicKey, privateKey } = keypair();
    const entry = { id: 'a', name: 'A', version: '1', url: 'u', sha256: 'aa' };
    const signature = sign(
      null, Buffer.from(canonicalSkillPayload(entry), 'utf8'), privateKey
    ).toString('base64');
    expect(verifySkillEntrySignature({ ...entry, signature }, [publicKey]).verified).toBe(true);
    expect(verifySkillEntrySignature(entry, [publicKey]).verified).toBe(false);
  });
});

function serve(body: string, status = 200): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve({
        url: 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0) + '/skills-index.json',
        close: () => server.close()
      });
    });
  });
}

describe('拉取索引与下载校验', () => {
  it('拒绝非 http(s) 协议', async () => {
    await expect(fetchSkillIndex('file:///C:/Windows/win.ini')).rejects.toThrow(/http/);
  });

  it('索引缺 version 报错', async () => {
    const s = await serve(JSON.stringify({ skills: [] }));
    try {
      await expect(fetchSkillIndex(s.url)).rejects.toThrow(/version/);
    } finally { s.close(); }
  });

  it('条目缺 sha256 报错', async () => {
    const s = await serve(JSON.stringify({ version: 'v', skills: [{ id: 'a', name: 'A', url: 'u' }] }));
    try {
      await expect(fetchSkillIndex(s.url)).rejects.toThrow(/sha256/);
    } finally { s.close(); }
  });

  it('正常索引能解析', async () => {
    const s = await serve(JSON.stringify({ version: 'v', publisher: 'p', skills: [
      { id: 'a', name: 'A', version: '1', url: 'https://x/a.md', sha256: 'a'.repeat(64) }
    ] }));
    try {
      const idx = await fetchSkillIndex(s.url);
      expect(idx.version).toBe('v');
      expect(idx.skills.length).toBe(1);
      expect(idx.skills[0]!.id).toBe('a');
    } finally { s.close(); }
  });

  it('下载后 sha256 对得上才算好', async () => {
    const body = 'hello skill';
    const sha = createHash('sha256').update(body).digest('hex');
    const s = await serve(body);
    try {
      const dir = mkdtempSync(join(tmpdir(), 'hermes-sk-'));
      const r = await downloadSkillFile({ id: 'a', name: 'A', url: s.url, sha256: sha }, { dir });
      expect(r.ok).toBe(true);
      expect(existsSync(r.path!)).toBe(true);
    } finally { s.close(); }
  });

  it('sha256 对不上就把文件删掉', async () => {
    const s = await serve('tampered');
    try {
      const dir = mkdtempSync(join(tmpdir(), 'hermes-sk2-'));
      const r = await downloadSkillFile({ id: 'a', name: 'A', url: s.url, sha256: 'b'.repeat(64) }, { dir });
      expect(r.ok).toBe(false);
      expect(r.path ? existsSync(r.path) : false).toBe(false);
    } finally { s.close(); }
  });
});

describe('导入技能', () => {
  it('索引未签名且条目无签名 → 拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-imp-'));
    const r = await importSkillFromMarket(
      { id: 'a', name: 'A', url: 'http://127.0.0.1:1/a.md', sha256: 'a'.repeat(64) },
      { skillsDir: dir, indexVerified: false, trustedKeys: [] }
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('签名');
  });

  it('导入后写盘且默认禁用', async () => {
    const body = '---\nname: 市场技能\ndescription: d\n---\n\n正文';
    const sha = createHash('sha256').update(body).digest('hex');
    const s = await serve(body);
    const dir = mkdtempSync(join(tmpdir(), 'hermes-imp2-'));
    try {
      const r = await importSkillFromMarket(
        { id: 'market-skill', name: '市场技能', url: s.url, sha256: sha },
        { skillsDir: dir, indexVerified: true, trustedKeys: [] }
      );
      expect(r.ok).toBe(true);
      expect(r.enabled).toBe(false);
      const file = join(dir, '市场技能', 'SKILL.md');
      expect(existsSync(file)).toBe(true);
      const text = readFileSync(file, 'utf8');
      expect(text).toContain('enabled: false');
      expect(text).toContain('source: market');
    } finally { s.close(); }
  });

  it('同名且不是市场来源 → 拒绝,不覆盖', async () => {
    const body = '---\nname: 我写的\ndescription: d\n---\n\n新正文';
    const sha = createHash('sha256').update(body).digest('hex');
    const s = await serve(body);
    const dir = mkdtempSync(join(tmpdir(), 'hermes-imp3-'));
    try {
      mkdirSync(join(dir, '我写的'), { recursive: true });
      writeFileSync(join(dir, '我写的', 'SKILL.md'),
        '---\nname: 我写的\ndescription: d\n---\n\n旧正文', 'utf8');
      const r = await importSkillFromMarket(
        { id: 'mine', name: '我写的', url: s.url, sha256: sha },
        { skillsDir: dir, indexVerified: true, trustedKeys: [] }
      );
      expect(r.ok).toBe(false);
      expect(readFileSync(join(dir, '我写的', 'SKILL.md'), 'utf8')).toContain('旧正文');
    } finally { s.close(); }
  });

  it('同名但来自市场 → 覆盖升级', async () => {
    const body = '---\nname: 市场技能\ndescription: d\n---\n\n新版本';
    const sha = createHash('sha256').update(body).digest('hex');
    const s = await serve(body);
    const dir = mkdtempSync(join(tmpdir(), 'hermes-imp4-'));
    try {
      mkdirSync(join(dir, '市场技能'), { recursive: true });
      writeFileSync(join(dir, '市场技能', 'SKILL.md'),
        '---\nname: 市场技能\ndescription: d\nsource: market\n---\n\n旧版本', 'utf8');
      const r = await importSkillFromMarket(
        { id: 'm2', name: '市场技能', url: s.url, sha256: sha },
        { skillsDir: dir, indexVerified: true, trustedKeys: [] }
      );
      expect(r.ok).toBe(true);
      expect(readFileSync(join(dir, '市场技能', 'SKILL.md'), 'utf8')).toContain('新版本');
    } finally { s.close(); }
  });

  it('sha256 对不上 → 拒绝,不留文件', async () => {
    const s = await serve('tampered');
    const dir = mkdtempSync(join(tmpdir(), 'hermes-imp5-'));
    try {
      const r = await importSkillFromMarket(
        { id: 'x', name: '坏包', url: s.url, sha256: 'b'.repeat(64) },
        { skillsDir: dir, indexVerified: true, trustedKeys: [] }
      );
      expect(r.ok).toBe(false);
      expect(existsSync(join(dir, '坏包', 'SKILL.md'))).toBe(false);
    } finally { s.close(); }
  });
});
