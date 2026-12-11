import type { ToolTier } from '@hermes/shared';

export interface ApprovalInfo {
  approvalId: string;
  toolId: string;
  tier: ToolTier;
  /** 影响范围摘要:完整命令 / 精确路径 */
  summary: string;
  /** 命中的规则说明 */
  reason: string;
}

const TIER_LABEL: Record<ToolTier, string> = {
  safe: '安全操作',
  ask: '需要确认',
  dangerous: '危险操作'
};

/** 审批弹窗:批准 / 拒绝,危险档额外给显式警告 */
export function ApprovalModal(props: {
  approval: ApprovalInfo | null;
  onDecide: (approvalId: string, decision: 'approve' | 'reject') => void;
}) {
  const a = props.approval;
  if (!a) return null;
  const dangerous = a.tier === 'dangerous';

  return (
    <div className='mask'>
      <div className='amodal'>
        <div className='ahead'>
          <span className={'atier ' + a.tier}>{TIER_LABEL[a.tier]}</span>
          <span className='atool'>{a.toolId}</span>
        </div>

        <div className='asum'>{a.summary}</div>
        <div className='areason'>{a.reason}</div>

        {dangerous ? (
          <div className='awarn'>
            此操作不可逆,属于系统级变更。执行后无法自动撤销。
          </div>
        ) : null}

        <div className='afoot'>
          <button className='abtn ghost' onClick={() => props.onDecide(a.approvalId, 'reject')}>
            拒绝
          </button>
          <button
            className={'abtn ' + (dangerous ? 'danger' : 'primary')}
            onClick={() => props.onDecide(a.approvalId, 'approve')}
          >
            {dangerous ? '我确认执行' : '批准'}
          </button>
        </div>
      </div>
    </div>
  );
}
