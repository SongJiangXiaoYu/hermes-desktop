/**
 * 钉住那一跳的失败:这一轮里会不会变好?
 *
 * 用它决定**要不要退避重试**:
 *   本轮内不会变好 → 不重试(重试只是把同一个错误再读几遍,白等 3.5 秒),直接走兜底;
 *   会变好         → 照常退避重试。
 *
 * 判据两样都要看:
 *   ① 状态码:钉住失败只有 400(模型不存在/已停用)与 503(没密钥/在冷却);
 *      别的状态码(比如 500)不管正文写了什么,都不算钉住失败 ——
 *      一个 500 里恰好出现「没配密钥」不该被当成「不会变好」。
 *   ② 正文:必须是服务端那三段文案之一(唯一真源在 @hermes/router-core 的
 *      pinned-errors —— 服务端改文案,这里跟着改,不会静默失配)。
 *
 * ⚠「在冷却中」按服务端的文案是「稍后自动恢复」—— 它是**能好起来的**故障。
 *   这里只把它当成「本轮内不会变好」(冷却窗口 30 秒,一轮的退避里不会过去),
 *   不当成「永远好不了」。宁可漏判(多退避重试几次)也不要把一个能好起来的
 *   故障当成永远好不了的。
 */
import {
  PINNED_FAILURE_STATUSES,
  PINNED_FAILURE_TEXTS
} from '@hermes/router-core';

/**
 * 把适配器给的那句错误还原成**服务端真正说的那句话**。
 *
 * 适配器给的是「HTTP 503: {"ok":false,"error":"钉住的模型 …没配密钥"}」——
 * 用户要看的不是那串 JSON,匹配也不该在整段 JSON 上做。
 *
 * 解析不出来就**原样返回**:宁可漏判(多退避重试几次),
 * 也不能把一句无关的话当成钉住失败。
 *
 * 铁律:解析与匹配**只有这一个入口** —— 判据(是不是钉住失败)与
 * 告知用户(为什么换路)必须看同一句话。两处各写一遍、一处改了另一处没改,
 * 症状是**静默失配**:多退避重试几次、永远不退回,不报错、不报警。
 */
export function pinnedFailureText(message: string): string {
  const at = message.indexOf('{');
  if (at >= 0) {
    try {
      const j = JSON.parse(message.slice(at)) as { error?: unknown };
      if (typeof j.error === 'string' && j.error) return j.error;
    } catch { /* 不是 JSON 就用原文 */ }
  }
  return message;
}

/**
 * 这个失败在**这一轮里**不会变好吗?
 *
 * @param status 这一跳的 HTTP 状态码(拿不到就是 undefined)
 * @param message 错误正文(适配器给的是「HTTP 503: {…}」这种)
 */
export function isPinnedFailureStuckThisRound(
  status: number | undefined,
  message: string
): boolean {
  if (status === undefined) return false;
  if (!PINNED_FAILURE_STATUSES.includes(status)) return false;
  // 只在**服务端真正说的那句**上匹配(见 pinnedFailureText):
  // 在整段 JSON 上做子串匹配,别的字段里恰好出现「没配密钥」也会被当成钉住失败。
  const text = pinnedFailureText(message);
  return PINNED_FAILURE_TEXTS.some((t) => text.includes(t));
}
