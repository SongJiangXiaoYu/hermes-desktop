import { describe, expect, it } from 'vitest';
import {
  BREAKER_SCOPE_DECISION,
  BREAKER_SCOPE_EXECUTION,
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD
} from '../../apps/router/src/constants.js';
import { UpstreamBreakers } from '../../apps/router/src/breaker.js';

/**
 * 熔断器的口径:连着失败几次熔断、冷却多久、什么算失败。
 *
 * 熔断是**进程内**的状态:它记的是「这家现在连不上」这件事,
 * 所以每条用例都用**全新的实例** —— 共用一个实例的话,
 * 上一条用例把它拉黑了,下一条的断言就全乱了。
 *
 * 冷却期是时间相关的:测试注入一个假时钟,把时间「拨」过去。
 * 用真的 setTimeout 等 30 秒会让测试既慢又不稳 ——
 * 而且那种测试在机器慢一点的时候就会随机变红。
 */
describe('上游熔断器', () => {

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

  it('连着失败到阈值才熔断(一次网络抖动不该拉黑一家厂商)', () => {
    const b = new UpstreamBreakers(2, 30_000);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(false);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(true);
  });

  it('成功一次就把失败计数清零(不是累计,是连续失败)', () => {
    const b = new UpstreamBreakers(2, 30_000);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordSuccess(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    // 第一次失败被成功洗掉了,所以还差一次才到阈值
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
  });

  it('冷却期满 → 半开:恢复流量,下一个真实请求当探针', () => {
    const clock = fakeClock();
    const b = new UpstreamBreakers(2, 30_000, clock.now);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(true);

    // 冷却还没过
    clock.advance(29_999);
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(true);

    // 冷却期过了 → 半开 → 不再拦(否则永远探不活)
    clock.advance(1);
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('half_open');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(false);
  });

  it('半开时探针失败 → 重新打开,冷却从头再来', () => {
    const clock = fakeClock();
    const b = new UpstreamBreakers(2, 30_000, clock.now);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    clock.advance(30_000);
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('half_open');
    // 探针失败
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(true);
  });

  it('半开时探针成功 → 熔断闭合', () => {
    const clock = fakeClock();
    const b = new UpstreamBreakers(2, 30_000, clock.now);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    clock.advance(30_000);
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('half_open');
    b.recordSuccess(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
    expect(b.status(BREAKER_SCOPE_EXECUTION, 'minimax').failures).toBe(0);
  });

  /**
   * 决策跳与执行跳分开记。
   *
   * 合用一个计数会出两种错:
   *   ① 决策跳成功把执行跳的连续失败洗掉 → 坏掉的执行路径永远熔断不了;
   *   ② 决策跳连续超时把整家拉黑 → 连能正常出答案的那家也用不了了。
   */
  it('决策跳的失败不影响执行跳,反之亦然', () => {
    const b = new UpstreamBreakers(2, 30_000);
    b.recordFailure(BREAKER_SCOPE_DECISION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_DECISION, 'minimax');
    expect(b.state(BREAKER_SCOPE_DECISION, 'minimax')).toBe('open');
    // 执行跳还是好的 —— 决策模型坏了不等于这家不能执行
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('closed');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(false);

    // 执行跳连着失败两次 → 只有执行跳熔断
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.state(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe('open');
  });

  it('熔断一家不会牵连别家', () => {
    const b = new UpstreamBreakers(2, 30_000);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'minimax')).toBe(true);
    expect(b.isBlocked(BREAKER_SCOPE_EXECUTION, 'qwen')).toBe(false);
  });

  it('状态表给出冷却还剩多久(界面要能说「还要等多久」)', () => {
    const clock = fakeClock();
    const b = new UpstreamBreakers(2, 30_000, clock.now);
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    b.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
    const s = b.status(BREAKER_SCOPE_EXECUTION, 'minimax');
    expect(s.provider).toBe('minimax');
    expect(s.scope).toBe(BREAKER_SCOPE_EXECUTION);
    expect(s.state).toBe('open');
    expect(s.failures).toBe(2);
    expect(s.cooldownLeftMs).toBe(30_000);
    clock.advance(10_000);
    expect(b.status(BREAKER_SCOPE_EXECUTION, 'minimax').cooldownLeftMs).toBe(20_000);
  });

  it('常量就是约定的那些值(改阈值要在这一处改)', () => {
    expect(BREAKER_THRESHOLD).toBe(2);
    expect(BREAKER_COOLDOWN_MS).toBe(30_000);
  });
});