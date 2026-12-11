/**
 * 决策结果缓存(进程内,短 TTL)。
 *
 * 为什么要有:同一个任务被重复提交时(重试、多路并发、用户重复点击),
 * 没必要再判一次 —— 决策那一跳是真金白银(规格 §14.1)。
 *
 * 键 = 角色 + 任务正文 + 七个特征 + 候选池。
 * 候选池变了(换了模型、换了密钥)键就变 —— 旧结论对新池子不成立。
 *
 * TTL 短(默认 2 分钟):模型的能力会变,缓存太久会让一次过时的判断用很久。
 */
import { createHash } from 'node:crypto';
import type {
  DecisionCandidate,
  DecisionFeatures,
  DecisionOutput,
  Role,
  RoleAssignment
} from '@hermes/router-core';
import { DECISION_PROMPT_VERSION } from './decision-prompt.js';

/**
 * 缓存里放的那份结论。
 *
 * 带分工:一次决策输出整个编排(总指挥 + 若干批量分工),
 * 缓存里只存总指挥的话,第二次命中就会把分工丢掉 —— 那不叫复用结论,
 * 那叫给了半个结论。
 */
export interface CachedDecision extends DecisionOutput {
  /** 这次给出的批量分工(已校验、已截断) */
  workers: RoleAssignment[];
  /**
   * 参数被丢弃的原因;没丢就是空串。
   *
   * **也存进缓存**:命中缓存时那一跳压根没发出去 ——
   * 但「填了却被丢掉的那几项」照样要如实告知(与 workersReason 同一个口径)。
   */
  paramsReason: string;
}

/** 缓存默认存活多久(毫秒)。 */
export const DECISION_CACHE_TTL_MS = 120000;

/** 最多留多少条。超了按插入顺序淘汰最老的。 */
const MAX_ENTRIES = 64;

export class DecisionCache {
  private readonly map = new Map<string, { value: CachedDecision; at: number }>();

  constructor(
    private readonly ttlMs: number = DECISION_CACHE_TTL_MS,
    private readonly maxEntries: number = MAX_ENTRIES
  ) {}

  /** 命中就返回那份结论;过期或没有就是 null。 */
  get(key: string): CachedDecision | null {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return hit.value;
  }

  set(key: string, value: CachedDecision): void {
    const now = Date.now();
    // 顺手清掉过期的 —— 免得它们一直占着位置。
    for (const [k, v] of this.map) {
      if (now - v.at > this.ttlMs) this.map.delete(k);
    }
    this.map.delete(key);
    this.map.set(key, { value, at: now });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  get size(): number {
    return this.map.size;
  }

  /** 清空。测试里连着跑几个用例时用 —— 缓存会跨用例干扰。 */
  clear(): void {
    this.map.clear();
  }
}

/**
 * 缓存键:提示词版本 + 角色 + 任务正文 + 七个特征 + 候选池 + 批量档候选池。
 *
 * 任务正文用**送进模型的那一份**(截断后的):模型看到什么,键就算什么 ——
 * 否则两个截断后相同的长任务会拿到不同的键,缓存白存。
 *
 * 批量档候选池也要进键:决策载荷里带了 worker_candidates,
 * 池子变了载荷就变了 —— 键不变的话,会拿旧池子里的结论去配新池子。
 *
 * **提示词版本也必须进键**:提示词一升级,旧版本算出来的结论**不能**被
 * 新版本命中 —— 命中了的话,账本上会把那次判断记成新版本做的
 * (命中时写进去的是**当前常量**),溯源就断了。
 * 这跟「正文改了没升版」是同一个毛病,只是发生在缓存这一层:
 * 同一个版本号必须永远对应同一份提示词,不同版本的结论不许互相命中。
 */
export function decisionCacheKey(
  role: Role,
  task: string,
  features: DecisionFeatures,
  candidates: DecisionCandidate[],
  workerCandidates: string[],
  /** 这次用的提示词版本;默认当前版本 */
  promptVersion: string = DECISION_PROMPT_VERSION
): string {
  const parts = [
    promptVersion,
    role,
    task,
    String(features.msgLen),
    String(features.hasCode),
    String(features.multiStep),
    String(features.ctxTokens),
    String(features.toolCalls),
    String(features.prevFailed),
    String(features.turn),
    candidates.map((c) => c.id + ':' + c.tier).join(','),
    workerCandidates.join(',')
  ];
  return createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
}
