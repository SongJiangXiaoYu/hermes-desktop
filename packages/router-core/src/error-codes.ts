/**
 * 稳定的错误码 —— **唯一真源**。
 *
 * 路由器按它返、客户端按它读、界面按它显示:**三处都 import 这一份**。
 * 任何一处另抄一份码表,就会出现「服务端改了码、界面还按老码显示」——
 * 那不是显示难看,是**用户看到的是另一类错**(拿猜的数据冒充结论)。
 *
 * 铁律:router-core 里不许有任何 IO —— 这里只有纯字符串与纯函数。
 *
 * ── 两个命名空间,别混 ────────────────────────────────────────────────
 *   · **响应级错误码**(本文件):整个响应属于哪一类错。
 *   · **字段级校验码**(request-validation.ts 的 VALIDATION_CODES):
 *     一次请求里「哪几个字段不对」。
 *   两者是两回事:响应的 code 恒为 `bad_request`,字段的 code 才细分
 *   model_invalid / messages_invalid ……**不许互相重声明**。
 */

/**
 * 错误码清单 —— **这一份是真源**,同时是类型的真源。
 *
 * ErrorCode 由它推导:写一个清单上没有的 code 就是**编译错误**。
 * 少写一个 code,那一类错在用户眼前就显示成「未知错误」——
 * 那是真实的用户可见缺陷,所以「忘了登记」必须在编译期就红。
 */
export const ERROR_CODES = [
  'unauthorized',
  'bad_request',
  'quota_exceeded',
  'rate_limited',
  'model_not_found',
  'model_not_ready',
  'provider_cooling',
  'upstream_error',
  'internal_error'
] as const;

/** 错误码 —— 从清单推导,不是手写一遍。 */
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * 每一类错的**典型 HTTP 状态码**。
 *
 * ⚠ 这是这一类错的**标准状态码**,不是说每个响应都只能是它:
 *   · `unauthorized` 覆盖 401(令牌不对)与 403(账号已停用)—— 同一类错,两个码;
 *   · 路径不存在返 404,但错误码仍是 `bad_request`(语义是「这个请求不对」)。
 * 客户端**按 code 分辨哪一类错**,按状态码决定要不要重试 —— 两个口径各管各的。
 */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  bad_request: 400,
  quota_exceeded: 402,
  rate_limited: 429,
  model_not_found: 400,
  model_not_ready: 503,
  provider_cooling: 503,
  upstream_error: 502,
  internal_error: 500
};

/**
 * 每一类错的中文说法 —— **界面上显示的那句话只有这一份**。
 *
 * 界面不许自己另写一份映射:服务端改了说法,界面那份没跟着改,
 * 用户就会看到「服务端说额度用完了,界面说请求失败」——
 * 两句话对不上,用户不知道到底该干嘛。
 */
export const ERROR_TEXTS: Record<ErrorCode, string> = {
  unauthorized: '身份验证没通过:令牌无效,或者账号已停用',
  bad_request: '请求参数有问题',
  quota_exceeded: '额度用完了',
  rate_limited: '超过这家供应商的并发上限了,稍后重试',
  model_not_found: '这个模型不存在或已停用',
  model_not_ready: '这个模型现在用不了(那家没配密钥,或者这个档位没有可用模型)',
  provider_cooling: '那家上游正在熔断冷却,稍后会自动恢复',
  upstream_error: '上游出错了',
  internal_error: '服务端内部出错了'
};

/**
 * 拿不到错误码时的话 —— **如实说「服务端没有给错误码」**。
 *
 * 老版本的调度服务还不带 code:那时候**不许瞎猜**(按状态码猜哪一类错,
 * 猜错了用户就会去改一个根本没坏的设置)。退回通用文案 + 如实说明。
 */
export const NO_ERROR_CODE_TEXT = '服务端没有给错误码,以下是服务端返回的原文';

/** 充值入口那一行的前缀(设了入口时用);带冒号,界面照着拼链接。 */
export const RECHARGE_LINK_LABEL = '充值入口:';

/** 没设充值入口时的那句话。 */
export const RECHARGE_NO_URL_TEXT = '请在客户端充值后重试';

/**
 * 充值引导 —— 额度用完时**必须给得出下一步**。
 *
 * 设了入口就给入口(界面做成可点的),没设就让人回客户端充值。
 * 绝不把 402 当普通错误弹一句「请求失败」:那等于把「现在该干什么」藏起来。
 */
export function rechargeHint(url: string): string {
  const u = (url ?? '').trim();
  return u ? RECHARGE_LINK_LABEL + ':' + u : RECHARGE_NO_URL_TEXT;
}

/** 这个值是不是清单上的错误码。 */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/**
 * 错误码的中文说法。
 *
 * 不认识的值(老服务端发来一个清单上没有的码)→ 退回通用文案,
 * **不猜**它属于哪一类错。
 */
export function errorText(code: unknown): string {
  if (isErrorCode(code)) return ERROR_TEXTS[code];
  return NO_ERROR_CODE_TEXT;
}

/** 错误码的典型状态码;不认识的值当 500(内部错误)。 */
export function errorStatus(code: unknown): number {
  if (isErrorCode(code)) return ERROR_STATUS[code];
  return ERROR_STATUS.internal_error;
}
