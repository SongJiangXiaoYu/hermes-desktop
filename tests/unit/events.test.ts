import { describe, expect, it } from 'vitest';
import { EventBus } from '@hermes/core/server/events';
import type { EventEnvelope } from '@hermes/shared';

describe('EventBus', () => {
  it('publish 分配递增序号', () => {
    const bus = new EventBus();
    const a = bus.publish({ kind: 'core.ready', version: '0.1.0' });
    const b = bus.publish({ kind: 'done', sessionId: 's1', reason: 'completed' });
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    expect(bus.currentSeq).toBe(2);
  });

  it('subscribe 能收到事件,且返回退订函数', () => {
    const bus = new EventBus();
    const got: EventEnvelope[] = [];
    const off = bus.subscribe((e) => got.push(e));
    bus.publish({ kind: 'core.ready', version: '0.1.0' });
    off();
    bus.publish({ kind: 'done', sessionId: 's1', reason: 'completed' });
    expect(got.length).toBe(1);
  });

  it('单个订阅者抛错不影响其他订阅者', () => {
    const bus = new EventBus();
    const got: EventEnvelope[] = [];
    bus.subscribe(() => { throw new Error('boom'); });
    bus.subscribe((e) => got.push(e));
    expect(() => bus.publish({ kind: 'core.ready', version: '0.1.0' })).not.toThrow();
    expect(got.length).toBe(1);
  });

  it('replaySince 返回 seq 更大的事件(断线补齐)', () => {
    const bus = new EventBus();
    for (let i = 0; i < 5; i++) bus.publish({ kind: 'done', sessionId: 's' + i, reason: 'completed' });
    const replayed = bus.replaySince(2);
    expect(replayed.map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it('replaySince(0) 返回缓冲区内的全部事件', () => {
    const bus = new EventBus(3);
    for (let i = 0; i < 10; i++) bus.publish({ kind: 'done', sessionId: 's', reason: 'completed' });
    expect(bus.replaySince(0).map((x) => x.seq)).toEqual([8, 9, 10]);
  });

  it('缓冲区按 replayWindow 滚动,保留最近 N 条', () => {
    const bus = new EventBus(3);
    for (let i = 0; i < 10; i++) bus.publish({ kind: 'done', sessionId: 's', reason: 'completed' });
    const replayed = bus.replaySince(0);
    expect(replayed.map((e) => e.seq)).toEqual([8, 9, 10]);
  });
});