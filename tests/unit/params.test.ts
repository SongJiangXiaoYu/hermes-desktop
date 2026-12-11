import { describe, expect, it } from 'vitest';
import { PARAMS } from '@hermes/core/config/params';

describe('PARAMS 参数唯一真源', () => {
  it('v0.2 §6.2 的默认值必须与规格一致', () => {
    expect(PARAMS.maxIterations).toBe(40);
    expect(PARAMS.tokenBudget).toBe(200000);
    expect(PARAMS.compressionRatio).toBe(0.8);
    expect(PARAMS.approvalTimeout).toBe(300000);
    expect(PARAMS.modelRetryCount).toBe(3);
    expect(PARAMS.circuitBreakerThreshold).toBe(5);
    expect(PARAMS.toolOutputLimit).toBe(65536);
    expect(PARAMS.memoryTopK).toBe(8);
    expect(PARAMS.recentTurns).toBe(10);
    expect(PARAMS.longNoteTokenLimit).toBe(2000);
    expect(PARAMS.minToolCalls).toBe(3);
    expect(PARAMS.minToolTypes).toBe(2);
    expect(PARAMS.skillDedupThreshold).toBe(0.7);
    expect(PARAMS.subagentConcurrency).toBe(4);
    expect(PARAMS.eventReplayWindow).toBe(500);
  });

  it('压缩阈值口径唯一:以 tokenBudget 为上限时按 compressionRatio 计算', () => {
    const effectiveWindow = Math.min(1_000_000, PARAMS.tokenBudget);
    expect(effectiveWindow).toBe(PARAMS.tokenBudget);
    expect(effectiveWindow * PARAMS.compressionRatio).toBe(160000);
  });

  it('wsReconnectBackoff 递增且封顶 15s', () => {
    const b = PARAMS.wsReconnectBackoff;
    expect(b.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < b.length; i++) expect(b[i]).toBeGreaterThan(b[i - 1]!);
    expect(b[b.length - 1]).toBe(15000);
  });

  it('PARAMS 被冻结,业务代码不能就地改写', () => {
    expect(Object.isFrozen(PARAMS)).toBe(true);
  });
});
