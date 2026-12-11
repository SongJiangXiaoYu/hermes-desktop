import type { DatabaseSync } from 'node:sqlite';
import { getProviderPolicy } from './policy.js';

/**
 * 供应商并发限流闸 —— **真闸**,不是配了没人执行的那种。
 *
 * 平台给每家供应商下发一个并发上限(platform_provider.max_concurrency)。
 * 在这个闸接上之前,那个上限只是控制台上的一个数字:运营以为限流生效了,
 * 实际上并发照样冲上去,把上游打挂,然后熔断、全线变慢 ——
 * 「配了但没人执行」比「没配」更坏,因为它让人以为有人在管。
 *
 * 上限怎么读:getProviderPolicy(调度侧那份,2 秒 TTL 缓存)。
 * **上限 0 = 不限**(默认行为,与平台上线前一致)。
 *
 * 口径只有这一处:模型路由、平台服务、界面三处都从这里取。
 */

/** 429 的 Retry-After(秒)。给客户端一个明确的等待时间,别让它硬撞。 */
export const RATE_LIMIT_RETRY_AFTER_SEC = 60;

/** 每家供应商当前占用的名额。 */
const activeSlots = new Map<string, number>();

export interface ProviderSlot {
  /** 拿到名额了吗 */
  ok: boolean;
  /** 这家供应商的上限(0 = 不限) */
  limit: number;
  /** 当前占用数 */
  active: number;
  /** 建议等多久再试(秒) */
  retryAfterSec: number;
  /** 释放名额(幂等:调多次也只释放一次) */
  release: () => void;
}

/**
 * 占用一个并发名额。
 *
 * 释放函数是**幂等**的:同一条请求可能走好几条出口(上游报错、断流、正常结束),
 * 每条都调一次释放,也不能把名额多放掉 —— 多放等于限流失效。
 */
export function acquireProviderSlot(
  provider: string,
  db?: DatabaseSync | null
): ProviderSlot {
  const limit = getProviderPolicy(provider, db).max_concurrency;
  const active = activeSlots.get(provider) ?? 0;
  if (limit > 0 && active >= limit) {
    return {
      ok: false,
      limit,
      active,
      retryAfterSec: RATE_LIMIT_RETRY_AFTER_SEC,
      release: () => { /* 没拿到名额,没什么可放的 */ }
    };
  }
  activeSlots.set(provider, active + 1);
  let released = false;
  return {
    ok: true,
    limit,
    active: active + 1,
    retryAfterSec: 0,
    release: () => {
      if (released) return;
      released = true;
      const cur = activeSlots.get(provider) ?? 1;
      const next = cur - 1;
      if (next <= 0) activeSlots.delete(provider);
      else activeSlots.set(provider, next);
    }
  };
}

/** 这家供应商现在占用了几个名额(界面/平台看运行态用)。 */
export function activeProviderSlots(provider: string): number {
  return activeSlots.get(provider) ?? 0;
}

/** 清空计数(测试用;生产不要调)。 */
export function resetProviderSlots(): void {
  activeSlots.clear();
}
