/**
 * 平台侧共享类型:策略行、托管密钥行与控制台要看的视图。
 *
 * 这个包是「模型集成平台」与调度服务之间的**契约层** —— 两边都要用:
 *   - apps/router 按它执行策略(上架、灰度、倍率、托管密钥)
 *   - apps/platform 按它读写策略、渲染控制台
 *
 * 铁律:字段名只有这一处。两边各写一份字段名,改一处就会有一处静默失效
 * —— 平台改了倍率不生效、控制台显示错值,都是从这种地方来的。
 *
 * 与 router-core 一样:这个包不许有任何 IO(不读文件、不发请求、不读环境变量)。
 */

/** 策略行的列名(与数据库列名一致,拼 SQL 时照抄这里)。 */
export const POLICY_COLUMNS = [
  'model_id',
  'listed',
  'sale_multiplier',
  'gray_percent',
  'note',
  'updated_at'
] as const;

/** 平台策略行:模型级策略。 */
export interface PlatformPolicyRow {
  /** 模型 id(模型表里的 id,不是上游模型名) */
  model_id: string;
  /** 上架 = 1,下架 = 0。下架的模型不进候选池。 */
  listed: number;
  /** 售价倍率:应收 = 成本 × 倍率。默认 1。 */
  sale_multiplier: number;
  /** 灰度放量比例 0~100,按账号稳定分桶。默认 100。 */
  gray_percent: number;
  /** 运营备注 */
  note: string;
  /** 更新时间(毫秒时间戳) */
  updated_at: number;
}

/** 供应商级策略行。 */
export interface ProviderPolicyRow {
  /** 供应商标识(minimax / deepseek / …) */
  provider: string;
  /** 并发上限;0 = 不限 */
  max_concurrency: number;
  updated_at: number;
}

/** 托管密钥行:落库的是密文,明文永不落库、永不回显。 */
export interface ProviderKeyRow {
  provider: string;
  /** base64(iv | tag | 密文) */
  ciphertext: string;
  /** 展示用掩码(如 sk-****abcd),不含明文 */
  masked: string;
  updated_at: number;
}

import { DEFAULT_GRAY_PERCENT, DEFAULT_SALE_MULTIPLIER } from './pricing.js';

/**
 * 默认售价倍率与默认灰度比例在 pricing.ts 里定义(那儿是它们的用武之地)。
 * 这里**不另写一份** —— 两处各写一个名字,改了一边另一边就成了谎话。
 * 需要这两个常量的地方一律从 './pricing.js' 取。
 */

/** 默认上架状态:1(上架)。 */
export const DEFAULT_LISTED = 1;

/** 默认并发上限:0 = 不限。 */
export const DEFAULT_MAX_CONCURRENCY = 0;

/** 策略表没有这一行时用它兜底。 */
export function defaultPolicy(modelId: string): PlatformPolicyRow {
  return {
    model_id: modelId,
    listed: DEFAULT_LISTED,
    sale_multiplier: DEFAULT_SALE_MULTIPLIER,
    gray_percent: DEFAULT_GRAY_PERCENT,
    note: '',
    updated_at: 0
  };
}
