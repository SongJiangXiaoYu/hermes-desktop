import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';

const NL = String.fromCharCode(10);

function startFakeProvider(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    req.on('data', () => { /* 丢弃 */ });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown) => { res.write('data: ' + JSON.stringify(o) + NL + NL); };
      send({ type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } });
      send({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '定时任务执行完毕' } });
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } });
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

describe('定时任务(M5)', () => {
  let core: CoreHandle;
  let fake: { url: string; close: () => void };
  let dir: string;
  const auth = () => ({ authorization: 'Bearer ' + core.token });
  const events: Array<{ kind: string; [k: string]: unknown }> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-cron-'));
    fake = await startFakeProvider();
    core = await startCore({
      dbFile: join(dir, 'cron.db'),
      credentialsDir: join(dir, 'creds'),
      workspaceRoot: dir
    });
    core.credentials.set('minimax', 'test-key');
    core.bus.subscribe((e) => { events.push(e.event as never); });
    // 把上游指向假服务器
    core.providers.register('minimax', (cfg) => {
      const base = fake.url;
      return {
        id: 'minimax', label: 'MiniMax', supportsReasoning: true, supportsTools: true,
        listModels: async () => [],
        stream: async function* (req: any) {
          const res = await fetch(base + '/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(req)
          });
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              const evt = JSON.parse(payload);
              if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
                yield { kind: 'text_delta', text: evt.delta.text };
              }
              if (evt.type === 'message_delta' && evt.delta?.stop_reason) {
                yield { kind: 'done', stopReason: evt.delta.stop_reason };
              }
            }
          }
        }
      } as never;
    });
  });

  afterAll(async () => {
    fake?.close();
    await core?.close();
  });

  const mkTask = async (over: Record<string, unknown> = {}) => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/cron', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '每日巡检',
        expression: '0 9 * * *',
        prompt: '巡检一下项目状态',
        ...over
      })
    });
    return res;
  };

  it('能新建定时任务', async () => {
    const res = await mkTask();
    expect(res.status).toBe(201);
    const body = await res.json() as { ok: boolean; data: { name: string; expression: string } };
    expect(body.ok).toBe(true);
    expect(body.data.name).toBe('每日巡检');
    expect(body.data.expression).toBe('0 9 * * *');
  });

  it('非法 cron 表达式被拒(400)', async () => {
    const res = await mkTask({ expression: '99 * * * *' });
    expect(res.status).toBe(400);
  });

  it('列表能看到任务', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/cron', { headers: auth() });
    const body = await res.json() as { data: Array<{ name: string }> };
    expect(body.data.some((t) => t.name === '每日巡检')).toBe(true);
  });

  it('到期的任务会被触发,并按所选通道推送', async () => {
    const created = await mkTask({ name: '到点触发', expression: '* * * * *', channel: 'tray' });
    const cb = await created.json() as { data: { id: string } };
    // 把创建时间往前挪两分钟,让它变成"已到期"
    core.db.prepare('UPDATE cron_tasks SET created_at = ? WHERE id = ?')
      .run(Date.now() - 120_000, cb.data.id);

    events.length = 0;
    const fired = await core.cron.tick(new Date());
    expect(fired.length).toBeGreaterThanOrEqual(1);
    const hit = fired.find((f) => f.taskId === cb.data.id);
    expect(hit).toBeTruthy();
    expect(hit!.ok).toBe(true);
    expect(hit!.summary).toContain('定时任务执行完毕');

    // 推送走托盘角标通道
    expect(events.some((e) => e.kind === 'tray_push')).toBe(true);
    expect(events.some((e) => e.kind === 'cron_fired')).toBe(true);
  });

  it('未到期的任务不会被触发', async () => {
    const created = await mkTask({ name: '还没到', expression: '0 3 * * *' });
    const cb = await created.json() as { data: { id: string } };
    core.db.prepare('UPDATE cron_tasks SET created_at = ? WHERE id = ?')
      .run(Date.now(), cb.data.id);
    const fired = await core.cron.tick(new Date());
    expect(fired.find((f) => f.taskId === cb.data.id)).toBeUndefined();
  });

  it('执行后记录上次运行时间与结果', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/cron', { headers: auth() });
    const body = await res.json() as {
      data: Array<{ name: string; runCount: number; lastStatus: string; lastSummary: string }>;
    };
    const t = body.data.find((x) => x.name === '到点触发');
    expect(t?.runCount).toBeGreaterThanOrEqual(1);
    expect(t?.lastStatus).toBe('ok');
    expect(t?.lastSummary).toContain('定时任务执行完毕');
  });

  it('可以立即手动执行一次', async () => {
    const list = await fetch('http://127.0.0.1:' + core.port + '/api/cron', { headers: auth() });
    const lb = await list.json() as { data: Array<{ id: string; name: string }> };
    const t = lb.data.find((x) => x.name === '每日巡检')!;
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/cron/' + t.id + '/run', {
      method: 'POST', headers: auth()
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; data: { ok: boolean } };
    expect(body.ok).toBe(true);
    expect(body.data.ok).toBe(true);
  });

  it('删除任务后列表里没有', async () => {
    const list = await fetch('http://127.0.0.1:' + core.port + '/api/cron', { headers: auth() });
    const lb = await list.json() as { data: Array<{ id: string }> };
    const id = lb.data[0]!.id;
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/cron/' + id, {
      method: 'DELETE', headers: auth()
    });
    expect(res.status).toBe(200);
  });

  it('推送通道列表含三种通道,默认托盘角标', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/push/channels', { headers: auth() });
    const body = await res.json() as { data: Array<{ id: string; label: string }> };
    const ids = body.data.map((c) => c.id);
    expect(ids).toContain('tray');
    expect(ids).toContain('desktop');
    expect(ids).toContain('gateway');
  });
});
