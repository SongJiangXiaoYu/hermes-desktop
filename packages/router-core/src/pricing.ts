import type { ModelSpec, PriceTier } from './types.js';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * 命中缓存的输入 token 数。
   *
   * 上游报了就用,没报就是 0 —— 不猜。
   * 这一项直接决定用户被多收还是少收:命中缓存的输入按标准输入价记就是多收。
   */
  cacheReadTokens?: number;
  /**
   * 这次用的是不是优先服务。
   *
   * 只表达「用没用」,**不带倍率** —— 倍率由模型表定(见 ModelSpec.priorityMultiplier),
   * 客户端能自报倍率就等于能自报少付钱。
   */
  priority?: boolean;
}

/**
 * 人民币兑美元:1 美元 = 多少人民币。
 *
 * 国内厂商(通义/智谱)官网价目用元,国际厂商用美元 —— 账本统一记美元,
 * 换算只在这里做,免得两处口径打架。
 *
 * 这个汇率会变。改了要同时更新上面的出处注释。
 * 换算只影响**显示的金额**与**跨币种比价**(决策模型挑便宜的那一档时,
 * 会先把各家单价折成美元再比 —— 见 apps/router 的 priceRank);
 * 同一家厂商内部的相对价差不受汇率影响。
 *
 * 出处:2026-11-23 查得的中间价,非任何一家的挂牌价。
 */
export const CNY_PER_USD = 7.2;

/**
 * 这个模型的单价核对过没有。
 *
 * source 为空就是没核对过 —— 界面要显示「未定价」,不能显示 0 元。
 * 把没核过的价当 0 卖,等于默默亏钱。
 */
export function isPriced(spec: ModelSpec): boolean {
  return spec.source.trim() !== '';
}

/**
 * 这次调用按哪一档价记(长上下文分档)。
 *
 * 规则:取门槛不超过本次输入 token 的**最后一档**(门槛最大那一档);
 * 一个档都没够上就用基础价(costIn/costOut)。
 *
 * 与 tiers 数组的顺序无关 —— 只看门槛大小。
 */
export function tierFor(
  spec: ModelSpec,
  inputTokens: number
): { costIn: number; costOut: number; cacheReadIn?: number } {
  const tiers = spec.priceTiers;
  if (!tiers || tiers.length === 0) {
    return { costIn: spec.costIn, costOut: spec.costOut };
  }
  let hit: PriceTier | null = null;
  for (const t of tiers) {
    if (inputTokens < t.minInputTokens) continue;
    if (!hit || t.minInputTokens >= hit.minInputTokens) hit = t;
  }
  if (!hit) return { costIn: spec.costIn, costOut: spec.costOut };
  return { costIn: hit.costIn, costOut: hit.costOut, cacheReadIn: hit.cacheReadIn };
}

/**
 * 成本保留 10 位小数(美元)。
 *
 * 为什么不是 6 位:一次决策调用才 $0.0000033,6 位小数会把它记成 $0.000003 ——
 * 差 9%,而这一行正是「决策费优化」要拿来对比的数,记不准就没法比较。
 * 10 位是 1e-10 美元,比任何现实中的计费粒度都细,账上不会失真;
 * 界面要显示几位是界面自己的事(见 routerCostLabel)。
 *
 * 没核对过官网价目的模型**不产出金额**,直接返回 0:
 * 那 0 的意思是「这次不按价算」,不是「这次免费」——
 * 消费方靠 isPriced 那个标志显示「未定价」,不能把它渲染成 0 元。
 * 判据只用 isPriced,这里不再自己看 source —— 免得出现第二份判定口径。
 *
 * 三处口径(2026-11-23 起,规格 §14.2):
 * 1. **长上下文分档**:按本次输入 token 数选档(见 tierFor);
 * 2. **缓存读价**:命中缓存的输入按 cacheReadIn 记;没核对过缓存价就按该档输入价
 *    (会多收用户的钱,所以 token 数要落进账本,将来能重算);
 * 3. **优先服务**:按模型表声明的倍率(客户端不能自报倍率)。
 *
 * 计费公式与厂商一致(智谱官网原文):
 * 调用费用 = 未命中缓存的输入费用 + 缓存命中费用 + 输出费用。
 */
export function costOf(spec: ModelSpec, usage: TokenUsage): number {
  if (!isPriced(spec)) return 0;
  const tier = tierFor(spec, usage.inputTokens);
  // 命中缓存的那部分输入:上游报的数不能超过总输入(报错了就夹住)。
  const cacheRead = Math.min(Math.max(usage.cacheReadTokens ?? 0, 0), usage.inputTokens);
  const freshIn = Math.max(usage.inputTokens - cacheRead, 0);
  // 没核对过官网缓存价就退回该档的输入价 —— 这会**多收用户的钱**
  // (官网是有缓存价的,只是我们没查到)。缓解办法:命中 token 数照样落进
  // 账本(cache_read_tokens),将来补上价格能重算,不用把历史账作废。
  const cacheCostIn = tier.cacheReadIn ?? spec.cacheReadIn ?? tier.costIn;
  const raw =
    (freshIn / 1000000) * tier.costIn +
    (cacheRead / 1000000) * cacheCostIn +
    (usage.outputTokens / 1000000) * tier.costOut;
  // 价目用元的先折成美元,账本只有一个币种。
  const usd = spec.currency === 'CNY' ? raw / CNY_PER_USD : raw;
  // 优先服务的倍率来自模型表 —— 客户端只能选「要不要」,不能自报「几倍」。
  const mult = usage.priority ? (spec.priorityMultiplier ?? 1) : 1;
  return Math.round(usd * mult * 10000000000) / 10000000000;
}
