import type { CoreEvent, EventEnvelope } from '@hermes/shared';
import { PARAMS } from '../config/params.js';

type Listener = (e: EventEnvelope) => void;

/**
 * 事件总线:为每个事件分配全局递增序号,并保留最近 replayWindow 条,
 * 供 WS 断线重连后按序号补齐缺失事件(设计规格 v0.2 §6 传输层)。
 */
export class EventBus {
  private seq = 0;
  private readonly listeners = new Set<Listener>();
  private readonly buffer: EventEnvelope[] = [];

  constructor(private readonly replayWindow: number = PARAMS.eventReplayWindow) {}

  publish(event: CoreEvent): EventEnvelope {
    this.seq += 1;
    const envelope: EventEnvelope = { seq: this.seq, ts: Date.now(), event };
    this.buffer.push(envelope);
    if (this.buffer.length > this.replayWindow) {
      this.buffer.splice(0, this.buffer.length - this.replayWindow);
    }
    for (const fn of this.listeners) {
      try {
        fn(envelope);
      } catch {
        // 单个订阅者异常不能影响其他订阅者
      }
    }
    return envelope;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** 返回 seq 大于 given 的全部事件。缓冲区只保留最近 replayWindow 条,
   *  所以 seq 过旧的事件已无法补齐 —— 这是有界的重放窗口,不是无限历史。 */
  replaySince(given: number): EventEnvelope[] {
    return this.buffer.filter((e) => e.seq > given);
  }

  get currentSeq(): number {
    return this.seq;
  }
}
