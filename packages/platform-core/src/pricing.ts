/**
 * 平台的定价与灰度口径(纯函数,零 IO)。
 *
 * 这一层是「成本」与「应收」之间唯一的换算点:
 *   成本 = 上游实收(官网价 × token) —— 事实,任何时候都不改
 *   应收 = 成本 × 售价倍率 —— 平台定的价
 *   毛利 = 应收 − 成本
 *
 * 为什么两套口径要分开而不是合成一个:合成之后就看不出平台赚了多少,
 * 也无法解释「为什么这一笔收得比上游贵」。
 *
 * 倍率默认 1 时应收 ≡ 成本 —— 与平台上线前的行为完全一致。
 */

/** 默认售价倍率:1。 */
export const DEFAULT_SALE_MULTIPLIER = 1;

/** 默认灰度比例:100(全量)。 */
export const DEFAULT_GRAY_PERCENT = 100;

/** 金额保留 10 位小数 —— 一次决策才 $0.0000033,6 位会差 9%。 */
export function roundUsd(v: number): number {
  return Math.round(v * 1e10) / 1e10;
}

/**
 * 应收金额 = 成本 × 售价倍率。
 *
 * 倍率小于 0 没有意义(会变成倒贴),按 0 处理并由调用方拒绝负倍率。
 * 未定价的模型成本是 0,应收同样是 0 —— 「未定价」由 priced 标志表达,
 * 不是靠金额区分。
 */
export function saleAmountOf(costUsd: number, multiplier: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  const m = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 0;
  return roundUsd(costUsd * m);
}

/** 毛利 = 应收 − 成本。负数就是亏的,不要夹成 0 —— 亏了就是亏了。 */
export function marginOf(billedUsd: number, costUsd: number): number {
  return roundUsd(billedUsd - costUsd);
}

/**
 * 毛利率 = 毛利 / 应收。应收为 0 时是 0(没有收入就没有毛利率),
 * 不是 NaN,也不是 100%。
 */
export function marginRateOf(billedUsd: number, costUsd: number): number {
  if (!Number.isFinite(billedUsd) || billedUsd <= 0) return 0;
  return Math.round((marginOf(billedUsd, costUsd) / billedUsd) * 1e4) / 1e4;
}

/**
 * 账号的稳定分桶(0~99)。
 *
 * 用账号 id 哈希,不用随机数:同一个账号每一次都落在同一个桶里,
 * 灰度才可对照 —— 今天命中新模型的账号,明天也命中,不然效果没法比。
 *
 * 不同模型共用同一套账号分桶(不按模型再哈希):这样「灰度的那批用户」
 * 在所有新模型上是一致的,便于整体放量或整体回退。
 */
export function accountBucket(accountId: string): number {
  const s = String(accountId ?? '');
  if (!s) return 0;
  // FNV-1a 32 位:纯 JS、无依赖、跨平台稳定。
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100;
}

/**
 * 这个账号是否落在模型的灰度范围内。
 *
 * grayPercent = 100 → 全量命中;0 → 谁都不命中。
 * 账号 id 为空(读不到账号)时按不命中处理:宁可少放,不可乱放。
 */
export function grayAllows(grayPercent: number, accountId: string): boolean {
  const p = Number.isFinite(grayPercent) ? Math.floor(grayPercent) : DEFAULT_GRAY_PERCENT;
  if (p >= 100) return true;
  if (p <= 0) return false;
  if (!accountId) return false;
  return accountBucket(accountId) < p;
}

/**
 * 把售价倍率折算成该模型的应收单价(输入 / 输出各一档)。
 *
 * 成本价折美元后再乘倍率 —— 币种不同也比得对。
 */
export function salePriceOf(
  costIn: number,
  costOut: number,
  multiplier: number,
  cnyPerUsd: number
): { costIn: number; costOut: number } {
  const usdIn = costIn / cnyPerUsd;
  const usdOut = costOut / cnyPerUsd;
  return {
    costIn: roundUsd(usdIn * (Number.isFinite(multiplier) ? multiplier : DEFAULT_SALE_MULTIPLIER)),
    costOut: roundUsd(usdOut * (Number.isFinite(multiplier) ? multiplier : DEFAULT_SALE_MULTIPLIER))
  };
}
