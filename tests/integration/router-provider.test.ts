import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';
import { createYueyaAdapter } from '@hermes/core/providers/yueya';
import { modelsOf } from '@hermes/core/providers/models';
import { parseRole } from '@hermes/router-core';
import type { ProviderEvent } from '@hermes/core/providers/types';

/**
 * 起一个假上游:把 payloads 依次作为 SSE chunk 发出去,最后收尾 [DONE]。
 *
 * 回调收到的是 base(含 /v1),用完自动关掉 —— 免得每个用例抄一遍
 * http.createServer 脚手架。
 */
async function withFakeUpstream(
  payloads: Array<Record<string, unknown>>,
  fn: (base: string) => Promise<void>
): Promise<void> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    for (const p of payloads) res.write('data: ' + JSON.stringify(p) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn('http://127.0.0.1:' + port + '/v1');
  } finally {
    server.close();
  }
}

/** 一条带调度元数据的 chunk。 */
function chunkWithMeta(
  meta: Record<string, unknown>,
  content: string
): Record<string, unknown> {
  return {
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    xueya: meta
  };
}

/** 调度服务在 SSE 末尾补的那种元数据。 */
const META = {
  request_id: 'r1',
  provider: 'minimax',
  model: 'MiniMax-M3.1-Flash',
  tier: 'fast',
  cost_usd: 0.0012,
  priced: false,
  usage_estimated: false,
  // 决策那九个字段 —— 线上契约是 snake_case,客户端读的就是这一套名字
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
};

describe('客户端 yueya provider', () => {
  let core: CoreHandle;

  beforeEach(async () => {
    const f = '<LOCAL_PATH>';
    for (const s of ['', '-wal', '-shm']) {
      try { rmSync(f + s); } catch { /* 忽略 */ }
    }
    core = await startCore({ dbFile: f });
  });

  afterEach(async () => {
    await core?.close();
  });

  it('注册表里能拿到 yueya provider', () => {
    expect(core.providers.has('yueya')).toBe(true);
  });

  it('模型清单里的每个名字都能被路由器认出来', () => {
    // 这份清单会被 /api/models 原样吐给界面,用户点一下就把模型名发出去。
    // 名字不对(少了 yueya/ 前缀)的话,路由器会直接 400 —— 所以这里钉死。
    const names = modelsOf('yueya');
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(parseRole(name)).not.toBeNull();
    }
  });

  it('适配器把 xueya 字段翻译成 route_info 事件', async () => {
    await withFakeUpstream([chunkWithMeta(META, 'hi')], async (base) => {
      const adapter = createYueyaAdapter({ apiKey: 'yy_test', baseUrl: base });
      let info = null;
      for await (const ev of adapter.stream({ model: 'yueya/auto', maxTokens: 64, messages: [] })) {
        if (ev.kind === 'route_info') info = ev;
      }
      expect(info).not.toBeNull();
      expect(info!.requestId).toBe('r1');
      expect(info!.model).toBe('MiniMax-M3.1-Flash');
      expect(info!.costUsd).toBeCloseTo(0.0012, 6);
      expect(info!.priced).toBe(false);
    });
  });

  it('上游发了两条 xueya 元数据时只记一次(成本不能重复记)', async () => {
    await withFakeUpstream(
      [
        chunkWithMeta(META, 'hi'),
        chunkWithMeta({ ...META, cost_usd: 0.0034 }, 'yo')
      ],
      async (base) => {
        const adapter = createYueyaAdapter({ apiKey: 'yy_test', baseUrl: base });
        const infos: Extract<ProviderEvent, { kind: 'route_info' }>[] = [];
        for await (const ev of adapter.stream({ model: 'yueya/auto', maxTokens: 64, messages: [] })) {
          if (ev.kind === 'route_info') infos.push(ev);
        }
        // 关键:两条元数据行只产出一次记账,否则成本会被记两遍
        expect(infos.length).toBe(1);
        expect(infos[0]!.requestId).toBe('r1');
      }
    );
  });

  it('决策字段从线上契约的 snake_case 翻译成事件里的 camelCase', async () => {
    await withFakeUpstream([chunkWithMeta(META, 'hi')], async (base) => {
      const adapter = createYueyaAdapter({ apiKey: 'yy_test', baseUrl: base });
      let info = null;
      for await (const ev of adapter.stream({ model: 'yueya/auto', maxTokens: 64, messages: [] })) {
        if (ev.kind === 'route_info') info = ev;
      }
      expect(info).not.toBeNull();
      // 两套字段名的转换点只有一处(toRouteInfo):少写一个字母,
      // 界面就会静默显示成「未定价」之类的东西。这里逐个钉死。
      expect(info!.difficulty).toBe('easy');
      expect(info!.decisionSource).toBe('ai');
      expect(info!.decisionModel).toBe('minimax-m31-flash');
      expect(info!.decisionPreferred).toBe('minimax-m31-flash');
      expect(info!.decisionReason).toBe('任务简单');
      expect(info!.decisionConfidence).toBeCloseTo(0.9, 6);
      expect(info!.decisionLatencyMs).toBe(120);
    });
  });

  it('决策字段缺一个就整条作废(不补零值)', async () => {
    // 决策结果必须完整:难度、来源、模型、点名、理由、把握、耗时、分工、分工被丢的原因。
    // 少一个就补零值的话,界面会把「没读到」显示成「真的是 0」。
    for (const key of [
      'difficulty', 'decision_source', 'decision_model', 'decision_preferred',
      'decision_reason', 'decision_confidence', 'decision_latency_ms',
      'decision_workers', 'decision_workers_reason', 'decision_params_reason'
    ]) {
      const broken: Record<string, unknown> = { ...META };
      delete broken[key];
      await withFakeUpstream([chunkWithMeta(broken, 'hi')], async (base) => {
        const adapter = createYueyaAdapter({ apiKey: 'yy_test', baseUrl: base });
        const infos: Extract<ProviderEvent, { kind: 'route_info' }>[] = [];
        for await (const ev of adapter.stream({ model: 'yueya/auto', maxTokens: 64, messages: [] })) {
          if (ev.kind === 'route_info') infos.push(ev);
        }
        expect(infos.length).toBe(0);
      });
    }
  });

  it('认不出来的 xueya 载荷不产生 route_info', async () => {
    await withFakeUpstream([chunkWithMeta({ foo: 'bar' }, 'hi')], async (base) => {
      const adapter = createYueyaAdapter({ apiKey: 'yy_test', baseUrl: base });
      const infos: ProviderEvent[] = [];
      for await (const ev of adapter.stream({ model: 'yueya/auto', maxTokens: 64, messages: [] })) {
        if (ev.kind === 'route_info') infos.push(ev);
      }
      // 宁可没有,也不要拿猜的数据冒充结论
      expect(infos.length).toBe(0);
    });
  });
});
