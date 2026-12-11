import { describe, expect, it } from 'vitest';
import { appendWarning, EMPTY_STREAM } from '@hermes/ui/components/streamModel';
import { routerUsageAfterEvent } from '@hermes/ui/components/settingsModel';
import type { CoreEvent } from '@hermes/shared';

/**
 * 一轮里的两件界面状态:
 *   ① 非终止性提示**一条一条加** —— 后一条不许盖掉前一条
 *      (一轮里可能连着降级好几次,盖掉就等于没告诉用户换过几次模型);
 *   ② 调度回执**每一轮重新开始** —— 新一轮开始就清掉,
 *      不许让状态栏继续显示**上一轮**的模型与金额。
 */

describe('非终止性提示', () => {
  it('两条提示都在 —— 后一条不许覆盖前一条', () => {
    const a = appendWarning([], '钉住的模型 X 暂时用不了,本轮改用备用模型 Y');
    const b = appendWarning(a, '备用模型 Y 也不可用,本轮改用自动选型');
    expect(b.length).toBe(2);
    expect(b[0]).toContain('备用模型 Y');
    expect(b[1]).toContain('自动选型');
  });

  it('不改旧数组(旧状态可能还挂在别处)', () => {
    const a = appendWarning([], '第一条');
    appendWarning(a, '第二条');
    expect(a.length).toBe(1);
  });

  it('空状态就是空的', () => {
    expect(EMPTY_STREAM.warns).toEqual([]);
  });
});

describe('调度回执每一轮重新开始', () => {
  const usageEvent: CoreEvent = {
    kind: 'router_usage',
    sessionId: 's1',
    requestId: 'r1',
    provider: 'yueya',
    model: 'glm-5.3-flash',
    tier: 'commander',
    costUsd: 0.0004,
    priced: true,
    usageEstimated: false,
    difficulty: 'hard',
    decisionSource: 'ai',
    decisionModel: 'glm-5.3-flash',
    decisionPreferred: 'glm-5.3-flash',
    decisionReason: '难',
    decisionConfidence: 0.9,
    decisionLatencyMs: 100,
    decisionWorkers: '[]',
    decisionWorkersReason: '',
    decisionParamsReason: ''
  };

  it('收到 router_usage → 换成这一跳的回执', () => {
    const r = routerUsageAfterEvent(null, usageEvent);
    expect(r?.model).toBe('glm-5.3-flash');
    expect(r?.costUsd).toBe(0.0004);
  });

  it('新一轮开始(编排事件每一轮都发)→ 清成「还没有」', () => {
    const prev = routerUsageAfterEvent(null, usageEvent);
    expect(prev).toBeTruthy();
    const orch: CoreEvent = {
      kind: 'orchestration',
      sessionId: 's1',
      known: false,
      needed: false,
      difficulty: '',
      commander: '',
      workers: [],
      reason: '这一轮任务简单,不需要编排',
      source: '',
      workersReason: '',
      fallbackReason: '',
      paramsReason: '',
      decisionCostUsd: 0,
      decisionPriced: false,
      decisionCostUnknown: false,
      decisionUsageEstimated: false
    };
    expect(routerUsageAfterEvent(prev, orch)).toBeNull();
  });

  it('别的事件不动它', () => {
    const prev = routerUsageAfterEvent(null, usageEvent);
    expect(routerUsageAfterEvent(prev, { kind: 'done', sessionId: 's1', reason: 'completed' }))
      .toBe(prev);
  });
});
