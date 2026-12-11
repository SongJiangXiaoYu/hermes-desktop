import { AnthropicAdapter } from './anthropic.js';
import type { ProviderConfig } from './registry.js';

/**
 * MiniMax 的 Anthropic 兼容端点。
 *
 * 用国内站(api.minimax.cn):产品的设置页让用户去 platform.minimaxi.com 拿 Key,
 * 默认端点就该跟它同一个区 —— 早先写的是国际站 api.minimax.io,
 * 国内用户不换端点就是跨国绕一圈,延迟差一大截。
 * 国际站用户把端点改成 https://api.minimax.io/anthropic 即可。
 */
export const MINIMAX_BASE_URL = 'https://api.minimax.cn/anthropic';

/** MiniMax 走 Anthropic 兼容端点,但模型名与思考参数规则不同 */
export function createMiniMaxAdapter(cfg: ProviderConfig): AnthropicAdapter {
  return new AnthropicAdapter('minimax', 'MiniMax', {
    // 开发/自动化测试可用环境变量把上游指向本地假服务器
    baseUrl: cfg.baseUrl ?? process.env.HERMES_FAKE_PROVIDER_URL ?? MINIMAX_BASE_URL,
    apiKey: cfg.apiKey,
    // M3.1-Flash 始终思考,发 thinking:{type:'disabled'} 会 400
    alwaysThinking: true
  });
}

/**
 * 直连 MiniMax(自带 Key)路径的模型清单。
 *
 * 清单里的每个名字都是用户在设置页点一下就会直接发出去的请求 —— 列一个
 * 官方确认不存在的模型,用户选中即 404。
 *
 * 移掉的只有这两个(官方确认不存在,列出来用户点了必然 404):
 * - 'MiniMax-M3.1-Pro' —— 官方宣布过,但从未发布(无日期、无规格、无价格);
 * - 'MiniMax-M3.1' —— 官网上的名字是 MiniMax-M3.1-Flash,没有裸的 M3.1 这个模型。
 *
 * 发布过的旧型号保留着:'MiniMax-M2.5' / 'MiniMax-M2.1' / 'MiniMax-M1' /
 * 'MiniMax-Text-01' / 'abab6.5s-chat' / 'abab6.5-chat' / 'abab5.5-chat'
 * 都是 MiniMax 真实发布过的型号。当前价目页不再列出,不代表就不能调用 ——
 * 什么时候下架是上游的事,我们不替用户砍产品目录。
 *
 * 判据:「不在当前价目页上」不等于「不存在」。价目页只列当前在售的型号。
 *
 * 核对日期:2026-11-23。依据页面:
 * - https://platform.minimax.io/docs/pricing/overview
 * - https://platform.minimax.cn/docs/pricing/overview
 * - https://platform.minimax.io/docs/guides/models-intro
 * - https://platform.minimax.cn/docs/guides/models-intro
 *   (这四页的原始 HTML 逐个数过出现次数;M3.1-Pro 与裸 M3.1 都是 0 次)
 *
 * 定价证据见 docs/router/pricing/minimax-2026-11-23.md。
 *
 * 要用清单以外的型号,用户可以在模型选择器里走「自定义模型…」手填 ——
 * 清单只是点选,不是白名单。
 */
export const MINIMAX_MODELS = [
  'MiniMax-M3.1-Flash',
  'MiniMax-M3',
  'MiniMax-M2.5',
  'MiniMax-M2.1',
  'MiniMax-M1',
  'MiniMax-Text-01',
  'abab6.5s-chat',
  'abab6.5-chat',
  'abab5.5-chat'
];
