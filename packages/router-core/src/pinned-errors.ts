/**
 * 钉住模型那一跳的失败文案 —— **唯一真源**。
 *
 * 服务端用这些片段拼错误消息,客户端用同一批片段做匹配。
 *
 * 为什么必须共享:两边各写一遍的话,服务端一改文案,客户端的匹配就
 * **静默失效** —— 退化成多退避重试,不报错、不报警,谁也看不出来。
 *
 * 铁律:router-core 里不许有任何 IO —— 这里只有纯字符串与纯函数。
 */

/** 模型不存在或已停用(要改配置:模型表里没有,或者被停用了)。 */
export const PINNED_ERROR_MODEL_NOT_FOUND = '钉住的模型不存在或已停用';

/** 那家没配密钥(要配密钥:这把 key 不会自己长出来)。 */
export const PINNED_ERROR_NO_KEY = '没配密钥';

/**
 * 那家在熔断冷却。
 *
 * ⚠ 按服务端的文案,它「稍后自动恢复」—— 也就是说它是**能好起来的**故障。
 *   客户端只把它当成「本轮内不会变好」(冷却窗口 30 秒,一轮的退避里不会过去),
 *   不当成「永久性失败」—— 见 packages/core/src/agent/pinned-failure.ts。
 */
export const PINNED_ERROR_COOLING = '在冷却中';

/** 钉住失败的三种。 */
export type PinnedFailureKind = 'model_not_found' | 'no_key' | 'cooling';

/**
 * 每种失败对应的状态码。
 *
 * 服务端按它回响应,客户端按它判断「这是不是钉住失败」——
 * 一份真源,两边不会对不上。
 */
export const PINNED_FAILURE_STATUS: Record<PinnedFailureKind, number> = {
  model_not_found: 400,
  no_key: 503,
  cooling: 503
};

/** 三种失败各自的那段文案(客户端按它们做匹配)。 */
export const PINNED_FAILURE_TEXTS: readonly string[] = [
  PINNED_ERROR_MODEL_NOT_FOUND,
  PINNED_ERROR_NO_KEY,
  PINNED_ERROR_COOLING
];

/** 钉住失败可能出现的状态码(去重后的清单)。 */
export const PINNED_FAILURE_STATUSES: readonly number[] = [
  ...new Set(Object.values(PINNED_FAILURE_STATUS))
];

/**
 * 拼出服务端要发的那句错误消息。
 *
 * 只有这一处拼法 —— 客户端的匹配器认的就是这几段。
 */
export function pinnedFailureMessage(
  kind: PinnedFailureKind,
  modelId: string,
  provider: string
): string {
  if (kind === 'model_not_found') {
    return PINNED_ERROR_MODEL_NOT_FOUND + ':' + modelId;
  }
  const tail = kind === 'no_key' ? PINNED_ERROR_NO_KEY : PINNED_ERROR_COOLING + ',稍后自动恢复';
  return '钉住的模型 ' + modelId + ' 所在的厂商(' + provider + ')' + tail;
}
