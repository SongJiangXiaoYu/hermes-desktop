import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';
import type { CoreEvent } from '@hermes/shared';

describe('调度用量事件', () => {
  let core: CoreHandle;
  let server: http.Server;
  /** 假调度服务给 /v1/balance 回的状态码:401 = 令牌错 */
  let balanceStatus = 200;

  beforeEach(async () => {
    balanceStatus = 200;
    const f = '<LOCAL_PATH>';
    for (const s of ['', '-wal', '-shm']) {
      try { rmSync(f + s); } catch { /* 忽略 */ }
    }
    server = http.createServer((req, res) => {
      // 调度服务除了聊天,还有余额与流水两个查询端点 —— 各自回 JSON。
      if (req.url === '/v1/balance') {
        if (balanceStatus !== 200) {
          // 调度服务的鉴权失败:401 + { ok:false, error }
          res.writeHead(balanceStatus, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '令牌无效' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: { quota_usd: 100, used_usd: 12.5, remaining_usd: 87.5 }
        }));
        return;
      }
      if (req.url === '/v1/usage') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            requests: [
              {
                id: 'req-1',
                taskId: '',
                role: 'commander',
                tier: 'fast',
                provider: 'minimax',
                model: 'MiniMax-M3.1-Flash',
                inputTokens: 11,
                outputTokens: 7,
                costUsd: 0,
                priced: false,
                latencyMs: 42,
                usageEstimated: false,
                status: 'ok',
                error: '',
                createdAt: 1700000000000
              }
            ]
          }
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }]
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
        xueya: {
          request_id: 'r1',
          provider: 'minimax',
          model: 'MiniMax-M3.1-Flash',
          tier: 'fast',
          cost_usd: 0.0012,
          priced: true,
          usage_estimated: false,
          // 决策那九个字段 —— 线上契约的 snake_case 名字,少一个整条作废
          difficulty: 'easy',
          decision_source: 'ai',
          decision_model: 'minimax-m31-flash',
          decision_preferred: 'minimax-m31-flash',
          decision_reason: '任务简单',
          decision_confidence: 0.9,
          decision_latency_ms: 120,
          // 分工(JSON 数组字符串;没有分工就是 '[]')
          decision_workers: '[]',
          // 分工被丢弃的原因(没有丢弃就是空串)
          decision_workers_reason: '',
          // 参数被丢弃的原因(没有丢弃就是空串)
          decision_params_reason: ''
        }
      }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    core = await startCore({ dbFile: f });
    core.credentials.set('yueya', 'yy_test');
    core.credentials.set('yueya:baseUrl', 'http://127.0.0.1:' + port + '/v1');
    // 默认 provider 走设置接口改 —— CoreHandle 上没有 settings,只有 HTTP 这条路。
    await fetch('http://127.0.0.1:' + core.port + '/api/settings', {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ defaultProvider: 'yueya', defaultModel: 'yueya/auto' })
    });
  });

  afterEach(async () => {
    await core?.close();
    server.close();
  });

  it('一次对话后事件流里出现 router_usage', async () => {
    const events: CoreEvent[] = [];
    // subscribe 回调收到的是 EventEnvelope(带 seq/ts),事件本身在 .event 里
    core.bus.subscribe((envelope) => { events.push(envelope.event); });

    const res = await fetch('http://127.0.0.1:' + core.port + '/api/sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '用量事件' })
    });
    const body = await res.json() as { data: { id: string } };
    const sid = body.data.id;

    await fetch('http://127.0.0.1:' + core.port + '/api/sessions/' + sid + '/chat', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.token, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你好' })
    });

    await new Promise((r) => setTimeout(r, 1500));
    const usage = events.find((e) => e.kind === 'router_usage');
    expect(usage).toBeDefined();
    expect((usage as { model: string }).model).toBe('MiniMax-M3.1-Flash');
    expect((usage as { provider: string }).provider).toBe('minimax');
    expect((usage as { costUsd: number }).costUsd).toBeCloseTo(0.0012, 6);
    expect((usage as { priced: boolean }).priced).toBe(true);
    // 决策那七个字段也要一路带到事件上 —— 界面靠它们讲清楚「这次怎么选的」
    expect((usage as { difficulty: string }).difficulty).toBe('easy');
    expect((usage as { decisionSource: string }).decisionSource).toBe('ai');
    expect((usage as { decisionModel: string }).decisionModel).toBe('minimax-m31-flash');
    expect((usage as { decisionPreferred: string }).decisionPreferred).toBe('minimax-m31-flash');
    expect((usage as { decisionReason: string }).decisionReason).toBe('任务简单');
    expect((usage as { decisionConfidence: number }).decisionConfidence).toBeCloseTo(0.9, 6);
    expect((usage as { decisionLatencyMs: number }).decisionLatencyMs).toBe(120);
  });

  it('/api/router/status 代问调度服务,带回余额与流水', async () => {
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/router/status', {
      headers: { authorization: 'Bearer ' + core.token }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: {
        configured?: boolean;
        baseUrl?: string;
        reachable?: boolean;
        balance?: { quota_usd?: number; used_usd?: number; remaining_usd?: number } | null;
        usage?: { requests?: Array<{ model?: string; priced?: boolean; costUsd?: number }> } | null;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.configured).toBe(true);
    expect(body.data.reachable).toBe(true);
    expect(body.data.balance?.remaining_usd).toBe(87.5);
    // 流水行原样透传:字段名不改,下一个任务的面板直接吃这份数据
    expect(body.data.usage?.requests?.[0]?.model).toBe('MiniMax-M3.1-Flash');
    // R0 的价还没核对过 —— priced 必须是 false,界面才显示「未定价」而不是 0 元
    expect(body.data.usage?.requests?.[0]?.priced).toBe(false);
  });

  it('调度服务回 401 时不装作已连接', async () => {
    // 令牌失效是最典型的真实故障:上游回 401 + error,
    // 状态接口必须把它带出来(reachable:false + error),
    // 不能回成「已连接 + 没有调用记录」——那会把故障呈现成一切正常。
    balanceStatus = 401;
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/router/status', {
      headers: { authorization: 'Bearer ' + core.token }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: { configured?: boolean; reachable?: boolean; error?: string; balance?: unknown };
    };
    expect(body.ok).toBe(true);
    expect(body.data.configured).toBe(true);
    expect(body.data.reachable).toBe(false);
    // 上游自己回的 error 要原样带出来,别丢掉
    expect(body.data.error).toBeTruthy();
    expect(body.data.error).toContain('令牌无效');
    // 连不上的时候更不能给出一份「空数据」
    expect(body.data.balance).toBeUndefined();
  });

  it('没配调度令牌时如实说没配', async () => {
    core.credentials.remove('yueya');
    const res = await fetch('http://127.0.0.1:' + core.port + '/api/router/status', {
      headers: { authorization: 'Bearer ' + core.token }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      data: { configured?: boolean; baseUrl?: string; balance?: unknown };
    };
    expect(body.ok).toBe(true);
    expect(body.data.configured).toBe(false);
    expect(body.data.baseUrl).toBeTruthy();
    // 没配令牌就没有余额与流水 —— 消费方得把它们当可缺失处理
    expect(body.data.balance).toBeUndefined();
  });
});
