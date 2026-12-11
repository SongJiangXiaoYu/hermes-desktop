import { describe, expect, it } from 'vitest';
import {
  UpstreamBreakers,
  breakers,
  setBreakerAlertSink,
  type BreakerAlert
} from '../../apps/router/src/breaker.js';
import {
  BREAKER_SCOPE_DECISION,
  BREAKER_SCOPE_EXECUTION
} from '../../apps/router/src/constants.js';

/**
 * 熔断告警通道的口径。
 *
 * 熔断状态本身活在**进程内**(Map):跨进程看不见,重启就清零。
 * 平台控制台只能靠轮询看快照 —— 「出事了」这件事没人记录。
 *
 * 告警行是跨进程可见的那一半:熔断打开写一条,冷却结束恢复再写一条。
 * 状态变化都留痕 —— 只记「出事」不记「好了」,看到的人会以为还坏着。
 *
 * 告警的**去处是可注入的**:单测里接一个收集器,生产里接账本。
 * 熔断器本身不碰数据库 —— 它是个状态机,让它写库就分不开了。
 */

/** 一个可以拨的时钟。 */
function fakeClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    }
  };
}

/** 收集告警的收集器。 */
function collector(): { alerts: BreakerAlert[]; sink: (a: BreakerAlert) => void } {
  const alerts: BreakerAlert[] = [];
  return { alerts, sink: (a) => alerts.push(a) };
}

describe('熔断告警:状态变化都留痕', () => {
  it('没到阈值不告警(一次网络抖动不该惊动任何人)', () => {
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, Date.now, c.sink);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(0);
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
  });

  it('首次进入熔断 → 写一条 open 告警', () => {
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, Date.now, c.sink);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(1);
    const alert = c.alerts[0]!;
    expect(alert.state).toBe('open');
    expect(alert.scope).toBe(BREAKER_SCOPE_EXECUTION);
    expect(alert.provider).toBe('minimax');
    expect(alert.failures).toBe(2);
    expect(alert.cooldownMs).toBe(30_000);
    expect(alert.id).not.toBe('');
    expect(alert.createdAt).toBeGreaterThan(0);
    // 文案要能直接给人看:谁、哪一跳、发生了什么
    expect(alert.message).toContain('minimax');
  });

  it('同一轮熔断里继续失败 → 不再写告警(不是每次失败都写一条)', () => {
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, Date.now, c.sink);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(1);
    // 熔断中还在失败 —— 流量本来就进不来,再写就是噪音
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(1);
  });

  it('冷却期满探针失败 → 重新打开是新一轮,再写一条 open', () => {
    const clock = fakeClock();
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, clock.now, c.sink);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    clock.advance(30_000);
    // 半开 → 探针失败 → 重新打开
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(2);
    expect(c.alerts[1]!.state).toBe('open');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
  });

  it('冷却期满探针成功 → 写一条 closed(恢复也要留痕)', () => {
    const clock = fakeClock();
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, clock.now, c.sink);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    clock.advance(30_000);
    b.recordSuccess(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(2);
    const closed = c.alerts[1]!;
    expect(closed.state).toBe('closed');
    expect(closed.provider).toBe('minimax');
    expect(closed.scope).toBe(BREAKER_SCOPE_EXECUTION);
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
  });

  it('从没熔断过就成功 → 不写 closed(没出事就不用报「好了」)', () => {
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, Date.now, c.sink);
    b.recordSuccess(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordSuccess(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(0);
  });

  it('决策跳与执行跳分开告警(坏的是哪一跳要说清)', () => {
    const c = collector();
    const b = new UpstreamBreakers(2, 30_000, Date.now, c.sink);
    b.recordFailure(BREAKER_SCOPE_DECISION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(c.alerts).toHaveLength(0);
    b.recordFailure(BREAKER_SCOPE_DECISION, 'minimax');
    expect(c.alerts).toHaveLength(1);
    expect(c.alerts[0]!.scope).toBe(BREAKER_SCOPE_DECISION);
  });
});

describe('熔断告警:写不进去也不能影响主流程', () => {
  it('去处抛异常 → 熔断照常打开,状态机不受影响', () => {
    const b = new UpstreamBreakers(2, 30_000, Date.now, () => {
      throw new Error('账本写不进去(模拟)');
    });
    expect(() => {
      b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
      b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    }).not.toThrow();
    // 熔断必须照样打开:熔断是保护用户的动作,留痕是事后的事
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(true);
  });

  it('去处抛异常 → 恢复那一步也不受影响', () => {
    const clock = fakeClock();
    const b = new UpstreamBreakers(2, 30_000, clock.now, () => {
      throw new Error('账本写不进去(模拟)');
    });
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    clock.advance(30_000);
    expect(() => b.recordSuccess(BREAKER_SCOPE_EXECUTION, 'minimax')).not.toThrow();
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
  });
});

describe('熔断告警:进程级去处', () => {
  it('模块级熔断器走登记在进程上的那个去处', () => {
    const c = collector();
    setBreakerAlertSink(c.sink);
    try {
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
      expect(c.alerts).toHaveLength(1);
      expect(c.alerts[0]!.provider).toBe('minimax');
    } finally {
      setBreakerAlertSink(null);
    }
  });

  it('没登记去处 → 照样熔断(没有去处不是故障)', () => {
    setBreakerAlertSink(null);
    expect(() => {
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'qwen');
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'qwen');
    }).not.toThrow();
    expect(breakers.state(BREAKER_SCOPE_EXECUTION, 'qwen')).toBe('open');
  });
});
