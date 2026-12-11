/**
 * 参数唯一真源 —— 对应设计规格 v0.2 §6.2。
 * 后续里程碑只允许修改本文件,不允许在业务代码里硬编码常量。
 */
export interface Params {
  maxIterations: number;
  /** 单次模型请求超时(毫秒) */
  requestTimeoutMs: number;
  tokenBudget: number;
  compressionRatio: number;
  approvalTimeout: number;
  modelRetryCount: number;
  circuitBreakerThreshold: number;
  wsReconnectBackoff: number[];
  toolOutputLimit: number;
  memoryTopK: number;
  recentTurns: number;
  longNoteTokenLimit: number;
  minToolCalls: number;
  minToolTypes: number;
  skillDedupThreshold: number;
  subagentConcurrency: number;
  eventReplayWindow: number;
}

export const PARAMS: Readonly<Params> = Object.freeze({
  maxIterations: 40,
  requestTimeoutMs: 120_000,
  tokenBudget: 200_000,
  compressionRatio: 0.8,
  approvalTimeout: 300_000,
  modelRetryCount: 3,
  circuitBreakerThreshold: 5,
  wsReconnectBackoff: [1000, 2000, 4000, 8000, 15_000],
  toolOutputLimit: 65_536,
  memoryTopK: 8,
  recentTurns: 10,
  longNoteTokenLimit: 2000,
  minToolCalls: 3,
  minToolTypes: 2,
  skillDedupThreshold: 0.7,
  subagentConcurrency: 4,
  eventReplayWindow: 500
});
