import { randomUUID } from 'node:crypto';
import type { EventBus } from '../server/events.js';
import type { ToolTier } from '../sandbox/tiers.js';
import { PARAMS } from '../config/params.js';

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  toolId: string;
  tier: ToolTier;
  args: Record<string, unknown>;
  /** 命中规则的人话理由 */
  reason: string;
  /** 影响范围摘要(命令全文 / 精确路径 / 文件数) */
  summary: string;
  createdAt: number;
}

export interface ApprovalDecision {
  decision: 'approve' | 'reject' | 'modify';
  /** decision=modify 时的改写后参数 */
  args?: Record<string, unknown>;
  reason?: string;
}

interface Pending {
  req: ApprovalRequest;
  resolve: (d: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 审批管理器(规格 §3.3.3 阻塞式审批流)。
 *
 * Core 发出 approval_request → 该次工具调用挂起 →
 * UI 批准 / 拒绝 / 改写参数 → 决策回传 Core 恢复执行。
 * 超时(默认 5 分钟)自动拒绝,保证「无桌面端时不悬挂」。
 */
export class ApprovalManager {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly bus?: EventBus) {}

  request(req: ApprovalRequest, opts?: { timeoutMs?: number }): Promise<ApprovalDecision> {
    const timeoutMs = opts?.timeoutMs ?? PARAMS.approvalTimeout;
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        resolve({
          decision: 'reject',
          reason: '审批超时(' + timeoutMs + 'ms),已自动拒绝'
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pending.set(req.id, { req, resolve, timer });

      this.bus?.publish({
        kind: 'approval_request',
        sessionId: req.sessionId,
        approvalId: req.id,
        toolId: req.toolId,
        tier: req.tier,
        summary: req.summary,
        reason: req.reason,
        args: req.args
      });
    });
  }

  /** UI 回传决策 */
  resolve(id: string, decision: ApprovalDecision): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.bus?.publish({
      kind: 'approval_resolved',
      sessionId: p.req.sessionId,
      approvalId: id,
      decision: decision.decision
    });
    p.resolve(decision);
    return true;
  }

  /** 待审批列表 */
  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }

  count(): number {
    return this.pending.size;
  }

  static newId(): string {
    return 'ap-' + randomUUID().slice(0, 8);
  }
}
