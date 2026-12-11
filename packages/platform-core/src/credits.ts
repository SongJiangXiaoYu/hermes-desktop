/**
 * 积分口径与用户侧错误码 —— **真源只有这一处**。
 *
 * 这一层是三件事的唯一定义点:
 *   1. **售价倍率的合法范围**(0.01~100)与**灰度比例的合法范围**(0~100);
 *      越界的值一律拒绝并说清原因 —— 写进去就是漏钱口子。
 *   2. **余额口径**:可用 = 总额 − 已用 − 冻结。冻结的那部分还在用户名下,
 *      只是暂时不能花;把它算成「没了」是错的,把它算成「可用」也是错的。
 *   3. **用户侧错误码**(平台用户接口那一族):状态码、可重试标记、中文说法。
 *
 * 为什么倍率下限是 0.01 而不是 0:
 *   倍率 0 = 白送(应收恒为 0,平台倒贴上游成本);倍率负数 = 倒贴得更狠。
 *   下限取 0.01 = 应收至少是成本的 1%,平台不会亏到负毛利。
 *   上限 100 = 「手滑」的保护栏:999 倍不像是定价,像是多按了一次 9。
 *
 * 与 router-core 的错误码是**两个命名空间**,别混:
 *   · router-core 那份是**调度服务**的响应级错误码(路由器/客户端/界面三处取它);
 *   · 本文件这份是**平台用户接口**的码(用户端按 code 分辨哪一类错)。
 *   两族各有单一真源,都不许在别处再抄一份。
 *
 * 铁律:本文件不许有任何 IO —— 只有纯字符串与纯函数。
 */

/** 售价倍率的下限:应收至少是成本的 1%(再低就是白送/倒贴)。 */
export const MIN_SALE_MULTIPLIER = 0.01;

/** 售价倍率的上限:再高就不是定价,像是手滑。 */
export const MAX_SALE_MULTIPLIER = 100;

/** 灰度比例的下限。 */
export const MIN_GRAY_PERCENT = 0;

/** 灰度比例的上限。 */
export const MAX_GRAY_PERCENT = 100;

/**
 * 1 积分 = 多少美元。
 *
 * 现在是 1:1 —— 用户侧看到的「积分」就是账本里的美元数,中间不换算,
 * 也就不会因为换算口径漂移而多收或少收。
 *
 * 人民币 → 积分的兑换率(充多少钱给多少积分)由**套餐表**定义,
 * 那是支付对账与定价灰度的事;这里只管「积分与美元」这一层,不许两处各写一份。
 */
export const PLATFORM_CREDIT_USD = 1;

/* ── 积分流水类型(用户侧账本) ─────────────────────────────────────────── */

/** 充值入账。 */
export const CREDIT_KIND_RECHARGE = 'recharge';
/** 预扣(冻结):钱还在用户名下,但被占住了,不能花。 */
export const CREDIT_KIND_HOLD = 'hold';
/** 结算:预扣转实扣,多占的部分退回(退差)。 */
export const CREDIT_KIND_SETTLE = 'settle';
/** 解冻:预扣的全部退回(失败兜底走这里)。 */
export const CREDIT_KIND_RELEASE = 'release';
/** 退款:把已经收走的钱退回去(客服风控那族走这个)。 */
export const CREDIT_KIND_REFUND = 'refund';

export type CreditKind =
  | typeof CREDIT_KIND_RECHARGE
  | typeof CREDIT_KIND_HOLD
  | typeof CREDIT_KIND_SETTLE
  | typeof CREDIT_KIND_RELEASE
  | typeof CREDIT_KIND_REFUND;

/** 积分流水类型的取值集合 —— 账本与界面对齐用这一份。 */
export const CREDIT_KINDS: readonly CreditKind[] = [
  CREDIT_KIND_RECHARGE,
  CREDIT_KIND_HOLD,
  CREDIT_KIND_SETTLE,
  CREDIT_KIND_RELEASE,
  CREDIT_KIND_REFUND
];

/* ── 数值校验 ─────────────────────────────────────────────────────────── */

export interface NumberValidationOk {
  ok: true;
  value: number;
}

export interface NumberValidationErr {
  ok: false;
  /** 为什么不行 —— 400 的正文里带这句,操作的人不用猜。 */
  error: string;
}

export type NumberValidation = NumberValidationOk | NumberValidationErr;

/**
 * 校验售价倍率。
 *
 * 只接受**有限数字**且落在 0.01~100 之间。字符串、null、NaN、Infinity 一律拒。
 * 拒的时候说清范围与后果 —— 「写错了」和「写对了」要让人分得出来。
 */
export function validateSaleMultiplier(raw: unknown): NumberValidation {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return {
      ok: false,
      error:
        '售价倍率必须是一个数字(范围 ' +
        MIN_SALE_MULTIPLIER +
        '~' +
        MAX_SALE_MULTIPLIER +
        '),收到的是:' +
        JSON.stringify(raw)
    };
  }
  if (raw < MIN_SALE_MULTIPLIER || raw > MAX_SALE_MULTIPLIER) {
    return {
      ok: false,
      error:
        '售价倍率必须在 ' +
        MIN_SALE_MULTIPLIER +
        '~' +
        MAX_SALE_MULTIPLIER +
        ' 之间(低于下限就是白送或倒贴,高于上限不是定价像是手滑),收到的是:' +
        raw
    };
  }
  return { ok: true, value: raw };
}

/**
 * 校验灰度比例(0~100 的整数百分比)。
 *
 * 灰度是「放多少比例的账号」—— 不是「放 150%」,也不是「放 −1%」。
 */
export function validateGrayPercent(raw: unknown): NumberValidation {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return {
      ok: false,
      error:
        '灰度比例必须是一个数字(范围 ' +
        MIN_GRAY_PERCENT +
        '~' +
        MAX_GRAY_PERCENT +
        '),收到的是:' +
        JSON.stringify(raw)
    };
  }
  if (raw < MIN_GRAY_PERCENT || raw > MAX_GRAY_PERCENT) {
    return {
      ok: false,
      error:
        '灰度比例必须在 ' +
        MIN_GRAY_PERCENT +
        '~' +
        MAX_GRAY_PERCENT +
        ' 之间(放 150% 不是放量,是写错了),收到的是:' +
        raw
    };
  }
  return { ok: true, value: raw };
}

/* ── 余额口径 ─────────────────────────────────────────────────────────── */

/** 账户的三个数:总额、已用、冻结中。 */
export interface BalanceParts {
  /** 总额度(累计授予/充值的) */
  quotaUsd: number;
  /** 已结算花掉的 */
  usedUsd: number;
  /** 预扣中、还没结算的 */
  heldUsd: number;
}

/**
 * 可用余额 = 总额 − 已用 − 冻结。
 *
 * 冻结的那部分**还在用户名下**:预扣只是占住,结算时才真正扣掉,
 * 失败时会整笔退回。所以可用不能算成负数,但也不能把冻结的部分算成可用。
 */
export function availableUsdOf(parts: BalanceParts): number {
  const available = Number(parts.quotaUsd) - Number(parts.usedUsd) - Number(parts.heldUsd);
  return available > 0 ? available : 0;
}

/** 美元 → 积分(现在 1:1,换算只在这一处)。 */
export function creditsOf(usd: number): number {
  const v = Number(usd);
  if (!Number.isFinite(v)) return 0;
  return v / PLATFORM_CREDIT_USD;
}

/** 积分 → 美元。 */
export function usdOfCredits(credits: number): number {
  const v = Number(credits);
  if (!Number.isFinite(v)) return 0;
  return v * PLATFORM_CREDIT_USD;
}

/* ── 用户侧错误码 ─────────────────────────────────────────────────────── */

/**
 * 平台用户接口的错误码清单 —— **这一份是真源**,同时是类型的真源。
 *
 * UserErrorCode 由它推导:写一个清单上没有的 code 就是**编译错误**。
 */
export const USER_ERROR_CODES = [
  'UNAUTHORIZED',
  'BAD_REQUEST',
  'NOT_FOUND',
  'UID_MISMATCH',
  'INSUFFICIENT_BALANCE',
  'HOLD_NOT_FOUND',
  'ORDER_NOT_FOUND',
  'ORDER_STATE',
  'RATE_LIMITED',
  'BAD_SIGNATURE',
  'PAY_NOT_CONFIGURED',
  'PAY_CREDIT_FAILED',
  'MODEL_UNAVAILABLE',
  'UPSTREAM_ERROR'
] as const;

/** 用户侧错误码。 */
export type UserErrorCode = (typeof USER_ERROR_CODES)[number];

/**
 * 每一类错的标准状态码。
 *
 * 与 router-core 那份是两回事(那是调度服务的码表),
 * 但口径一致:401 令牌、402 余额、403 UID 对不上、404 单据不存在、
 * 409 状态不允许、429 限流、400 验签失败、503 模型不可用、502 上游报错。
 */
export const USER_ERROR_STATUS: Record<UserErrorCode, number> = {
  UNAUTHORIZED: 401,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  UID_MISMATCH: 403,
  INSUFFICIENT_BALANCE: 402,
  HOLD_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  ORDER_STATE: 409,
  RATE_LIMITED: 429,
  BAD_SIGNATURE: 400,
  PAY_NOT_CONFIGURED: 503,
  PAY_CREDIT_FAILED: 500,
  MODEL_UNAVAILABLE: 503,
  UPSTREAM_ERROR: 502
};

/**
 * 哪些错可以原样重试。
 *
 * 余额不足**不能**原样重试(重试还是不够);限流与上游抖动可以(等一会儿就行)。
 */
export const USER_ERROR_RETRIABLE: Record<UserErrorCode, boolean> = {
  UNAUTHORIZED: false,
  BAD_REQUEST: false,
  NOT_FOUND: false,
  UID_MISMATCH: false,
  INSUFFICIENT_BALANCE: false,
  HOLD_NOT_FOUND: false,
  ORDER_NOT_FOUND: false,
  ORDER_STATE: false,
  RATE_LIMITED: true,
  BAD_SIGNATURE: false,
  PAY_NOT_CONFIGURED: false,
  PAY_CREDIT_FAILED: true,
  MODEL_UNAVAILABLE: true,
  UPSTREAM_ERROR: true
};

/** 每一类错的中文说法 —— 界面上显示的那句话只有这一份。 */
export const USER_ERROR_TEXTS: Record<UserErrorCode, string> = {
  UNAUTHORIZED: '身份验证没通过:令牌无效或已过期',
  BAD_REQUEST: '请求参数有问题',
  NOT_FOUND: '没有这个资源',
  UID_MISMATCH: '令牌与 UID 对不上',
  INSUFFICIENT_BALANCE: '余额不足',
  HOLD_NOT_FOUND: '这个预扣单不存在',
  ORDER_NOT_FOUND: '订单不存在',
  ORDER_STATE: '订单状态不允许这个操作',
  RATE_LIMITED: '超过限流了,稍后重试',
  BAD_SIGNATURE: '回调验签失败',
  PAY_NOT_CONFIGURED: '这个支付渠道的验签密钥没有配置,回调暂时无法处理',
  PAY_CREDIT_FAILED: '入账没有成功(订单收下了,钱没到账)',
  MODEL_UNAVAILABLE: '这个模型现在没有可用密钥或配额',
  UPSTREAM_ERROR: '上游模型出错了'
};

/** 这个值是不是清单上的用户侧错误码。 */
export function isUserErrorCode(value: unknown): value is UserErrorCode {
  return typeof value === 'string' && (USER_ERROR_CODES as readonly string[]).includes(value);
}

/** 用户侧错误码的标准状态码;不认识的值当 401(不放行)。 */
export function userErrorStatus(code: unknown): number {
  return isUserErrorCode(code) ? USER_ERROR_STATUS[code] : USER_ERROR_STATUS.UNAUTHORIZED;
}

/** 用户侧错误码能不能原样重试;不认识的值当不能。 */
export function userErrorRetriable(code: unknown): boolean {
  return isUserErrorCode(code) ? USER_ERROR_RETRIABLE[code] : false;
}

/** 用户侧错误码的中文说法;不认识的值如实说「未知错误码」。 */
export function userErrorText(code: unknown): string {
  return isUserErrorCode(code) ? USER_ERROR_TEXTS[code] : '未知错误码';
}
