/**
 * 「输出安全审核」这一层的契约(理由码与理由文案)。
 *
 * ⚠ **它不是内容合规判定**:
 *   这一层跑的是**本地规则**(纯规则,不调模型、不花钱),
 *   查的是「这段输出有没有明显的问题」(空回答 / 超长 / 疑似凭据),
 *   **不是**「这段内容合不合规」。合规判定要有模型审核 + 策略口径,
 *   那是平台侧的事(那边才有 Key 托管与审核模型)。
 *   界面、事件、文档都必须照实说「本地规则检查」——
 *   拿一个规则检查冒充合规审核,就是拿假数据冒充结论。
 *
 * **单一真源**:理由码与理由文案只在这里定义一次。
 * Core 的规则(core/agent/safety.ts)与界面的显示(ui/components/safetyModel.ts)
 * 都从这里取 —— 各写一份必然漂移(改了 Core 那份,界面显示的还是旧词)。
 */

/** 三种判定:通过 / 提醒 / 拦截。 */
export type SafetyLevel = 'ok' | 'warn' | 'block';

/** 谁做的检查。本轮只有本地规则这一种。 */
export type SafetyChecker = 'local-rules';

/**
 * 命中的理由码。
 *
 * ⚠ **取值不要改**:事件里带着它们,界面按它们显示文案。
 *   要改就改这一处(Core 与界面都从这里取)。
 */
export const SAFETY_REASONS = {
  /** 去掉空白后没有内容 —— 这一轮压根没有可交付的东西。 */
  emptyAnswer: 'empty_answer',
  /** 超过长度上限。 */
  tooLong: 'too_long',
  /** 疑似泄露凭据。 */
  possibleCredentialLeak: 'possible_credential_leak'
} as const;

export type SafetyReason = (typeof SAFETY_REASONS)[keyof typeof SAFETY_REASONS];

/** 理由码 → 人话(告警文案与状态栏 tooltip 都用它)。 */
export const SAFETY_REASON_LABELS: Record<SafetyReason, string> = {
  empty_answer: '输出为空',
  too_long: '回答超过长度上限',
  possible_credential_leak: '疑似出现凭据'
};
