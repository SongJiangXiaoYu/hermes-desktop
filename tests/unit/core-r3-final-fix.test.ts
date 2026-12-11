/**
 * R3 最终修复波:Task 之间没接上的那几处。
 *
 * 四组,每一组对着一条产品底线:
 *   ① paramsReason 端到端可见 —— 「填了但没用上」必须说得出口
 *      (Task 3 在 decision.ts 里立了规则,Task 5 没把字段带过去);
 *   ② send() 开新一轮时三颗胶囊**一起**复位 —— 上一轮的结论不许留在这一轮;
 *   ③ 中止 / 所有 provider 都失败时,验收胶囊不残留上一轮的结论;
 *   ④ 决策那一跳的费用在界面上看得见 —— 未定价就是「未定价」,不许显示 0 元。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import { SettingsStore } from '@hermes/core/config/settings';
import { orchestrateViaRouter } from '@hermes/core/agent/orchestrate';
import {
  orchestrationFromEvent,
  routerOrchestrationDetail,
  routerOrchestrationLabel
} from '../../packages/ui/src/components/orchestrationModel.js';
import { routerDecisionParamLabel } from '../../packages/ui/src/components/settingsModel.js';
import {
  routerVerificationLabel,
  verificationFromEvent
} from '../../packages/ui/src/components/verificationModel.js';
import { safetyFromEvent } from '../../packages/ui/src/components/safetyModel.js';
import { DECISION_PARAM_REASONS } from '@hermes/router-core';
import type { CoreEvent } from '@hermes/shared';
import type { DatabaseSync } from 'node:sqlite';

/* ─────────────────── ① paramsReason:服务端 → 客户端 → 界面 ─────────────────── */

/** 一条编排事件(带齐新增的那几个字段)。 */
function orchestrationEvent(over: Record<string, unknown> = {}): CoreEvent {
  return {
    kind: 'orchestration',
    sessionId: 's1',
    known: true,
    needed: true,
    difficulty: 'hard',
    commander: 'minimax-m3',
    workers: [{ job: '查资料', model: 'minimax-m31-flash', reason: '量大但不难' }],
    reason: '任务可以拆开做',
    source: 'ai',
    workersReason: '',
    fallbackReason: '',
    paramsReason: '',
    decisionCostUsd: 0,
    decisionPriced: false,
    decisionCostUnknown: false,
    decisionUsageEstimated: false,
    ...over
  } as CoreEvent;
}

describe('① paramsReason 端到端可见', () => {
  it('客户端把服务端返回的 paramsReason 解析进编排', async () => {
    const server = http.createServer((req, res) => {
      req.on('data', () => { /* 吃掉请求体 */ });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            known: true,
            difficulty: 'hard',
            commander: 'minimax-m3',
            workers: [{ job: '查资料', model: 'minimax-m31-flash', reason: '' }],
            reason: '要改一整套协议',
            confidence: 0.9,
            source: 'ai',
            fallbackReason: '',
            workersReason: '',
            paramsReason: 'temperature_out_of_range',
            mode: 'parallel',
            latencyMs: 100,
            decisionModel: 'minimax-m31-flash',
            decisionCostUsd: 0.000123,
            decisionPriced: true
          }
        }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = 'http://127.0.0.1:' + port;
    const credentials = {
      get: (k: string) => (k === 'yueya' ? 'token' : (k === 'yueya:baseUrl' ? base + '/v1' : ''))
    } as unknown as Parameters<typeof orchestrateViaRouter>[0];

    try {
      const res = await orchestrateViaRouter(credentials, {
        messages: [{ role: 'user', content: '把这套接口都补上示例' }],
        taskId: 't1'
      });
      expect(res.known).toBe(true);
      // 参数被丢弃的原因:带过来了
      expect(res.plan?.paramsReason).toBe('temperature_out_of_range');
      // 决策那一跳自己的费用:也带过来了
      expect(res.plan?.decisionCostUsd).toBe(0.000123);
      expect(res.plan?.decisionPriced).toBe(true);
    } finally {
      server.close();
    }
  });

  it('界面上看得到「参数被丢弃」,并说清是怎么个不合法', () => {
    const o = orchestrationFromEvent(orchestrationEvent({
      paramsReason: 'temperature_out_of_range'
    }))!;
    expect(o).toBeTruthy();
    expect(o.paramsReason).toBe('temperature_out_of_range');
    // 胶囊那一行也要说 —— 不说,用户以为参数生效了
    const label = routerOrchestrationLabel(o);
    expect(label).toContain('参数被丢弃');
    expect(label).toContain('AI 给的 temperature 超出允许范围');
    // tooltip 里也要有
    expect(routerOrchestrationDetail(o)).toContain('参数被丢弃');
  });

  it('参数被丢弃的每一个原因都有中文说法(不留裸标签)', () => {
    for (const code of DECISION_PARAM_REASONS) {
      const label = routerDecisionParamLabel(code);
      expect(label).not.toBe('');
      // 原样回显 = 没有中文说法 = 界面上会出现裸标签
      expect(label).not.toBe(code);
    }
    // 多项被丢时逐个换成人话
    expect(routerDecisionParamLabel('temperature_invalid;effort_invalid')).toContain(';');
    // 没丢就是空串
    expect(routerDecisionParamLabel('')).toBe('');
  });

  it('服务端没给 paramsReason 的老响应 → 读成空串(不是「读错了」)', () => {
    const o = orchestrationFromEvent(orchestrationEvent({ paramsReason: undefined }))!;
    expect(o.paramsReason).toBe('');
  });
});

/* ─────────────────── ④ 决策那一跳的费用:界面上看得见 ─────────────────── */

describe('④ 决策那一跳的费用在界面上看得见', () => {
  it('已定价 → tooltip 里给出这一跳的金额', () => {
    const o = orchestrationFromEvent(orchestrationEvent({
      decisionCostUsd: 0.000123,
      decisionPriced: true
    }))!;
    const detail = routerOrchestrationDetail(o);
    expect(detail).toContain('决策费用:$0.000123');
  });

  it('未定价 → 写「未定价」,**不许写 0 元**', () => {
    const o = orchestrationFromEvent(orchestrationEvent({
      decisionCostUsd: 0,
      decisionPriced: false
    }))!;
    const detail = routerOrchestrationDetail(o);
    expect(detail).toContain('决策费用:未定价');
    // 0 元会被读成「这次是免费的」—— 没核对过价就许显示 0 元
    expect(detail).not.toContain('$0.0000');
    expect(detail).not.toContain('$0.00');
  });

  it('没拿到编排 → 不写费用那一行(那一跳花了多少是不知道,不是「未定价」)', () => {
    const o = orchestrationFromEvent(orchestrationEvent({
      known: false,
      reason: '没有配置调度服务,这一轮没有编排',
      decisionCostUsd: 0,
      decisionPriced: false
    }))!;
    expect(routerOrchestrationDetail(o)).not.toContain('决策费用');
  });
});

/* ─────────────────── ② send() 复位三颗胶囊 ─────────────────── */

describe('② send() 开新一轮时三颗胶囊一起复位', () => {
  /**
   * **源码守卫**(不是运行时测试):App.tsx 靠 window.hermes 那座桥驱动交互,
   * vitest 里跑不动它的交互 —— 仓库里已有同类的源码守卫先例
   * (tests/unit/router-usage-field-list.test.ts 就是盯源码的)。
   *
   * 守卫只盯 send() 那一段:三次复位必须都在**这一段里**
   * (写在别处不算数 —— 那一轮的胶囊照样会残留)。
   */
  it('send() 里三颗胶囊都复位了', () => {
    const file = fileURLToPath(new URL('../../packages/ui/src/App.tsx', import.meta.url));
    const text = readFileSync(file, 'utf8');
    const start = text.indexOf('const send = useCallback');
    expect(start, 'App.tsx 里找不到 send()').toBeGreaterThan(-1);
    const end = text.indexOf('}, [activeId, input, provider, model, permission, create]);', start);
    expect(end, '找不到 send() 的结尾').toBeGreaterThan(start);
    const body = text.slice(start, end);
    for (const reset of ['setRouterUsage(null)', 'setVerification(null)', 'setSafety(null)']) {
      expect(body, 'send() 里少了 ' + reset).toContain(reset);
    }
  });

  it('验收事件说「这一轮本来就不需要验」→ 界面据此把上一轮的结论清掉', () => {
    const ev = {
      kind: 'verification',
      sessionId: 's1',
      known: false,
      needed: false,
      passed: false,
      issues: [],
      summary: '',
      reason: '任务简单,无需验收',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: false,
      redoState: 'none',
      firstIssues: []
    } as CoreEvent;
    // 返回 null 是有意的:界面据此清掉上一轮的验收胶囊
    expect(verificationFromEvent(ev)).toBeNull();
  });

  it('不是 output_safety 事件 → 没有回执(界面据此清掉上一轮那栏)', () => {
    const ev = { kind: 'done', sessionId: 's1', reason: 'completed' } as CoreEvent;
    expect(safetyFromEvent(ev)).toBeNull();
  });
});

/* ─────────── ③ 中止 / 所有 provider 都失败:验收胶囊不残留 ─────────── */

interface Harness {
  runner: AgentRunner;
  db: DatabaseSync;
  events: Array<Record<string, unknown>>;
  close: () => void;
}

/**
 * 装一套跑一轮的环境。
 *
 * provider 是假的:要么吐半句就中止,要么直接抛错(所有 provider 都失败)。
 * 没有调度服务凭据 —— 这一轮压根没有编排,测的就是验收那一段。
 *
 * 设置仓库指向一次性临时目录 —— 测试绝不写进用户真实数据目录。
 */
function harness(mode: 'abort' | 'fail'): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-r3-'));
  const db = openDatabase(join(dir, 'a.db'));
  const bus = new EventBus();
  const events: Array<Record<string, unknown>> = [];
  bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
  const providers = new ProviderRegistry();
  providers.register('minimax', () => ({
    id: 'minimax',
    label: 'MiniMax',
    supportsReasoning: false,
    supportsTools: true,
    listModels: async () => [],
    stream: async function* () {
      if (mode === 'abort') {
        yield { kind: 'text_delta', text: '半句答案' };
        const err = new Error('用户点了停止');
        err.name = 'AbortError';
        throw err;
      }
      throw new Error('上游连不上');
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
    settings: new SettingsStore(dir)
  });
  return {
    runner,
    db,
    events,
    close: () => {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function seedSession(db: DatabaseSync, id: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run(id, '测试会话', now, now);
}

/** 一条够长的用户消息 —— 让验收门控命中(长任务要验)。 */
const LONG_TASK = '把这套接口的示例都补上。'.repeat(60);

describe('③ 中止 / 所有 provider 都失败:验收胶囊不残留', () => {
  it('第一跳就被用户中止 → 发一条 known=false 的验收事件(界面据此清掉上一轮的结论)', async () => {
    const h = harness('abort');
    const sessionId = 's-r3-abort';
    seedSession(h.db, sessionId);
    appendMessage(h.db, { sessionId, role: 'user', content: LONG_TASK });
    await h.runner.run({
      sessionId,
      primary: { id: 'minimax', apiKey: 'k', model: 'MiniMax-M3.1-Flash' }
    });

    const v = h.events.filter((e) => e['kind'] === 'verification');
    expect(v.length, '中止这一轮必须发一条验收事件(否则状态栏留着上一轮的结论)').toBe(1);
    const ev = v[0]!;
    // 没验成 —— 绝不能是「通过」
    expect(ev['known']).toBe(false);
    expect(ev['passed']).toBe(false);
    // 门控命中了 → 说的是「要验但没验成」,不是「本来就不用验」
    expect(ev['needed']).toBe(true);
    expect(String(ev['reason'])).toContain('中止');
    // 界面上拿到的不是「验收通过」
    const receipt = verificationFromEvent(ev as unknown as CoreEvent);
    expect(receipt).toBeTruthy();
    expect(routerVerificationLabel(receipt!)).toContain('未验收');
    expect(routerVerificationLabel(receipt!)).not.toContain('验收通过');
    // 这一轮以中止收尾
    const done = h.events.find((e) => e['kind'] === 'done');
    expect(done).toBeTruthy();
    expect(done!['reason']).toBe('aborted');
    h.close();
  });

  it('所有 provider 都失败 → 同样发一条 known=false 的验收事件', async () => {
    const h = harness('fail');
    const sessionId = 's-r3-fail';
    seedSession(h.db, sessionId);
    appendMessage(h.db, { sessionId, role: 'user', content: LONG_TASK });
    await h.runner.run({
      sessionId,
      primary: { id: 'minimax', apiKey: 'k', model: 'MiniMax-M3.1-Flash' }
    });

    const v = h.events.filter((e) => e['kind'] === 'verification');
    expect(v.length, '所有 provider 都失败也必须发一条验收事件').toBe(1);
    const ev = v[0]!;
    expect(ev['known']).toBe(false);
    expect(ev['needed']).toBe(true);
    expect(String(ev['reason'])).toContain('provider');
    const receipt = verificationFromEvent(ev as unknown as CoreEvent);
    expect(receipt).toBeTruthy();
    expect(routerVerificationLabel(receipt!)).not.toContain('验收通过');
    // 这一轮以错误收尾
    expect(h.events.some((e) => e['kind'] === 'error')).toBe(true);
    h.close();
  });
});
