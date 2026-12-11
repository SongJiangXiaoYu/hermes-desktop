/**
 * 支付渠道与回调验签 —— **真源只有这一处**。
 *
 * 验签口径(契约文档、Mock、平台实现、契约测试四处必须一致):
 *   1. 取回调请求体(JSON 对象),**去掉 signature 字段**,其余字段原样保留;
 *   2. 把剩下的字段做**规范化 JSON 序列化**:
 *      · 对象键按字典序(ASCII 升序)递归排序;
 *      · 数组保持原顺序;
 *      · 不输出任何空白字符(转义规则同 JSON.stringify);
 *   3. 对这个字符串做 **HMAC-SHA256**(密钥 = 该渠道的验签密钥),取**小写 hex**;
 *   4. 与请求体里的 signature 做**定长比较**(不区分大小写)。
 *
 * 为什么第 2 步要「排序」而不是照抄请求原文:
 *   照抄原文的话,同一个业务回调只要 JSON 字段顺序不同(网关重排、
 *   渠道换 SDK 版本),签名就变了 —— 表现为「明明付了钱却没到账」。
 *   规范化之后,验签只认**内容**,不认字节顺序。
 *
 * 为什么第 1 步要去掉 signature:
 *   签名要覆盖自己就会变成自指(签名参与签名),没有稳定解。
 *   所以签名只覆盖「除自己以外的全部内容」。
 *
 * 铁律:本文件不许有任何 IO —— 只有纯函数与常量。
 * 密钥**不许**出现在这里、也不许出现在日志里:密钥由环境变量注入,
 * 见 apps/platform/src/api/payments.ts 的 paySecretFor()。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** 支付回调路径(平台用户接口族下的一个)。 */
export const PAYMENT_CALLBACK_PATH = '/platform/v1/pay/callback';

/** 验签算法名(写进文档与对账报表,免得以后有人改口径没人知道)。 */
export const PAYMENT_SIGNATURE_ALGORITHM = 'HMAC-SHA256';

/** 支持的支付渠道。 */
const PAYMENT_CHANNELS = ['wechat', 'alipay', 'card'] as const;

/** 支付渠道(类型与取值)。 */
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

/** 回调路径。 */
export function payCallbackPath(): string {
  return PAYMENT_CALLBACK_PATH;
}

/** 渠道清单。 */
export function paymentChannels(): readonly PaymentChannel[] {
  return PAYMENT_CHANNELS;
}

/** 这个渠道名认不认。 */
export function isPaymentChannel(value: unknown): value is PaymentChannel {
  return typeof value === 'string' && (PAYMENT_CHANNELS as readonly string[]).includes(value);
}

/**
 * 规范化 JSON:对象键按字典序递归排序、数组保序、无空白。
 *
 * undefined 的字段直接丢掉 —— 与 JSON.stringify 的行为一致
 * (JSON 里本来就没有 undefined)。
 */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalize(item)).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      parts.push(JSON.stringify(key) + ':' + canonicalize(item));
    }
    return '{' + parts.join(',') + '}';
  }
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : text;
}

/**
 * 回调请求体的**验签原文**:去掉 signature 之后的规范化 JSON。
 *
 * 请求体不是对象(不是 JSON 对象)就抛错 —— 这种东西根本不是回调,
 * 让它在验签这层炸掉,比让它悄悄算出一个签名强。
 */
export function canonicalPaymentPayload(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('支付回调请求体必须是一个 JSON 对象');
  }
  // signature 自己不参与签名(自指没有稳定解),别的字段一个不动。
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === 'signature') continue;
    if (value === undefined) continue;
    rest[key] = value;
  }
  return canonicalize(rest);
}

/**
 * 给回调请求体签名(小写 hex)。
 *
 * secret 为空就抛错:**没有密钥就不许签**。
 * 用空密钥签名等于给所有回调开门,那是漏钱口子。
 */
export function signPaymentPayload(body: unknown, secret: string): string {
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('渠道验签密钥没有配置');
  }
  return createHmac('sha256', secret)
    .update(canonicalPaymentPayload(body), 'utf8')
    .digest('hex');
}

/**
 * 验签:定长比较,不一致就是 false。
 *
 * 任何异常(请求体不是对象、密钥没配、签名不是字符串)都算**不通过** ——
 * 验签这一层只有「通过」和「不通过」两种结果,没有第三种。
 */
export function verifyPaymentSignature(
  body: unknown,
  secret: string,
  signature: string
): boolean {
  if (typeof signature !== 'string' || signature.trim() === '') return false;
  let expected: string;
  try {
    expected = signPaymentPayload(body, secret);
  } catch {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/* ── 订单状态 ───────────────────────────────────────────────────────── */

/** 订单:等支付。 */
export const ORDER_STATUS_PENDING = 'pending';
/** 订单:已支付(积分已入账)。 */
export const ORDER_STATUS_PAID = 'paid';
/** 订单:支付失败。 */
export const ORDER_STATUS_FAILED = 'failed';
/** 订单:已退款。 */
export const ORDER_STATUS_REFUNDED = 'refunded';

/** 订单状态清单。 */
export const ORDER_STATUSES = [
  ORDER_STATUS_PENDING,
  ORDER_STATUS_PAID,
  ORDER_STATUS_FAILED,
  ORDER_STATUS_REFUNDED
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/* ── 套餐表 ─────────────────────────────────────────────────────────── */

/**
 * 充值套餐(**暂定默认值**)。
 *
 * 价格单位是**分**(CNY),积分是账本口径(1 积分 = 1 USD,见 PLATFORM_CREDIT_USD)。
 *
 * ⚠ 这张表目前是**暂定值**:定价灰度还没交付最终的「人民币→积分」兑换率,
 * 这里先沿用本地 Mock 那一套(1 元 ≈ 1 积分 + 赠送),保证整条链路能跑出
 * 真实数值。正式定价以定价灰度交付为准 —— 改这张表时必须同步改
 * 桌面端契约与 Mock,三处口径要一致。
 */
export interface PaymentPlan {
  id: string;
  name: string;
  /** 支付金额(分) */
  priceCents: number;
  /** 买到的积分(不含赠送) */
  credits: number;
  /** 赠送积分 */
  bonusCredits: number;
  currency: 'CNY';
  /** 有效期(天) */
  validDays: number;
}

const PAYMENT_PLANS: PaymentPlan[] = [
  { id: 'plan-100', name: '入门包', priceCents: 990, credits: 100, bonusCredits: 0, currency: 'CNY', validDays: 30 },
  { id: 'plan-500', name: '标准包', priceCents: 4900, credits: 500, bonusCredits: 50, currency: 'CNY', validDays: 90 },
  { id: 'plan-2000', name: '团队包', priceCents: 19900, credits: 2000, bonusCredits: 300, currency: 'CNY', validDays: 365 }
];

/** 套餐表(只读副本)。 */
export function paymentPlans(): PaymentPlan[] {
  return PAYMENT_PLANS.map((p) => ({ ...p }));
}

/** 按 id 找套餐;找不到就是 null(**不猜、不用相近的那个顶替**)。 */
export function findPaymentPlan(planId: string): PaymentPlan | null {
  const hit = PAYMENT_PLANS.find((p) => p.id === planId);
  return hit ? { ...hit } : null;
}

/**
 * 一个套餐实际给用户多少积分(含赠送)。
 *
 * 赠送也算钱:到账积分 = 基础 + 赠送,少给就是少给。
 */
export function planCreditsOf(plan: PaymentPlan): number {
  return plan.credits + plan.bonusCredits;
}

/* ── 固定测试向量 ───────────────────────────────────────────────────── */

/**
 * 验签固定测试向量 —— **跨仓库共用的规格**。
 *
 * 桌面端(Mock + 契约测试)与平台端(平台实现 + 契约测试)共用同一组
 * 字面量。任何一处改了口径而另一处没改,两边都会有用例变红。
 */
export interface PaymentSignatureVector {
  name: string;
  body: Record<string, unknown>;
  secret: string;
  /** 验签原文(规范化后的 JSON) */
  payload: string;
  /** 期望的签名(小写 hex) */
  signature: string;
}

const VECTORS: PaymentSignatureVector[] = [
  {
    name: 'base',
    body: {
      orderId: 'ord-20261125-001',
      amount: 990,
      channel: 'wechat',
      channelTradeNo: 'wx-20261125-0001',
      paidAt: 1764000000000
    },
    secret: 'demo-pay-secret',
    payload:
      '{"amount":990,"channel":"wechat","channelTradeNo":"wx-20261125-0001","orderId":"ord-20261125-001","paidAt":1764000000000}',
    signature: '0c6341dcf4a184ab53d5140ec75c3e49b5ffe87e72d73ab3a6c388c7f60e5e52'
  },
  {
    name: 'reordered',
    body: {
      paidAt: 1764000000000,
      channelTradeNo: 'wx-20261125-0001',
      channel: 'wechat',
      amount: 990,
      orderId: 'ord-20261125-001'
    },
    secret: 'demo-pay-secret',
    payload:
      '{"amount":990,"channel":"wechat","channelTradeNo":"wx-20261125-0001","orderId":"ord-20261125-001","paidAt":1764000000000}',
    signature: '0c6341dcf4a184ab53d5140ec75c3e49b5ffe87e72d73ab3a6c388c7f60e5e52'
  },
  {
    name: 'nested',
    body: {
      orderId: 'ord-2',
      amount: 4900,
      channel: 'alipay',
      channelTradeNo: 'ali-2',
      paidAt: 1764000000000,
      extra: { b: 2, a: [3, 1], s: 'x' }
    },
    secret: 'demo-pay-secret',
    payload:
      '{"amount":4900,"channel":"alipay","channelTradeNo":"ali-2","extra":{"a":[3,1],"b":2,"s":"x"},"orderId":"ord-2","paidAt":1764000000000}',
    signature: 'fe2c75eb33cb52b8f134c2ee7107393f9c65845d83a98d27aea0aa8e27293f7f'
  }
];

/** 固定测试向量。 */
export function paymentSignatureVectors(): PaymentSignatureVector[] {
  return VECTORS.map((v) => ({ ...v, body: { ...v.body } }));
}
