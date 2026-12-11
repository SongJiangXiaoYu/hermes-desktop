/**
 * R3 收尾:金额不许说假话。
 *
 * 两处小修,对着同一条产品底线(「未定价」不是「0 元」):
 *
 *   ① 决策那一跳**真的发出去了**却没拿到用量(超时/连不上/上游报错)
 *      → 界面写「金额未知」,**不许写 $0.0000**。
 *      那一跳可能已经花了钱,报 0 元就是拿「没花钱」冒充「不知道花了多少」。
 *
 *   ② 决策那一跳的用量是**估的**(上游没报 usage,按字符数估的)
 *      → 费用那一行标一句「(用量为估算)」。
 *      拿猜出来的数当实测的数显示,就是拿猜测冒充结论。
 *
 * 还要把**两种 0**分开(不许混成一种):
 *   · 「压根没发出去」的 0 —— 真的没花钱;
 *   · 「发出去了但没拿到用量」的 0 —— **不知道**。
 *
 * 链路是端到端跑的:真 decideModel → 真 decisionCost → 真 orchestrateViaRouter
 * → 真 AgentRunner 发的事件 → 真界面文案。
 * 只有 HTTP 那一层是假的(假上游 + 假调度服务)。
 *
 * ⚠ 测试绝不写进用户真实数据目录:设置仓库、数据库都在一次性临时目录里。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import { SettingsStore } from '@hermes/core/config/settings';
import {
  orchestrationFromEvent,
  routerOrchestrationDetail
} from '../../packages/ui/src/components/orchestrationModel.js';
import {
  decideModel,
  decisionCost,
  resetDecisionCache,
  ruleFallbackDecision,
  type DecisionOutcome
} from '../../apps/router/src/decision.js';
import { resetBreakers } from '../../apps/router/src/breaker.js';
import type { CoreEvent } from '@hermes/shared';

/** 编排事件那一支(取出来才能按字段名断言)。 */
type OrchestrationEvent = Extract<CoreEvent, { kind: 'orchestration' }>;

/** 一条够长的用户消息 —— 让编排门控命中(长任务要编排)。 */
const LONG_TASK = '把这套接口的示例都补上。'.repeat(60);

interface UpstreamReply {
  status: number;
  payload: unknown;
}

/**
 * 假上游:回什么由用例决定。
 *
 *   · 500     → 那一跳**真的发出去了**,但一个 token 数都没拿到;
 *   · 200 无 usage → 那一跳成功了,但用量是**按字符数估的**;
 *   · 200 带 usage → 用量是上游**实测**的。
 */
async function startFakeUpstream(
  reply: () => UpstreamReply
): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    req.on('data', () => { /* 吃掉请求体 */ });
    req.on('end', () => {
      const out = reply();
      res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out.payload));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: 'http://127.0.0.1:' + port + '/v1',
    close: () => server.close()
  };
}

/**
 * 真跑一次决策(真 decideModel):它自己发请求、自己算用量。
 *
 * 熔断器与决策缓存是模块级的 —— 上一个用例的失败会把这个厂商踢出候选池,
 * 所以每次都要先复位(不然下一个用例连决策模型都选不出来)。
 */
async function runDecision(upstreamUrl: string): Promise<DecisionOutcome> {
  process.env.YUEYA_UPSTREAM_BASE_URL = upstreamUrl;
  process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
  resetDecisionCache();
  resetBreakers();
  return decideModel({
    role: 'commander',
    messages: [{ role: 'user', content: '把这套接口的示例都补上' }],
    apiKey: 'fake-key'
  });
}

/**
 * 服务端会返回的那份编排响应(形状照 apps/router/src/orchestrate.ts)。
 *
 * 金额那两个字段**取自真的 decisionCost** —— 这里不另算一份
 * (真服务端返回的那份由 tests/integration/router-orchestrate.test.ts 盯着)。
 */
function orchestrateData(out: DecisionOutcome): Record<string, unknown> {
  const cost = decisionCost(out);
  return {
    known: out.spec !== null,
    difficulty: out.record.difficulty,
    commander: out.spec?.id ?? '',
    workers: out.workers,
    reason: out.record.reason,
    confidence: out.record.confidence,
    source: out.record.source,
    fallbackReason: out.record.fallbackReason,
    workersReason: out.record.workersReason,
    mode: out.mode,
    paramsReason: out.record.paramsReason,
    decisionCostUsd: cost.costUsd,
    decisionPriced: cost.priced,
    decisionCostUnknown: cost.unknown,
    decisionUsageEstimated: out.usageEstimated,
    latencyMs: out.record.latencyMs,
    decisionModel: out.decisionModel?.id ?? ''
  };
}

/** 假调度服务:把给定的 data 原样包成 { ok:true, data }。 */
async function startFakeRouter(
  data: () => Record<string, unknown>
): Promise<{ base: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    req.on('data', () => { /* 吃掉请求体 */ });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, data: data() }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    base: 'http://127.0.0.1:' + port,
    close: () => server.close()
  };
}

/**
 * 真跑一轮,取回编排事件。
 *
 * 凭据指向假调度服务;provider 是假的(它只吐一句话,不走调度服务)。
 * 数据库与设置仓库都在一次性临时目录里 —— 绝不写进用户真实数据目录。
 */
async function runRoundAndGetOrchestration(
  base: string
): Promise<{ event: OrchestrationEvent; close: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-r3-cost-'));
  const db = openDatabase(join(dir, 'a.db'));
  const bus = new EventBus();
  const events: Array<Record<string, unknown>> = [];
  bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
  const providers = new ProviderRegistry();
  providers.register('yueya', () => ({
    id: 'yueya',
    label: '月牙调度',
    supportsReasoning: false,
    supportsTools: true,
    listModels: async () => [],
    stream: async function* () {
      yield { kind: 'text_delta', text: '这是一段回答' };
    }
  }) as never);
  const runner = new AgentRunner({
    db,
    bus,
    providers,
    tools: new ToolRegistry(),
    approvals: new ApprovalManager(bus),
    workspaceRoot: dir,
    notesDir: dir,
    skillsDir: dir,
    settings: new SettingsStore(dir),
    credentials: {
      get: (k: string) => (k === 'yueya' ? 'token' : (k === 'yueya:baseUrl' ? base + '/v1' : ''))
    } as never
  });
  const sessionId = 's-r3-cost';
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?,?,?,?)')
    .run(sessionId, '测试会话', now, now);
  appendMessage(db, { sessionId, role: 'user', content: LONG_TASK });
  try {
    await runner.run({
      sessionId,
      primary: { id: 'yueya', apiKey: 'k', model: 'yueya/auto' }
    });
    const orch = events.find((e) => e['kind'] === 'orchestration');
    expect(orch, '这一轮必须发一条编排事件').toBeTruthy();
    return {
      event: orch as unknown as OrchestrationEvent,
      close: () => {
        closeDatabase(db);
        rmSync(dir, { recursive: true, force: true });
      }
    };
  } catch (err) {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

describe('R3 收尾:金额不许说假话', () => {
  const prevBase = process.env.YUEYA_UPSTREAM_BASE_URL;
  const prevKey = process.env.YUEYA_UPSTREAM_KEY;

  beforeEach(() => {
    resetDecisionCache();
    resetBreakers();
  });

  afterEach(() => {
    if (prevBase === undefined) delete process.env.YUEYA_UPSTREAM_BASE_URL;
    else process.env.YUEYA_UPSTREAM_BASE_URL = prevBase;
    if (prevKey === undefined) delete process.env.YUEYA_UPSTREAM_KEY;
    else process.env.YUEYA_UPSTREAM_KEY = prevKey;
  });

  /* ───────── ① 发出去了但没拿到用量 → 金额未知 ───────── */

  it('服务端:那一跳真的发过、却一个 token 都没拿到 → 金额算不出来(不是 0 元)', async () => {
    const upstream = await startFakeUpstream(() => ({ status: 500, payload: { error: 'boom' } }));
    try {
      const out = await runDecision(upstream.url);
      // 那一跳**真的发出去了**(decisionModel 非 null)——它报错,不是压根没发
      expect(out.decisionModel, '那一跳真的发过').toBeTruthy();
      expect(out.inputTokens).toBe(0);
      expect(out.outputTokens).toBe(0);
      const cost = decisionCost(out);
      // 价是核对过的 → 那个 0 不是「免费」,是「不知道」
      expect(cost.priced, '决策模型的价核对过官网 → priced=true').toBe(true);
      expect(cost.unknown, '发出去了却没拿到用量 → 金额算不出来').toBe(true);
      expect(cost.costUsd).toBe(0);
    } finally {
      upstream.close();
    }
  });

  it('端到端:那一跳发出去了但没拿到用量 → 界面写「金额未知」,**不出现 $0.0000**', async () => {
    const upstream = await startFakeUpstream(() => ({ status: 500, payload: { error: 'boom' } }));
    let decision: DecisionOutcome | null = null;
    try {
      decision = await runDecision(upstream.url);
      const router = await startFakeRouter(() => orchestrateData(decision!));
      const round = await runRoundAndGetOrchestration(router.base);
      try {
        // 事件带上了「金额算不出来」这个标志
        expect(round.event['decisionCostUnknown']).toBe(true);
        // 界面上:金额未知
        const receipt = orchestrationFromEvent(round.event)!;
        expect(receipt).toBeTruthy();
        const detail = routerOrchestrationDetail(receipt);
        expect(detail).toContain('决策费用:金额未知');
        // ⚠ 绝不许出现 0 元 —— 那一跳可能已经花了钱
        expect(detail).not.toContain('$0.0000');
        expect(detail).not.toContain('$0.00');
        // 降级原因照旧如实说明(两件事各说各的)
        expect(detail).toContain('规则兜底');
      } finally {
        round.close();
        router.close();
      }
    } finally {
      upstream.close();
    }
  });

  it('「压根没发出去」的 0 元是真的 0 → 照旧那一套口径,**不许混成「金额未知」**', async () => {
    // 配一把密钥:执行跳有模型可用(规则兜底能选出总指挥),
    // 但**决策那一跳压根没发**(这里直接用规则兜底,不发那一次请求)。
    process.env.YUEYA_UPSTREAM_KEY = 'fake-key';
    const out = ruleFallbackDecision('commander', [{ role: 'user', content: '写个脚本' }]);
    expect(out.decisionModel, '那一跳压根没发出去').toBeNull();
    const cost = decisionCost(out);
    // 真的 0(没发就没有用量,没花钱)—— 与「不知道」不是一回事
    expect(cost.unknown).toBe(false);
    expect(cost.priced).toBe(false);

    const router = await startFakeRouter(() => orchestrateData(out));
    const round = await runRoundAndGetOrchestration(router.base);
    try {
      expect(round.event['decisionCostUnknown']).toBe(false);
      const detail = routerOrchestrationDetail(orchestrationFromEvent(round.event)!);
      // 现有口径:未定价(不是 0 元,也不是「金额未知」)
      expect(detail).toContain('决策费用:未定价');
      expect(detail).not.toContain('金额未知');
      expect(detail).not.toContain('$0.0000');
    } finally {
      round.close();
      router.close();
    }
  });

  /* ───────── ② 用量是估的,要说出来 ───────── */

  it('端到端:用量是**估的** → 费用那一行标「(用量为估算)」', async () => {
    const upstream = await startFakeUpstream(() => ({
      status: 200,
      // 故意**不带 usage** → 上游没报 → 按字符数估
      payload: {
        choices: [{
          message: {
            content: JSON.stringify({
              difficulty: 'hard',
              preferred_model: 'minimax-m3',
              reason: '要改一整套协议',
              confidence: 0.9
            })
          }
        }]
      }
    }));
    try {
      const decision = await runDecision(upstream.url);
      // 真的是估的
      expect(decision.usageEstimated).toBe(true);
      expect(decision.inputTokens).toBeGreaterThan(0);

      const router = await startFakeRouter(() => orchestrateData(decision));
      const round = await runRoundAndGetOrchestration(router.base);
      try {
        expect(round.event['decisionUsageEstimated']).toBe(true);
        const detail = routerOrchestrationDetail(orchestrationFromEvent(round.event)!);
        // 估出来的数要标出来
        expect(detail).toMatch(/决策费用:\$0\.\d{6}\(用量为估算\)/);
      } finally {
        round.close();
        router.close();
      }
    } finally {
      upstream.close();
    }
  });

  it('端到端:用量是**实测的** → 不标「(用量为估算)」', async () => {
    const upstream = await startFakeUpstream(() => ({
      status: 200,
      payload: {
        choices: [{
          message: {
            content: JSON.stringify({
              difficulty: 'hard',
              preferred_model: 'minimax-m3',
              reason: '要改一整套协议',
              confidence: 0.9
            })
          }
        }],
        // 上游报了 usage → 实测
        usage: { prompt_tokens: 120, completion_tokens: 30 }
      }
    }));
    try {
      const decision = await runDecision(upstream.url);
      expect(decision.usageEstimated).toBe(false);
      expect(decision.inputTokens).toBe(120);

      const router = await startFakeRouter(() => orchestrateData(decision));
      const round = await runRoundAndGetOrchestration(router.base);
      try {
        expect(round.event['decisionUsageEstimated']).toBe(false);
        const detail = routerOrchestrationDetail(orchestrationFromEvent(round.event)!);
        // 实测的数不许被标成估算的
        expect(detail).toMatch(/决策费用:\$0\.\d{6}/);
        expect(detail).not.toContain('用量为估算');
      } finally {
        round.close();
        router.close();
      }
    } finally {
      upstream.close();
    }
  });
});
