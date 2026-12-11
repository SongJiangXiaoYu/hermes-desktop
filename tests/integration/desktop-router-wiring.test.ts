import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { routerEnvFromCredentials } from '../../packages/core/src/providers/router-env.js';
import { runServe } from '../../apps/router/src/serve.js';

/**
 * 桌面端 → 调度服务 的整条接线。
 *
 * 这条链路是「用户填了一把厂商 Key → 桌面端翻译成环境变量 → 调度服务用这把 Key
 * 调上游」—— 中间任何一环断了,症状都是「明明配了密钥,却说没配」或者 401。
 *
 * 单测只能证明翻译函数对;这条把翻译结果真的塞进环境变量,再让调度服务去调
 * 假上游,看它到底有没有带着那把 Key 调出去。
 */

describe('桌面端把用户凭据接进调度服务', () => {
  it('翻译出来的环境变量让调度服务真能调上游(不用手填令牌)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yueya-wiring-'));
    const savedEnv = { ...process.env };
    let hits = 0;
    let authHeader = '';
    const upstream = createServer((req, res) => {
      hits++;
      authHeader = String(req.headers.authorization ?? '');
      let body = '';
      req.on('data', (c) => { body += String(c); });
      req.on('end', () => {
        let parsed: { stream?: boolean } = {};
        try { parsed = JSON.parse(body); } catch { /* 按执行跳处理 */ }
        if (parsed.stream === false) {
          // 决策那一跳:回一份合法结论
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({
              difficulty: 'easy',
              preferred_model: 'minimax-m31-flash',
              reason: '任务很简单',
              confidence: 0.9
            }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { content: '好了' }, finish_reason: null }]
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upstreamUrl = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/v1';

    // 用户在凭据库里填的东西(Core 的槽位)
    const { env } = routerEnvFromCredentials({
      get: (id) => (id === 'minimax'
        ? 'sk-user-key'
        : id === 'minimax:baseUrl' ? upstreamUrl : undefined)
    });
    expect(env['YUEYA_UPSTREAM_KEY_MINIMAX']).toBe('sk-user-key');
    Object.assign(process.env, env);

    const linesOut: string[] = [];
    const served = await runServe(
      { dbFile: join(dir, 'router.db'), port: 0, host: '127.0.0.1', handshake: true },
      { write: (line) => linesOut.push(line), note: () => {} }
    );
    try {
      const hs = JSON.parse(linesOut[0] ?? '{}') as { port: number; token: string };
      expect(hs.port).toBeGreaterThan(0);

      const res = await fetch('http://127.0.0.1:' + hs.port + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + hs.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'yueya/auto',
          messages: [{ role: 'user', content: '你好' }],
          stream: true
        })
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('好了');
      // 上游被调到了,而且带着用户那把 Key。
      expect(hits).toBeGreaterThan(0);
      expect(authHeader).toBe('Bearer sk-user-key');
    } finally {
      await served.router.close();
      upstream.close();
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
