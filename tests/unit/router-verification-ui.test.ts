import { describe, expect, it } from 'vitest';
import {
  routerVerificationCostLabel,
  routerVerificationDetail,
  routerVerificationLabel,
  splitStreamText,
  verificationFromEvent,
  type VerificationReceipt
} from '../../packages/ui/src/components/verificationModel.js';
import { routerRoleLabel } from '../../packages/ui/src/components/settingsModel.js';
import type { CoreEvent } from '@hermes/shared';

/**
 * 验收结论的界面文案。
 *
 * 最要紧的一条:**「没验成」不能显示成「通过」** ——
 * 没验过的东西说验过了,那是撒谎。
 */
describe('答案验收的界面文案', () => {
  it('通过了 → 验收通过', () => {
    const v: VerificationReceipt = {
      known: true,
      passed: true,
      issues: [],
      summary: '都满足了',
      reason: '',
      model: 'glm-5.3-flash',
      costUsd: 0,
      totalCostUsd: 0,
      priced: true,
      needed: true,
      redoState: 'none',
      firstIssues: []
    };
    expect(routerVerificationLabel(v)).toBe('验收通过');
  });

  it('没通过 → 说清有几条待确认(不是「回答错了」)', () => {
    const v: VerificationReceipt = {
      known: true,
      passed: false,
      issues: ['差一条', '差两条'],
      summary: '',
      reason: '',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: true,
      needed: true,
      redoState: 'none',
      firstIssues: []
    };
    expect(routerVerificationLabel(v)).toBe('验收:2 条待确认');
  });

  it('没验成 → 说出原因,绝不显示成「通过」', () => {
    const v: VerificationReceipt = {
      known: false,
      passed: false,
      issues: [],
      summary: '',
      reason: '没有配置调度服务,这一轮没有验收',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: false,
      needed: true,
      redoState: 'none',
      firstIssues: []
    };
    const label = routerVerificationLabel(v);
    expect(label).toContain('未验收');
    expect(label).toContain('没有配置调度服务');
    expect(label).not.toContain('通过');
  });

  it('重做过 → 说清「已自动重做一次」', () => {
    const done: VerificationReceipt = {
      known: true,
      needed: true,
      passed: false,
      issues: ['差一条', '差两条'],
      summary: '',
      reason: '',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: true,
      redoState: 'done',
      firstIssues: ['差一条']
    };
    expect(routerVerificationLabel(done)).toBe('验收:2 条待确认(已自动重做一次)');
    const passed: VerificationReceipt = { ...done, passed: true, issues: [] };
    expect(routerVerificationLabel(passed)).toBe('验收通过(已自动重做一次)');
  });

  it('重做失败 → 说清「保留上一版」(第三态不能显示成「没重做」)', () => {
    const v: VerificationReceipt = {
      known: true,
      needed: true,
      passed: false,
      issues: ['差一条'],
      summary: '',
      reason: '',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: true,
      redoState: 'failed',
      firstIssues: ['差一条']
    };
    const label = routerVerificationLabel(v);
    expect(label).toContain('自动重做失败');
    expect(label).toContain('保留上一版');
  });

  it('本来就不需要验(needed=false)→ 不与「没验成」混成一句', () => {
    const v: VerificationReceipt = {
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
    };
    const label = routerVerificationLabel(v);
    expect(label).toContain('本轮未验收');
    expect(label).not.toContain('未验收:');
  });

  it('本来就不需要验(known=false 且 needed=false)→ 没有回执(界面不挂胶囊)', () => {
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
      priced: true,
      redoState: 'none',
      firstIssues: []
    } as CoreEvent;
    // 照抄编排那边的做法:不需要 → 没有回执 → 界面把上一轮的结论清掉
    expect(verificationFromEvent(ev)).toBeNull();
  });

  it('不是 verification 事件 → 没有回执(界面不替它猜)', () => {
    const ev = { kind: 'done', sessionId: 's1', reason: 'completed' } as CoreEvent;
    expect(verificationFromEvent(ev)).toBeNull();
  });

  it('verification 事件 → 回执(字段原样带出来)', () => {
    const ev = {
      kind: 'verification',
      sessionId: 's1',
      known: true,
      needed: true,
      passed: false,
      issues: ['缺一条'],
      summary: '差一点',
      reason: '',
      model: 'glm-5.3-flash',
      costUsd: 0.00002,
      totalCostUsd: 0.00004,
      priced: true,
      redoState: 'done',
      firstIssues: ['缺一条']
    } as CoreEvent;
    const v = verificationFromEvent(ev);
    expect(v).toBeTruthy();
    expect(v!.known).toBe(true);
    expect(v!.needed).toBe(true);
    expect(v!.passed).toBe(false);
    expect(v!.issues).toEqual(['缺一条']);
    expect(v!.costUsd).toBeCloseTo(0.00002, 10);
    // 两个费用口径各自带出来
    expect(v!.totalCostUsd).toBeCloseTo(0.00004, 10);
    // 重做的三态
    expect(v!.redoState).toBe('done');
    expect(v!.firstIssues).toEqual(['缺一条']);
  });
});

/**
 * 验收结论的 tooltip(状态栏那粒胶囊的完整说明)。
 *
 * 最要紧的一条:**上一版没达标的地方必须说出来** ——
 * 重做成功且复验通过时,最终结论里一个字都没有:
 * 只把它显示出来,用户永远看不到上一版 A 到底哪儿没达标。
 */
describe('验收结论的完整说明(tooltip)', () => {
  it('重做过且复验通过 → 也要说清上一版哪儿没达标', () => {
    const v: VerificationReceipt = {
      known: true,
      passed: true,
      issues: [],
      summary: '都满足了',
      reason: '',
      model: 'glm-5.3-flash',
      costUsd: 0,
      totalCostUsd: 0,
      priced: true,
      needed: true,
      redoState: 'done',
      firstIssues: ['缺一条要求']
    };
    const detail = routerVerificationDetail(v);
    expect(detail).toContain('缺一条要求');
    // 结论也要在(tooltip 不能只说问题、不说结果)
    expect(detail).toContain('都满足了');
  });

  it('没重做 → tooltip 就是这一次的待确认(不凭空多一段)', () => {
    const v: VerificationReceipt = {
      known: true,
      passed: false,
      issues: ['差一条', '差两条'],
      summary: '',
      reason: '',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: true,
      needed: true,
      redoState: 'none',
      firstIssues: []
    };
    const detail = routerVerificationDetail(v);
    expect(detail).toContain('差一条');
    expect(detail).toContain('差两条');
    expect(detail).not.toContain('上一版');
  });

  it('没验成 → 说清原因(绝不显示成「通过」)', () => {
    const v: VerificationReceipt = {
      known: false,
      passed: false,
      issues: [],
      summary: '',
      reason: '没有配置调度服务,这一轮没有验收',
      model: '',
      costUsd: 0,
      totalCostUsd: 0,
      priced: false,
      needed: true,
      redoState: 'none',
      firstIssues: []
    };
    const detail = routerVerificationDetail(v);
    expect(detail).toContain('没有配置调度服务');
    expect(detail).not.toContain('通过');
  });
});

/**
 * 重做时流式气泡的切分。
 *
 * 切分逻辑原来是 App.tsx 里的一段内联代码,零测试覆盖:
 * 将来任一侧重构都会**静默**退化(界面粘成一段,不报错)。
 * 抽成纯函数之后,两条口径都能钉住:
 *   剥掉上一版、保留新内容;
 *   对不上时**不丢内容**(A+B 挤在一个气泡)。
 */
describe('重做时的气泡切分', () => {
  it('当前文本以上一版开头 → 剥掉上一版、保留新内容', () => {
    const split = splitStreamText('第一版。第二版。', '第一版。');
    expect(split.text).toBe('第二版。');
    expect(split.newBubble).toBe(true);
  });

  it('当前文本就是上一版 → 整段剥掉(重做另起一个气泡)', () => {
    const split = splitStreamText('第一版。', '第一版。');
    expect(split.text).toBe('');
    expect(split.newBubble).toBe(true);
  });

  it('对不上 → 不切,A+B 挤在一个气泡但一个字都不丢', () => {
    const split = splitStreamText('另一段完全不同的内容', '第一版。');
    expect(split.text).toBe('另一段完全不同的内容');
    expect(split.newBubble).toBe(false);
  });

  it('压根没有文本 → 什么都不动', () => {
    const split = splitStreamText('', '第一版。');
    expect(split.text).toBe('');
    expect(split.newBubble).toBe(false);
  });

  it('上一版是空串 → 重做后新吐的字原样保留', () => {
    const split = splitStreamText('重做后的回答', '');
    expect(split.text).toBe('重做后的回答');
    expect(split.newBubble).toBe(true);
  });
});

/**
 * 角色在界面上写中文 —— 角色说的是「这个角色干什么」,
 * 写 commander / batch 等英文代号等于让用户去翻文档。
 */
describe('角色的展示名', () => {
  it('四个角色都有中文说法', () => {
    expect(routerRoleLabel('commander')).toBe('总指挥');
    expect(routerRoleLabel('batch')).toBe('批量');
    expect(routerRoleLabel('escalate')).toBe('升级');
    expect(routerRoleLabel('judge')).toBe('验收');
  });

  it('不认识的角色原样回显(不猜)', () => {
    expect(routerRoleLabel('future_role')).toBe('future_role');
    expect(routerRoleLabel('')).toBe('未知角色');
  });
});

/**
 * 验收费用的显示位。
 *
 * **未定价不是 0 元**:没核对过官网价的模型,显示 $0.0000 等于告诉用户
 * 「这次是免费的」—— 那是骗人。
 */
describe('验收费用的显示', () => {
  const base: VerificationReceipt = {
    known: true,
    passed: true,
    issues: [],
    summary: '',
    reason: '',
    model: 'glm-5.3-flash',
    costUsd: 0.00002,
    totalCostUsd: 0.00004,
    priced: true,
    needed: true,
    redoState: 'none',
    firstIssues: []
  };

  it('已定价 → 显示总额(重做时是两次之和)', () => {
    expect(routerVerificationCostLabel(base)).toBe('$0.000040');
  });

  it('没核对过价 → 显示「未定价」,绝不显示 0 元', () => {
    const label = routerVerificationCostLabel({ ...base, priced: false, totalCostUsd: 0 });
    expect(label).toBe('未定价');
    expect(label).not.toContain('$0.0000');
  });

  it('没验成 → 没有费用可言', () => {
    const label = routerVerificationCostLabel({
      ...base, known: false, priced: false, reason: '没有配置调度服务,这一轮没有验收'
    });
    expect(label).toContain('没有费用');
    expect(label).not.toContain('$0.0000');
  });

  it('tooltip 里也要有费用', () => {
    expect(routerVerificationDetail(base)).toContain('验收费用');
  });
});
