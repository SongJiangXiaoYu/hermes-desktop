import { describe, expect, it } from 'vitest';
import {
  orchestrationFromEvent,
  routerOrchestrationDetail,
  routerOrchestrationLabel,
  type OrchestrationReceipt
} from '../../packages/ui/src/components/orchestrationModel.js';
import type { CoreEvent } from '@hermes/shared';

/**
 * 编排的界面文案。
 *
 * 四种说法各有各的用处,混了就是在骗用户:
 *   没拿到编排  → 要说原因(静默降级等于把故障咽下去);
 *   正常        → 「总指挥 + N 个分工」;
 *   分工被丢弃  → 不是「规划器决定不分工」,是分工写坏了被丢;
 *   规则兜底    → 总指挥不是 AI 判的。
 */
function receipt(over: Partial<OrchestrationReceipt> = {}): OrchestrationReceipt {
  return {
    sessionId: 's1',
    known: true,
    needed: true,
    difficulty: 'hard',
    commander: 'minimax-m31-flash',
    workers: [
      { job: '查资料', model: 'glm-5.3-flash', reason: '量大但不难' },
      { job: '写代码', model: 'glm-5.3-flash', reason: '' },
      { job: '写测试', model: 'glm-5.3-flash', reason: '' }
    ],
    reason: '任务可以拆开做',
    source: 'ai',
    workersReason: '',
    fallbackReason: '',
    paramsReason: '',
    decisionCostUsd: 0,
    decisionPriced: false,
    ...over,
    // 这两个标志不许被 over 抹成 undefined —— 缺就是 false(不是「未知」)。
    decisionCostUnknown: over.decisionCostUnknown === true,
    decisionUsageEstimated: over.decisionUsageEstimated === true
  };
}

describe('编排的界面文案', () => {
  it('正常 → 总指挥 + N 个分工(带上这一轮判出来的难度)', () => {
    expect(routerOrchestrationLabel(receipt())).toBe('总指挥 + 3 个分工(偏难)');
  });

  it('难度要显示出来 —— 这一轮明明判过难度,不许让「未识别」挂在界面上', () => {
    const label = routerOrchestrationLabel(receipt({ difficulty: 'normal' }));
    expect(label).toContain('中等');
    expect(label).not.toContain('未识别');
    // tooltip 里也说清难度
    expect(routerOrchestrationDetail(receipt())).toContain('难度:偏难');
  });

  it('没拿到编排 → 说出原因(不静默降级)', () => {
    const label = routerOrchestrationLabel(receipt({
      known: false,
      reason: '没有配置调度服务,这一轮没有编排',
      workers: []
    }));
    expect(label).toContain('这次没拿到编排');
    expect(label).toContain('没有配置调度服务');
  });

  it('没拿到编排且原因是机器词 → 换成人话(不留裸标签)', () => {
    const label = routerOrchestrationLabel(receipt({
      known: false,
      reason: 'no_decision_model',
      workers: []
    }));
    expect(label).toContain('这次没拿到编排');
    expect(label).toContain('没有可用的决策模型');
    expect(label).not.toContain('no_decision_model');
  });

  it('分工被丢弃 → 说清是「被丢弃」,不是「没分工」', () => {
    const label = routerOrchestrationLabel(receipt({ workersReason: 'ai_invalid_workers' }));
    expect(label).toContain('分工被丢弃');
    expect(label).toContain('AI 给的分工不合法');
    // 分工数照旧说出来
    expect(label).toContain('总指挥 + 3 个分工');
  });

  it('规则兜底 → 说清不是 AI 判的', () => {
    const label = routerOrchestrationLabel(receipt({
      source: 'rule_fallback',
      fallbackReason: 'no_upstream_key'
    }));
    expect(label).toContain('规则兜底');
    expect(label).toContain('不是 AI 判的');
  });

  it('一个分工都没有 → 说「总指挥」,不编一个数字', () => {
    expect(routerOrchestrationLabel(receipt({ workers: [] }))).toBe('总指挥(偏难)');
  });

  it('tooltip 里带上总指挥、分工与降级原因', () => {
    const detail = routerOrchestrationDetail(receipt({
      source: 'rule_fallback',
      fallbackReason: 'no_upstream_key',
      workersReason: 'ai_too_many_workers'
    }));
    expect(detail).toContain('总指挥:minimax-m31-flash');
    expect(detail).toContain('查资料 → glm-5.3-flash');
    expect(detail).toContain('规则兜底');
    expect(detail).toContain('分工被丢弃');
  });

  it('不是 orchestration 事件 → 没有回执(界面不替它猜)', () => {
    const ev = { kind: 'done', sessionId: 's1', reason: 'completed' } as CoreEvent;
    expect(orchestrationFromEvent(ev)).toBeNull();
  });

  it('orchestration 事件 → 回执(字段原样带出来)', () => {
    const ev = {
      kind: 'orchestration',
      sessionId: 's1',
      known: false,
      needed: true,
      difficulty: '',
      commander: '',
      workers: [],
      reason: 'no_decision_model',
      source: '',
      workersReason: '',
      fallbackReason: '',
      paramsReason: '',
      decisionCostUsd: 0,
      decisionPriced: false,
      decisionCostUnknown: false,
      decisionUsageEstimated: false
    } as CoreEvent;
    const o = orchestrationFromEvent(ev);
    expect(o).toBeTruthy();
    expect(o!.known).toBe(false);
    expect(o!.needed).toBe(true);
    expect(o!.reason).toBe('no_decision_model');
  });

  it('这一轮本来就不需要编排 → 没有回执(界面据此清掉上一轮的)', () => {
    const ev = {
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
    } as CoreEvent;
    // 返回 null 是有意的:状态栏**永远不许显示过期一轮的编排**
    expect(orchestrationFromEvent(ev)).toBeNull();
  });
});
