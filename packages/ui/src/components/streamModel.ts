/**
 * 流式气泡的状态与纯逻辑。
 *
 * 为什么单独放一处:组件模块不该当纯逻辑的落脚点
 * (同 settingsModel / verificationModel / orchestrationModel 的做法)——
 * 纯函数在这里,界面那边只负责显示。
 */
import {
  RECHARGE_LINK_LABEL,
  RECHARGE_NO_URL_TEXT,
  errorText,
  isErrorCode
} from '@hermes/router-core/error-codes';
import type { ToolActivity } from './Inspector.js';

export interface StreamState {
  text: string;
  reasoning: string;
  tools: ToolActivity[];
  error: string;
  /**
   * 这一轮错误的**稳定错误码**(服务端给的;唯一真源在 @hermes/router-core)。
   *
   * 空串 = 服务端没给(老版本的服务端):界面退回通用文案,
   * **不猜**是哪一类错。
   */
  errorCode: string;
  /**
   * 非终止性提示(主 provider 失败但备用已顶上)。
   *
   * **是列表,不是单个字符串**:一轮里可能连着降级好几次
   * (钉住失败 → 换备用 → 备用也失败 → 换自动选型),
   * 单个字符串会让后一条把前一条盖掉 —— 用户只看到最后那句,
   * 前面换过几次模型一个都不知道。
   */
  warns: string[];
  done: boolean;
}

export const EMPTY_STREAM: StreamState = {
  text: '',
  reasoning: '',
  tools: [],
  error: '',
  errorCode: '',
  warns: [],
  done: false
};

/**
 * 错误框要显示的三样东西。
 *
 * headline 是**按错误码说的那句话**(唯一真源:@hermes/router-core 的 errorText)——
 * 界面不许自己另抄一份码表:服务端改了说法,界面那份没跟着改,
 * 用户就会看到「服务端说额度用完了,界面说请求失败」。
 */
export interface StreamErrorView {
  /** 标题 */
  headline: string;
  /** 细节:服务端返回的原文(标题已经说过的话不重复) */
  detail: string;
  /** 充值引导的前缀(不是额度用完就是空串) */
  rechargeLabel: string;
  /** 充值链接(可点的);没设就是空串 */
  rechargeUrl: string;
}

/**
 * 把「错误码 + 原文 + 充值入口」整成错误框要显示的东西。
 *
 * 三个口径:
 *   · 有错误码 → 标题按码说,原文当细节;
 *   · 没有错误码 → **不猜**:标题就是服务端那句原文(服务端说「没给错误码」就照实显示);
 *   · 额度用完(quota_exceeded)→ 必须给得出下一步:有链接给链接,没链接就让人回客户端充值。
 */
export function streamErrorView(
  code: string,
  message: string,
  rechargeUrl: string
): StreamErrorView {
  const known = isErrorCode(code);
  const headline = known ? errorText(code) : message;
  const detail = known && message && message !== headline ? message : '';
  const url = (rechargeUrl ?? '').trim();
  const isQuota = code === 'quota_exceeded';
  return {
    headline,
    detail,
    rechargeLabel: isQuota ? (url ? RECHARGE_LINK_LABEL : RECHARGE_NO_URL_TEXT) : '',
    rechargeUrl: isQuota ? url : ''
  };
}

/**
 * 追加一条非终止性提示。
 *
 * **返回新数组**(不往旧数组里 push):旧数组可能还挂在别处的状态上,
 * 往里 push 会把上一轮的内容一起改掉。
 */
export function appendWarning(warns: string[], message: string): string[] {
  return [...warns, message];
}
