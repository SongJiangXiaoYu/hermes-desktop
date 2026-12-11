import { describe, expect, it } from 'vitest';
import { aggregateMetrics, type MetricsRow } from '../../apps/router/src/metrics.js';
import { DECISION_MODEL_UNAVAILABLE } from '../../apps/router/src/constants.js';

/**
 * 未定价流量在看板里的口径。
 *
 * 没核对过官网单价的模型,调用成本是 0(见 router-core 的 costOf:
 * 没核对过单价就不产出金额)。这 0 的意思是「这次不按价算」,
 * **不是「这次免费」** —— 混在「消费统计」里,看板就看不出
 * 「有一部分流量根本没按价算」。
 *
 * 所以未定价流量要单独报出来:请求数 + 成本(成本按构造是 0)。
 * 金额三件套(成本/应收/毛利)仍然只反映已定价流量 —— 数字不变,
 * 只是把口径写明确。
 *
 * 判定只有一份:模型表的 isPriced(经 models.ts 的 isModelPriced)。
 * 这里不自己再看 source —— 两处各判一次,迟早有一天对不上。
 */

/** 造一行执行记录。 */
function row(over: Partial<MetricsRow> = {}): MetricsRow {
  return {
    kind: 'usage',
    tier: 'flagship',
    provider: 'minimax',
    status: 'ok',
    latencyMs: 1000,
    costUsd: 0,
    createdAt: 1_000,
    decision: '',
    ...over
  };
}

describe('未定价流量:单独报出来,不混进消费统计', () => {
  it('没核对过官网单价的模型 → 计入未定价请求数', () => {
    const m = aggregateMetrics({
      rows: [
        // 已核对单价(官网价抄录在模型表的 source 里)
        row({ provider: 'minimax', model: 'MiniMax-M3.1-Flash', costUsd: 0.000027 }),
        // 没核对过单价:openai 那一档的 source 是空的
        row({ provider: 'openai', model: 'gpt-5-mini' })
      ],
      ledgerRows: []
    });
    expect(m.totals.unpricedRequests).toBe(1);
    expect(m.totals.unpricedCostUsd).toBe(0);
    // 请求总数照旧 —— 未定价流量也是真实发生的请求
    expect(m.totals.requests).toBe(2);
  });

  it('已核对过单价的模型不算未定价(哪怕它单价就是 0)', () => {
    const m = aggregateMetrics({
      rows: [
        // 智谱这一档官网标注免费:单价核对过,就是 0 元,不是「未定价」
        row({ provider: 'zhipu', model: 'glm-4.7-flash' }),
        row({ provider: 'minimax', model: 'MiniMax-M3.1-Flash', costUsd: 0.000027 })
      ],
      ledgerRows: []
    });
    expect(m.totals.unpricedRequests).toBe(0);
  });

  it('占位模型名不算未定价(它压根没调用上游)', () => {
    const m = aggregateMetrics({
      rows: [
        // 决策跳没发出去时落的那一行:金额 0 是「没花钱」,不是「没核对过单价」
        row({
          kind: 'decision',
          provider: 'minimax',
          model: DECISION_MODEL_UNAVAILABLE
        })
      ],
      ledgerRows: []
    });
    expect(m.totals.unpricedRequests).toBe(0);
    expect(m.totals.unpricedCostUsd).toBe(0);
  });

  it('行里没有模型名 → 按「不知道」处理,不进未定价', () => {
    const m = aggregateMetrics({
      rows: [row({ provider: 'minimax' }), row({ provider: 'openai', model: 'gpt-5-mini' })],
      ledgerRows: []
    });
    // 没有模型名就判不了「有没有核对过单价」——
    // 把「不知道」说成「未定价」是另一种乱报。
    expect(m.totals.unpricedRequests).toBe(1);
  });

  it('金额三件套的数字不变(未定价流量成本按构造是 0)', () => {
    const m = aggregateMetrics({
      rows: [
        row({ provider: 'minimax', model: 'MiniMax-M3.1-Flash', costUsd: 0.000027 }),
        row({ provider: 'openai', model: 'gpt-5-mini' })
      ],
      ledgerRows: [{ kind: 'usage', amountUsd: 0.000027 }]
    });
    expect(m.totals.costUsd).toBeCloseTo(0.000027, 10);
    expect(m.totals.billedUsd).toBeCloseTo(0.000027, 10);
    expect(m.cost.realUsdTotal).toBeCloseTo(0.000027, 10);
  });

  it('一条记录都没有时,未定价也是 0(不是 NaN)', () => {
    const m = aggregateMetrics({ rows: [], ledgerRows: [] });
    expect(m.totals.unpricedRequests).toBe(0);
    expect(m.totals.unpricedCostUsd).toBe(0);
    expect(Number.isNaN(m.totals.unpricedCostUsd)).toBe(false);
  });
});
