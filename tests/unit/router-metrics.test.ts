import { describe, expect, it } from 'vitest';
import { aggregateMetrics, latencyStats, percentile, type MetricsRow } from '../../apps/router/src/metrics.js';

/**
 * 指标聚合的口径。
 *
 * 这些数是运营方看的:降级率、决策慢不慢、钱花在哪一跳。
 * 口径写在聚合函数里 —— 消费方不再自己数一遍(两个口径迟早对不上)。
 */

/** 造一行决策记录。 */
function decisionRow(over: Partial<MetricsRow> = {}): MetricsRow {
  return {
    kind: 'decision',
    tier: 'fast',
    provider: 'minimax',
    status: 'ok',
    latencyMs: 100,
    costUsd: 0.0000033,
    createdAt: 1_000,
    decision: JSON.stringify({
      source: 'ai',
      difficulty: 'normal',
      preferredModel: 'minimax-m3',
      reason: '',
      confidence: 0.9,
      promptVersion: 'decision-prompt/v4',
      fallbackReason: '',
      latencyMs: 100
    }),
    ...over
  };
}

/** 造一行执行记录。 */
function executionRow(over: Partial<MetricsRow> = {}): MetricsRow {
  return {
    kind: 'usage',
    tier: 'flagship',
    provider: 'minimax',
    status: 'ok',
    latencyMs: 2000,
    costUsd: 0.000027,
    createdAt: 1_000,
    decision: '',
    ...over
  };
}

describe('延迟分位', () => {
  it('p50/p95 取真实出现过的那个数(最近秩,不插值)', () => {
    const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(sorted, 50)).toBe(50);
    expect(percentile(sorted, 95)).toBe(100);
    // 插值法会给出 55 / 97 —— 那两个数**没有发生过**,
    // 报出去像实测值,其实是算出来的。
    expect(percentile(sorted, 50)).not.toBe(55);
  });

  it('没有样本时是 0,count 也是 0(「没有延迟」不是「延迟 0ms」)', () => {
    const s = latencyStats([]);
    expect(s.count).toBe(0);
    expect(s.p50).toBe(0);
    expect(s.max).toBe(0);
  });

  it('统计给出 p50/p95/均值/最大值', () => {
    const s = latencyStats([10, 20, 30, 40]);
    expect(s.count).toBe(4);
    expect(s.p50).toBe(20);
    expect(s.p95).toBe(40);
    expect(s.avg).toBe(25);
    expect(s.max).toBe(40);
  });
});

describe('决策与执行指标', () => {
  it('降级率 = 兜底次数 / 决策总次数', () => {
    const rows = [
      decisionRow(),
      decisionRow(),
      decisionRow({
        status: 'error',
        decision: JSON.stringify({
          source: 'rule_fallback',
          difficulty: 'easy',
          fallbackReason: 'ai_timeout',
          confidence: 0,
          latencyMs: 100
        })
      })
    ];
    const m = aggregateMetrics({ rows, ledgerRows: [] });
    expect(m.decision.count).toBe(3);
    expect(m.decision.aiCount).toBe(2);
    expect(m.decision.fallbackCount).toBe(1);
    expect(m.decision.degradeRate).toBeCloseTo(1 / 3, 4);
  });

  it('按降级原因分:每一种降级都算得出来', () => {
    const mk = (reason: string) =>
      decisionRow({
        status: 'error',
        decision: JSON.stringify({
          source: 'rule_fallback',
          difficulty: 'easy',
          fallbackReason: reason,
          confidence: 0,
          latencyMs: 100
        })
      });
    const m = aggregateMetrics({
      rows: [mk('ai_timeout'), mk('ai_timeout'), mk('ai_unreachable')],
      ledgerRows: []
    });
    expect(m.decision.byFallbackReason['ai_timeout']).toBe(2);
    expect(m.decision.byFallbackReason['ai_unreachable']).toBe(1);
  });

  it('按难度分', () => {
    const m = aggregateMetrics({
      rows: [decisionRow(), decisionRow()],
      ledgerRows: []
    });
    expect(m.decision.byDifficulty['normal']).toBe(2);
  });

  it('命中决策缓存的次数单独算出来(那一跳压根没发)', () => {
    const m = aggregateMetrics({
      rows: [
        decisionRow({
          decision: JSON.stringify({
            source: 'ai',
            difficulty: 'normal',
            cached: true,
            fallbackReason: '',
            confidence: 0.9,
            latencyMs: 0
          })
        })
      ],
      ledgerRows: []
    });
    expect(m.decision.cacheHitCount).toBe(1);
  });

  it('执行侧按档位与厂商分,失败次数单独算', () => {
    const m = aggregateMetrics({
      rows: [
        executionRow(),
        executionRow({ tier: 'fast', provider: 'qwen' }),
        executionRow({ status: 'error', tier: 'balanced', provider: 'qwen' })
      ],
      ledgerRows: []
    });
    expect(m.execution.count).toBe(3);
    expect(m.execution.errorCount).toBe(1);
    expect(m.execution.byTier['flagship']).toBe(1);
    expect(m.execution.byTier['fast']).toBe(1);
    expect(m.execution.byTier['balanced']).toBe(1);
    expect(m.execution.byProvider['qwen']).toBe(2);
  });

  it('决策与执行的延迟分开统计(两跳的耗时不是一个量级)', () => {
    const m = aggregateMetrics({
      rows: [decisionRow({ latencyMs: 50 }), executionRow({ latencyMs: 5000 })],
      ledgerRows: []
    });
    expect(m.decision.latencyMs.p50).toBe(50);
    expect(m.execution.latencyMs.p50).toBe(5000);
  });

  /**
   * 金额两套口径都留着 —— 托管模式下两者不相等。
   *
   * 合成一个数就看不出「决策开销由服务方承担」这件事了(规格 §14.1.3)。
   */
  it('真实花费与计费金额分开报(托管模式下决策开销不计入用户账)', () => {
    const m = aggregateMetrics({
      rows: [decisionRow({ costUsd: 0.0000033 }), executionRow({ costUsd: 0.000027 })],
      ledgerRows: [
        { kind: 'decision', amountUsd: 0 },
        { kind: 'usage', amountUsd: 0.000027 }
      ]
    });
    expect(m.cost.realUsdByKind['decision']).toBeCloseTo(0.0000033, 10);
    expect(m.cost.billedUsdByKind['decision']).toBe(0);
    expect(m.cost.billedUsdByKind['usage']).toBeCloseTo(0.000027, 10);
    expect(m.cost.realUsdTotal).toBeCloseTo(0.0000303, 10);
    expect(m.cost.billedUsdTotal).toBeCloseTo(0.000027, 10);
  });

  it('一条记录都没有时全是 0,不是 NaN', () => {
    const m = aggregateMetrics({ rows: [], ledgerRows: [] });
    expect(m.totals.requests).toBe(0);
    expect(m.decision.degradeRate).toBe(0);
    expect(m.decision.latencyMs.count).toBe(0);
    expect(m.cost.realUsdTotal).toBe(0);
    expect(Number.isNaN(m.decision.degradeRate)).toBe(false);
  });

  it('决策记录读不出来时不算成降级(读不到 ≠ 没发生)', () => {
    const m = aggregateMetrics({
      rows: [decisionRow({ decision: '这不是 JSON' })],
      ledgerRows: []
    });
    expect(m.decision.count).toBe(1);
    expect(m.decision.aiCount).toBe(0);
    expect(m.decision.fallbackCount).toBe(0);
  });
});