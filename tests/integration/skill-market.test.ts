import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';
import { canonicalSkillIndexPayload } from '@hermes/core/skills/market';

const SKILL_BODY = [
  '---',
  'name: 市场测试技能',
  'description: 用来验证市场导入链路',
  '---',
  '',
  '正文'
].join('\n');

let core: CoreHandle;
let base: string;
let skillsDir: string;
let publicKey: string;
let server: http.Server;
let indexUrl: string;
let unsignedIndexUrl: string;

const auth = () => ({ authorization: 'Bearer ' + core.token });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-it-mkt-'));
  skillsDir = join(dir, 'skills');

  const kp = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  publicKey = kp.publicKey;

  // 索引要等端口定下来才能填 url,所以先起服务再组装索引
  const payload = { signed: null as unknown, unsigned: null as unknown };
  server = http.createServer((req, res) => {
    if (req.url === '/skill.md') {
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end(SKILL_BODY);
      return;
    }
    if (req.url === '/index-unsigned.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload.unsigned));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload.signed));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const origin = 'http://127.0.0.1:' + port;

  const entry = {
    id: 'market-test',
    name: '市场测试技能',
    description: '用来验证市场导入链路',
    version: '1.0.0',
    url: origin + '/skill.md',
    sha256: createHash('sha256').update(SKILL_BODY).digest('hex')
  };
  const index = { version: '2026-11-18', publisher: 'test', skills: [entry] };
  payload.signed = {
    ...index,
    signature: sign(
      null, Buffer.from(canonicalSkillIndexPayload(index), 'utf8'), kp.privateKey
    ).toString('base64')
  };
  payload.unsigned = { ...index };

  indexUrl = origin + '/skills-index.json';
  unsignedIndexUrl = origin + '/index-unsigned.json';

  core = await startCore({
    dbFile: join(dir, 'it-market.db'),
    credentialsDir: join(dir, 'creds'),
    skillsDir
  });
  base = 'http://127.0.0.1:' + core.port;
});

afterAll(async () => {
  await core?.close();
  server?.close();
});

async function putSettings(patch: Record<string, unknown>): Promise<void> {
  const res = await fetch(base + '/api/settings', {
    method: 'PUT',
    headers: { ...auth(), 'content-type': 'application/json' },
    body: JSON.stringify(patch)
  });
  expect(res.status).toBe(200);
}

interface IndexBody {
  ok: boolean;
  error?: string;
  data: {
    index: { signature: { verified: boolean; reason: string } };
    skills: Array<{ id: string; trusted: boolean; trust: string; imported: boolean }>;
  };
}

describe('技能市场 API', () => {
  it('没配市场地址时如实说没配', async () => {
    const res = await fetch(base + '/api/skill-market/index', { headers: auth() });
    const body = await res.json() as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('市场');
  });

  it('索引签名有效时条目可信', async () => {
    await putSettings({ skillMarketUrl: indexUrl, skillTrustedKeys: [publicKey] });
    const res = await fetch(base + '/api/skill-market/index', { headers: auth() });
    const body = await res.json() as IndexBody;
    expect(body.ok).toBe(true);
    expect(body.data.index.signature.verified).toBe(true);
    expect(body.data.skills[0]!.id).toBe('market-test');
    expect(body.data.skills[0]!.trusted).toBe(true);
  });

  it('没配公钥时如实说未验证,不当成可信', async () => {
    await putSettings({ skillMarketUrl: indexUrl, skillTrustedKeys: [] });
    const res = await fetch(base + '/api/skill-market/index', { headers: auth() });
    const body = await res.json() as IndexBody;
    expect(body.data.index.signature.verified).toBe(false);
    expect(body.data.skills[0]!.trusted).toBe(false);
  });

  it('索引没签名且条目没签名时不可导入', async () => {
    await putSettings({ skillMarketUrl: unsignedIndexUrl, skillTrustedKeys: [publicKey] });
    const res = await fetch(base + '/api/skill-market/index', { headers: auth() });
    const body = await res.json() as IndexBody;
    expect(body.data.index.signature.verified).toBe(false);
    expect(body.data.skills[0]!.trusted).toBe(false);
    expect(body.data.skills[0]!.trust).toBe('未签名');
  });

  it('导入后技能落盘且默认禁用', async () => {
    await putSettings({ skillMarketUrl: indexUrl, skillTrustedKeys: [publicKey] });
    const res = await fetch(base + '/api/skill-market/import', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'market-test' })
    });
    const body = await res.json() as {
      ok: boolean;
      data: { ok: boolean; enabled?: boolean; trust?: string };
    };
    expect(body.ok).toBe(true);
    expect(body.data.ok).toBe(true);
    expect(body.data.enabled).toBe(false);

    const file = join(skillsDir, '市场测试技能', 'SKILL.md');
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('enabled: false');
    expect(text).toContain('source: market');
  });

  it('导入后技能出现在列表里,带着来源标记', async () => {
    const res = await fetch(base + '/api/skills', { headers: auth() });
    const body = await res.json() as {
      data: Array<{ name: string; source?: string; enabled: boolean; signed?: boolean }>;
    };
    const s = body.data.find((x) => x.name === '市场测试技能');
    expect(s).toBeTruthy();
    expect(s!.source).toBe('market');
    expect(s!.enabled).toBe(false);
    expect(s!.signed).toBe(true);
  });
});
