import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';

const NL = String.fromCharCode(10);
const GEN_MARK = '可复用的做法';

/** 假 provider:先发 3 次工具调用(3 种类型),再给最终结论;技能生成请求单独识别。 */
function startFakeProvider(
  opts?: { failFile?: string }
): Promise<{ url: string; close: () => void }> {
  let turn = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown) => { res.write('data: ' + JSON.stringify(o) + NL + NL); };
      send({ type: 'message_start', message: { usage: { input_tokens: 8, output_tokens: 0 } } });

      // 技能生成请求:模型写 SKILL.md
      if (body.includes(GEN_MARK)) {
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
        const skill = [
          '---',
          'name: 读取项目配置',
          'description: 找到并读出项目的主配置',
          'tags: tools:read_file, tools:grep',
          'tools: read_file, grep',
          'auto: true',
          'enabled: true',
          '---',
          '',
          '## 步骤',
          '1. glob 找配置文件',
          '2. read_file 读出来'
        ].join('\n');
        for (const ch of skill) {
          send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ch } });
        }
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } });
        send({ type: 'message_stop' });
        res.end();
        return;
      }

      turn++;
      const tools = [
        { id: 'toolu_a', name: 'read_file', input: JSON.stringify({ path: opts?.failFile ?? 'config.json' }) },
        { id: 'toolu_b', name: 'grep', input: '{"pattern":"port"}' },
        { id: 'toolu_c', name: 'list_dir', input: '{}' }
      ];
      if (turn <= 3) {
        const t = tools[turn - 1]!;
        send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: t.id, name: t.name } });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: t.input } });
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } });
      } else {
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '配置已读完,端口在 config.json 里。' } });
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } });
      }
      send({ type: 'message_stop' });
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      resolve({ url: 'http://127.0.0.1:' + port, close: () => server.close() });
    });
  });
}

describe('技能自生成(M4)', () => {
  let core: CoreHandle;
  let fake: { url: string; close: () => void };
  let failing: { url: string; close: () => void };
  let dir: string;
  let skillDir: string;
  const auth = () => ({ authorization: 'Bearer ' + core.token });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-skill-int-'));
    skillDir = join(dir, 'skills');
    fake = await startFakeProvider();
    // 失败任务用的假 provider:读一个不存在的文件
    failing = await startFakeProvider({ failFile: '不存在的文件.json' });
    core = await startCore({
      dbFile: join(dir, 'it-skill.db'),
      credentialsDir: join(dir, 'creds'),
      workspaceRoot: dir,
      skillsDir: skillDir
    });
    core.credentials.set('minimax', 'test-key');
    // 任务要真的成功:工具失败的任务按规格 §3.5.1 是不该写技能的
    writeFileSync(join(dir, 'config.json'), '{"port": 8080}', 'utf8');
  });

  afterAll(async () => {
    fake?.close();
    failing?.close();
    await core?.close();
  });

  const mkSession = async (title: string): Promise<string> => {
    const created = await fetch('http://127.0.0.1:' + core.port + '/api/sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ title })
    });
    const cb = await created.json() as { data: { id: string } };
    return cb.data.id;
  };

  /**
   * 技能自生成是**后台的活**(R2 最终修复波:它不再挡住这一轮收尾)——
   * 所以等的是「技能写完了」这条事件,不是「这一轮跑完了」。
   *
   * 返回有没有生成:那一轮本来就不该生成技能时(相似任务、否定信号)，
   * 事件不会来 —— 那是**预期**,不能当失败。
   */
  const waitForSkillEvent = (timeoutMs = 1500): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => { off(); resolve(false); }, timeoutMs);
      const off = core.bus.subscribe((e) => {
        if (e.event.kind === 'skill_generated') {
          clearTimeout(timer);
          off();
          resolve(true);
        }
      });
    });

  const runTask = async (sid: string): Promise<boolean> => {
    // **先订阅再跑**:技能生成是后台的,跑完再订阅可能已经错过那条事件。
    const skillDone = waitForSkillEvent();
    await core.runner.run({
      sessionId: sid,
      primary: { id: 'minimax', apiKey: 'test-key', baseUrl: fake.url, model: 'MiniMax-M3.1-Flash' }
    });
    return await skillDone;
  };

  it('非平凡任务成功后自动生成技能,并落 SKILL.md 文件', async () => {
    const sid = await mkSession('技能生成');
    // 技能自生成在后台跑:事件到了才算写完
    expect(await runTask(sid)).toBe(true);

    const res = await fetch('http://127.0.0.1:' + core.port + '/api/skills', { headers: auth() });
    const body = await res.json() as {
      ok: boolean;
      data: Array<{ name: string; auto: boolean; enabled: boolean; body: string; hitCount: number }>;
    };
    expect(body.ok).toBe(true);
    expect(body.data.length).toBe(1);
    expect(body.data[0]!.name).toBe('读取项目配置');
    expect(body.data[0]!.auto).toBe(true);
    expect(body.data[0]!.body).toContain('步骤');
    expect(existsSync(join(skillDir, '读取项目配置', 'SKILL.md'))).toBe(true);
  });

  it('任务失败(工具报错)时不生成技能', async () => {
    // 规格 §3.5.1:失败任务一律不写技能,免得把错误经验固化成"经验"
    const before = await fetch('http://127.0.0.1:' + core.port + '/api/skills', { headers: auth() });
    const beforeBody = await before.json() as { data: Array<{ name: string }> };
    const sid = await mkSession('失败任务');
    await core.runner.run({
      sessionId: sid,
      primary: { id: 'minimax', apiKey: 'test-key', baseUrl: failing.url, model: 'MiniMax-M3.1-Flash' }
    });
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/skills', { headers: auth() });
    const body = await res.json() as { data: Array<{ name: string }> };
    // 技能数不能变多:失败任务不许再沉淀一条
    expect(body.data.length).toBe(beforeBody.data.length);
  });

  it('相似任务不重复生成', async () => {
    const sid = await mkSession('技能查重');
    await runTask(sid);
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/skills', { headers: auth() });
    const body = await res.json() as { data: unknown[] };
    expect(body.data.length).toBe(1);
  });

  it('用户表达否定时不生成技能', async () => {
    const sid = await mkSession('否定信号');
    await fetch('http://127.0.0.1:' + core.port + '/api/sessions/' + sid + '/messages', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'user', content: '不对,重来' })
    });
    await runTask(sid);
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/skills', { headers: auth() });
    const body = await res.json() as { data: unknown[] };
    // 已有 1 条(第一条测试生成的),不应该因为否定信号再生成新的
    expect(body.data.length).toBe(1);
  });

  it('失败任务不生成技能', async () => {
    const failing = await startFakeProvider();
    const other = await startCore({
      dbFile: join(dir, 'it-skill-fail.db'),
      credentialsDir: join(dir, 'creds2'),
      workspaceRoot: dir,
      skillsDir: join(dir, 'skills-fail')
    });
    other.credentials.set('minimax', 'test-key');
    const created = await fetch('http://127.0.0.1:' + other.port + '/api/sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + other.token, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '失败任务' })
    });
    const cb = await created.json() as { data: { id: string } };
    // 指向一个不存在的上游 → provider 报错 → 任务失败
    await other.runner.run({
      sessionId: cb.data.id,
      primary: { id: 'minimax', apiKey: 'test-key', baseUrl: 'http://127.0.0.1:1', model: 'MiniMax-M3.1-Flash' }
    });
    const res = await fetch('http://127.0.0.1:' + other.port + '/api/skills', {
      headers: { authorization: 'Bearer ' + other.token }
    });
    const body = await res.json() as { data: unknown[] };
    expect(body.data.length).toBe(0);
    await other.close();
    failing.close();
  });

  it('技能能被检索到(注入前先查到)', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/skills?q=' + encodeURIComponent('读取配置'), {
      headers: auth()
    });
    const body = await res.json() as { data: Array<{ name: string; percent: number }> };
    expect(body.data.length).toBe(1);
    expect(body.data[0]!.name).toBe('读取项目配置');
    expect(body.data[0]!.percent).toBeGreaterThan(0);
  });

  it('技能可手动新增、编辑、禁用、删除', async () => {
    const created = await fetch('http://127.0.0.1:' + core.port + '/api/skills', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ name: '手工技能', description: '手动写的', body: '步骤 1' })
    });
    expect(created.status).toBe(201);
    const cb = await created.json() as { data: { id: number } };

    const edited = await fetch('http://127.0.0.1:' + core.port + '/api/skills/' + cb.data.id, {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ description: '改过了', enabled: false })
    });
    expect(edited.status).toBe(200);
    const eb = await edited.json() as { data: { description: string; enabled: boolean } };
    expect(eb.data.description).toBe('改过了');
    expect(eb.data.enabled).toBe(false);

    const del = await fetch('http://127.0.0.1:' + core.port + '/api/skills/' + cb.data.id, {
      method: 'DELETE', headers: auth()
    });
    expect(del.status).toBe(200);
  });

  it('禁用后的技能不参与检索', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/skills?q=' + encodeURIComponent('读取配置'), {
      headers: auth()
    });
    const body = await res.json() as { data: Array<{ enabled: boolean }> };
    // 自动生成的那条仍然启用,可被检索到
    expect(body.data.length).toBe(1);
    expect(body.data[0]!.enabled).toBe(true);
  });
});
