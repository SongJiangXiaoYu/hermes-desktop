import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifySkillIndexSignature } from '@hermes/core/skills/market';

const repoRoot = resolve(__dirname, '..', '..');
const script = join(repoRoot, 'scripts', 'make-skill-index.mjs');

function makeKeyDir(): { dir: string; publicKey: string } {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-relkey-'));
  const kp = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  writeFileSync(join(dir, 'release-private.pem'), kp.privateKey, 'utf8');
  writeFileSync(join(dir, 'release-public.pem'), kp.publicKey, 'utf8');
  return { dir, publicKey: kp.publicKey };
}

describe('发布脚本 make-skill-index.mjs', () => {
  it('生成的索引能被 Core 的验签逻辑认出来', () => {
    const keys = makeKeyDir();
    const work = mkdtempSync(join(tmpdir(), 'hermes-skillpub-'));
    const skillDir = join(work, '抽 PDF');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'),
      '---\nname: 抽 PDF\ndescription: 从 PDF 抽文本\n---\n\n正文', 'utf8');

    execFileSync(process.execPath, [
      script,
      '--skill', join(skillDir, 'SKILL.md'),
      '--url', 'https://cdn.example.com/skills/pdf.md',
      '--version', '2026-11-18',
      '--out', work
    ], {
      env: { ...process.env, HERMES_RELEASE_KEY_DIR: keys.dir },
      encoding: 'utf8'
    });

    const indexPath = join(work, 'skills-index.json');
    expect(existsSync(indexPath)).toBe(true);
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    expect(index.version).toBe('2026-11-18');
    expect(index.skills.length).toBe(1);
    expect(index.skills[0].name).toBe('抽 PDF');
    expect(index.skills[0].sha256).toMatch(/^[0-9a-f]{64}$/);

    // 关键:脚本与 Core 的载荷必须逐字节一致,否则客户端验不过
    const verdict = verifySkillIndexSignature(index, [keys.publicKey]);
    expect(verdict.verified).toBe(true);
  });

  it('索引被改过就验不过', () => {
    const keys = makeKeyDir();
    const work = mkdtempSync(join(tmpdir(), 'hermes-skillpub2-'));
    const skillDir = join(work, 'skill-a');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'),
      '---\nname: A\ndescription: d\n---\n\n正文', 'utf8');

    execFileSync(process.execPath, [
      script,
      '--skill', join(skillDir, 'SKILL.md'),
      '--url', 'https://cdn.example.com/skills/a.md',
      '--out', work
    ], {
      env: { ...process.env, HERMES_RELEASE_KEY_DIR: keys.dir },
      encoding: 'utf8'
    });

    const index = JSON.parse(readFileSync(join(work, 'skills-index.json'), 'utf8'));
    index.skills[0].sha256 = 'f'.repeat(64);
    expect(verifySkillIndexSignature(index, [keys.publicKey]).verified).toBe(false);
  });
});
