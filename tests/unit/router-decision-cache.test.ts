/**
 * 决策缓存的键。
 *
 * 键里必须带**提示词版本**:提示词一升级,旧版本算出来的结论不能被新版本命中 ——
 * 命中时写进账本的是**当前常量**(见 apps/router/src/decision.ts),
 * 版本不进键的话,账本会把旧版本的判断记成新版本做的,溯源就断了。
 *
 * 这跟「正文改了没升版」是同一个毛病,只是发生在缓存这一层:
 * 同一个版本号必须永远对应同一份提示词,不同版本的结论不许互相命中。
 */
import { describe, expect, it } from 'vitest';
import type { DecisionCandidate, DecisionFeatures } from '@hermes/router-core';
import { DecisionCache, decisionCacheKey } from '../../apps/router/src/decision-cache.js';
import { DECISION_PROMPT_VERSION } from '../../apps/router/src/decision-prompt.js';

const FEATURES: DecisionFeatures = {
  msgLen: 4,
  hasCode: false,
  multiStep: false,
  ctxTokens: 0,
  toolCalls: 0,
  prevFailed: false,
  turn: 1
};

const CANDIDATES: DecisionCandidate[] = [
  {
    id: 'm31-flash',
    provider: 'minimax',
    model: 'MiniMax-M3.1-Flash',
    tier: 'fast',
    ctxWindow: 1000000,
    supportsTools: true,
    desc: ''
  }
];

describe('决策缓存键', () => {
  it('提示词版本不同的两次决策不会互相命中缓存', () => {
    const v4 = decisionCacheKey('commander', '同一个任务', FEATURES, CANDIDATES, [], 'decision-prompt/v4');
    const v5 = decisionCacheKey('commander', '同一个任务', FEATURES, CANDIDATES, [], 'decision-prompt/v5');

    // 键必须不同 —— 不同版本的结论不能混在一格里
    expect(v4).not.toBe(v5);

    const cache = new DecisionCache();
    cache.set(v4, {
      difficulty: 'easy',
      preferredModel: 'm31-flash',
      reason: '任务简单',
      confidence: 0.9,
      workers: [],
      paramsReason: ''
    });

    // 新版本查旧版本写下的那一格 → 查不到:
    // 这一跳必须真去问模型,不能拿旧版本的结论冒充新版本的判断。
    expect(cache.get(v5)).toBeNull();
    // 同一版本 → 照旧命中(缓存没白存)
    expect(cache.get(v4)).not.toBeNull();
  });

  it('默认用当前提示词版本', () => {
    const key = decisionCacheKey('commander', '同一个任务', FEATURES, CANDIDATES, []);
    expect(key).toBe(
      decisionCacheKey('commander', '同一个任务', FEATURES, CANDIDATES, [], DECISION_PROMPT_VERSION)
    );
  });

  it('别的要素变了也换键(版本进去了没把别的挤掉)', () => {
    const base = decisionCacheKey('commander', '任务', FEATURES, CANDIDATES, [], 'decision-prompt/v4');
    // 角色不同
    expect(decisionCacheKey('batch', '任务', FEATURES, CANDIDATES, [], 'decision-prompt/v4')).not.toBe(base);
    // 正文不同
    expect(decisionCacheKey('commander', '另一个任务', FEATURES, CANDIDATES, [], 'decision-prompt/v4')).not.toBe(base);
    // 批量档候选池不同
    expect(decisionCacheKey('commander', '任务', FEATURES, CANDIDATES, ['m31-flash'], 'decision-prompt/v4')).not.toBe(base);
  });
});
