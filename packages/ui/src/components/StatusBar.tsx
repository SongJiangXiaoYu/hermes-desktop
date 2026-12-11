import { IconFolder, IconShield, IconWarn } from './Icons.js';
import {
  routerCostLabel,
  routerDecisionLabel,
  routerDecisionLatencyLabel,
  routerDifficultyLabel,
  routerProviderLabel
} from './settingsModel.js';
import {
  routerVerificationCostLabel,
  routerVerificationDetail,
  routerVerificationLabel,
  type VerificationReceipt
} from './verificationModel.js';
import {
  routerSafetyDetail,
  routerSafetyLabel,
  type SafetyReceipt
} from './safetyModel.js';
import {
  routerOrchestrationDetail,
  routerOrchestrationLabel,
  type OrchestrationReceipt
} from './orchestrationModel.js';

export interface StatusBarProps {
  connected: boolean;
  coreVersion?: string;
  workDir?: string;
  sandbox?: string;
  contextUsed?: number;
  contextTotal?: number;
  /** 托盘角标:待处理推送数量 */
  badge?: number;
  /**
   * 调度回执:这次实际用了哪个模型、花了多少钱,以及**这次是怎么选出来的**。
   *
   * 没有回执就不显示 —— 调度服务没说的事,界面不替它猜。
   */
  /**
   * 答案验收的回执。
   *
   * 没有回执就不显示 —— 没验过的东西不能说验过了。
   */
  verification?: VerificationReceipt;
  /**
   * 编排回执:这一轮是一个总指挥带几个分工。
   *
   * 没有回执就不显示 —— 没编排过的事不能说成编排过。
   */
  orchestration?: OrchestrationReceipt;
  /**
   * 输出检查回执(Core 那个「输出安全审核」节点)。
   *
   * 没有回执就不显示 —— 没检查过的东西不能说它通过了
   * (检查被关掉时 Core 压根不发事件,那一栏就该是空的)。
   */
  safety?: SafetyReceipt;
  routerUsage?: {
    provider: string;
    model: string;
    costUsd: number;
    priced: boolean;
    /** 判出来的难度:easy / normal / hard */
    difficulty: string;
    /** 结论从哪来:ai / rule_fallback / pinned(客户端点的名) */
    decisionSource: string;
    /** 决策那一跳的耗时(毫秒) */
    decisionLatencyMs: number;
    /**
     * 决策模型 id —— **那一跳压根没发出去时是空串**。
     *
     * 状态栏靠它决定要不要显示耗时:那一跳没发过,那个耗时是算规则兜底
     * 花的,显示成「决策 0.0s」读着像「判了一次、用了 0 秒」。
     */
    decisionModel: string;
  };
}

export function StatusBar(props: StatusBarProps) {
  // 这一跳显示的难度。
  //
  // 钉住形式那一跳**自己没判过难度**(元数据行里是空串)——
  // 但这一轮的难度调度服务**判过**(在编排响应里)。
  // 拿编排那个难度补位,是为了别让「未识别」挂在明明判过难度的界面上。
  // 没有编排就没有难度可补 —— 那时显示「未识别」是如实的。
  const difficulty = props.routerUsage?.difficulty || props.orchestration?.difficulty || '';
  return (
    <footer className='status'>
      <span className='sk'>
        <span className={'dot' + (props.connected ? '' : ' bad')} />
        {props.connected
          ? '核心已连接' + (props.coreVersion ? ' · v' + props.coreVersion : '')
          : '核心未连接'}
      </span>
      {props.workDir ? (
        <span className='sk'><IconFolder size={12} /><span>{props.workDir}</span></span>
      ) : null}
      {props.sandbox ? (
        <span className='sk'><IconShield size={12} /><span>{props.sandbox}</span></span>
      ) : null}
      <span className='sp' />
      {props.badge ? (
        <span className='sk'><IconWarn size={12} /><span>待办 {props.badge}</span></span>
      ) : null}
      {props.contextTotal ? (
        <span className='pill'>
          上下文 {((props.contextUsed ?? 0) / 1000).toFixed(1)}k / {props.contextTotal / 1000}k
        </span>
      ) : null}
      {props.verification ? (
        <span
          className='pill'
          title={routerVerificationDetail(props.verification)}
          style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {routerVerificationLabel(props.verification)}
          {props.verification.known
            ? ' · ' + routerVerificationCostLabel(props.verification)
            : ''}
        </span>
      ) : null}
      {props.orchestration ? (
        <span
          className='pill'
          title={routerOrchestrationDetail(props.orchestration)}
          // 宽一点:那句现在还带**编排模式**(「总指挥 + 3 个分工(按顺序做)」),
          // 260 会把模式截掉 —— 截掉的那半句正是这一轮最要紧的信息。
          style={{ maxWidth: 340, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {routerOrchestrationLabel(props.orchestration)}
        </span>
      ) : null}
      {props.safety ? (
        <span
          className='pill'
          title={routerSafetyDetail(props.safety)}
          style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {routerSafetyLabel(props.safety)}
        </span>
      ) : null}
      {props.routerUsage ? (
        <span
          className='pill'
          title={'本次调度：' + routerProviderLabel(props.routerUsage.provider) + ' · ' + props.routerUsage.model +
            (difficulty ? ' · 难度' + routerDifficultyLabel(difficulty) : '')}
          style={{ maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {routerDecisionLabel(props.routerUsage.decisionSource, difficulty)}
          {' → '}
          {props.routerUsage.model}
          {'（' + routerDecisionLatencyLabel(
            props.routerUsage.decisionModel,
            props.routerUsage.decisionLatencyMs
          ) + '）'}
          {' · '}
          {routerCostLabel(props.routerUsage.costUsd, props.routerUsage.priced)}
        </span>
      ) : null}
    </footer>
  );
}