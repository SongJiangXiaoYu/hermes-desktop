/**
 * 客服工单 · 退款 · 发票 · 风控 —— **口径唯一真源**。
 *
 * 为什么单独一份:这四件事的**判定口径**(分类、状态机、命中原因、处置动作)
 * 散在各处就会各写一份,改了一处别处不知道 —— 最后界面上的说法与实际做的
 * 对不上,那就是骗用户。
 *
 * 铁律:
 *   1. **本文件不许有任何 IO** —— 只有纯数据与纯函数(与 credits.ts 同一规矩)。
 *      需要读库的部分放在 apps/platform/src/api/support.ts。
 *   2. **工单状态机只能按白名单流转** —— 客服不能把「已解决」直接改成「新建」。
 *   3. **风控命中必须给得出可读原因与处置动作**,并且留恢复路径(申诉)。
 *      不许静默丢弃:用户被拦了却不知道为什么,是风控最坏的失败方式。
 *   4. **退款要真退积分** —— 解冻/回补都要落到账本上,不能只记一条状态。
 *      账本写入在 apps/router/src/credits.ts 的 refundCredits(与其它流水同口径)。
 *
 * 与流程图对应:运营与支撑层泳道的「客服工单 · 退款 · 发票 · 风控」,
 * 以及「用户反馈 · 效果优化 · 模型迭代」里的反馈汇总入口。
 */

/* ── 客服工单 ─────────────────────────────────────────────────────── */

/**
 * 工单分类。
 *
 * 「其它」是**合法分类**,不是垃圾桶:客服确实会遇到不属于这四类的请求
 * (比如问能不能接某个模型),硬塞进某一类会让统计失真。
 */
export const TICKET_CATEGORIES = [
  'billing',
  'refund',
  'invoice',
  'risk',
  'account',
  'other'
] as const;

export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export function isTicketCategory(value: unknown): value is TicketCategory {
  return typeof value === 'string' && (TICKET_CATEGORIES as readonly string[]).includes(value);
}

/** 分类的中文说法 —— 界面上显示的那一句只有这一份。 */
export const TICKET_CATEGORY_LABELS: Record<TicketCategory, string> = {
  billing: '计费与余额',
  refund: '退款与退差',
  invoice: '发票与开票',
  risk: '风控与申诉',
  account: '账号与登录',
  other: '其它咨询'
};

/**
 * 工单状态。
 *
 * pending_user 单列出来:客服等用户补材料时,不能算「处理中」——
 * 那会让「客服响应时长」这个指标失真(等 3 天和等 3 分钟混在一起)。
 */
export const TICKET_STATUSES = [
  'open',
  'triaged',
  'processing',
  'pending_user',
  'resolved',
  'rejected',
  'closed'
] as const;

export type TicketStatus = (typeof TICKET_STATUSES)[number];

export function isTicketStatus(value: unknown): value is TicketStatus {
  return typeof value === 'string' && (TICKET_STATUSES as readonly string[]).includes(value);
}

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  open: '待受理',
  triaged: '已分类待处理',
  processing: '处理中',
  pending_user: '待用户补充材料',
  resolved: '已解决',
  rejected: '已驳回',
  closed: '已关闭'
};

/**
 * 工单状态机:每个状态**允许**流转到哪些状态。
 *
 * 为什么是白名单而不是「随便改」:工单是处理记录的主线,
 * 允许 resolved → open 就等于允许把已解决的问题重新打开而不留痕,
 * 客服的处置过程就没法审计了。
 *
 * 终态(resolved / rejected / closed)只能走到 closed ——
 * 重新开工要**新建一张工单**,不要在旧单上擦改历史。
 */
export const TICKET_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  open: ['triaged', 'processing', 'pending_user', 'resolved', 'rejected', 'closed'],
  triaged: ['processing', 'pending_user', 'resolved', 'rejected', 'closed'],
  processing: ['pending_user', 'resolved', 'rejected', 'closed'],
  pending_user: ['processing', 'resolved', 'rejected', 'closed'],
  resolved: ['closed'],
  rejected: ['closed'],
  closed: []
};

/** 这个状态流转允许吗。 */
export function canTransition(from: TicketStatus, to: TicketStatus): boolean {
  return (TICKET_TRANSITIONS[from] ?? []).includes(to);
}

/** 终态:不再受理新的处理动作。 */
export const TICKET_TERMINAL: readonly TicketStatus[] = ['resolved', 'rejected', 'closed'];

/**
 * 自动分类建议 —— **只作建议,不作决定**。
 *
 * 客服分类是人的判断;关键词只是让「显然属于哪类」的工单少点一次鼠标。
 * 返回 'other' 表示没有把握,让客服自己选 —— 猜一个具体分类比说「其它」更糟。
 */
const CATEGORY_HINTS: Array<{ category: TicketCategory; words: string[] }> = [
  { category: 'refund', words: ['退款', '退差', '退钱', '退积分', '退回', '扣错', '多扣', '返还'] },
  { category: 'invoice', words: ['发票', '开票', '税号', '抬头', '增值税'] },
  { category: 'billing', words: ['余额', '扣费', '计费', '账单', '冻结', '结算', '积分'] },
  { category: 'risk', words: ['风控', '封禁', '限流', '申诉', '误伤', '风控拦截'] },
  { category: 'account', words: ['登录', '账号', '注册', '实名', '密码', '令牌', '登不上'] }
];

/**
 * 给一句工单内容一个分类建议。
 *
 * 命中多个关键词时取**命中词最多**的那一类;平手或一个都没命中 → 'other'。
 */
export function suggestTicketCategory(text: string): TicketCategory {
  const content = (text ?? '').toLowerCase();
  if (content.trim() === '') return 'other';
  let best: TicketCategory = 'other';
  let bestHits = 0;
  let tied = false;
  for (const hint of CATEGORY_HINTS) {
    let hits = 0;
    for (const word of hint.words) {
      if (content.includes(word.toLowerCase())) hits++;
    }
    if (hits > bestHits) {
      best = hint.category;
      bestHits = hits;
      tied = false;
    } else if (hits > 0 && hits === bestHits) {
      // 平手:两类都命中,说明分不清 —— 归「其它」让客服自己判,
      // 别让一个猜测的分类冒充结论。
      tied = true;
    }
  }
  return tied ? 'other' : best;
}

/* ── 风控 ─────────────────────────────────────────────────────────── */

/**
 * 风控命中的类型。
 *
 * unauthorized 越权访问:拿别人的令牌/UID 查别人的账;
 * rate_abuse    刷量:短时间大量请求;
 * burst_retry   异常调用:短时间内反复失败重试(拿上游当沙盒);
 * payment_abuse 支付滥用:回调验签连续失败 / 金额对不上;
 * abnormal_params 参数异常:明显畸形的请求体。
 */
export const RISK_KINDS = [
  'unauthorized',
  'rate_abuse',
  'burst_retry',
  'payment_abuse',
  'abnormal_params'
] as const;

export type RiskKind = (typeof RISK_KINDS)[number];

export function isRiskKind(value: unknown): value is RiskKind {
  return typeof value === 'string' && (RISK_KINDS as readonly string[]).includes(value);
}

/** 命中类型的中文说法。 */
export const RISK_KIND_LABELS: Record<RiskKind, string> = {
  unauthorized: '越权访问',
  rate_abuse: '异常刷量',
  burst_retry: '异常调用(连续失败重试)',
  payment_abuse: '支付回调滥用',
  abnormal_params: '请求参数异常'
};

/**
 * 处置动作。
 *
 * log     只留痕,放行;
 * throttle 限流:继续服务但降速;
 * block    拦截:这一笔不处理,并给出申诉入口。
 */
export const RISK_ACTIONS = ['log', 'throttle', 'block'] as const;

export type RiskAction = (typeof RISK_ACTIONS)[number];

export function isRiskAction(value: unknown): value is RiskAction {
  return typeof value === 'string' && (RISK_ACTIONS as readonly string[]).includes(value);
}

export const RISK_ACTION_LABELS: Record<RiskAction, string> = {
  log: '记录并放行',
  throttle: '限流后放行',
  block: '拦截并给出申诉入口'
};

/** 严重级别。 */
export const RISK_SEVERITIES = ['low', 'medium', 'high'] as const;

export type RiskSeverity = (typeof RISK_SEVERITIES)[number];

export const RISK_SEVERITY_LABELS: Record<RiskSeverity, string> = {
  low: '低',
  medium: '中',
  high: '高'
};

/**
 * 风控事件的处理状态。
 *
 * appeal 之前的 open 是「命中了没人管」;appealing 是用户申诉了;
 * resolved 客服判定确实该拦;dismissed 判定是误伤、已恢复。
 *
 * dismissed **必须留档**:误伤本身是风控准确率的度量,
 * 悄悄删掉就再也看不出规则是不是太紧了。
 */
export const RISK_RESOLUTIONS = ['open', 'appealing', 'resolved', 'dismissed'] as const;

export type RiskResolution = (typeof RISK_RESOLUTIONS)[number];

export function isRiskResolution(value: unknown): value is RiskResolution {
  return typeof value === 'string' && (RISK_RESOLUTIONS as readonly string[]).includes(value);
}

export const RISK_RESOLUTION_LABELS: Record<RiskResolution, string> = {
  open: '待处理',
  appealing: '用户申诉中',
  resolved: '判定为风险成立',
  dismissed: '判定为误伤,已恢复'
};

/**
 * 风控判定的结果。
 *
 * reason 必须是**能直接给用户看**的中文句子 ——
 * 用户被拦了,界面上要告诉他「因为什么被拦、怎么申诉」,
 * 而不是「请求失败」。这是硬要求,不是文案偏好。
 */
export interface RiskVerdict {
  /** 是否命中。 */
  hit: boolean;
  kind: RiskKind;
  /** 可读原因(给用户看的那一句)。 */
  reason: string;
  /** 处置动作。 */
  action: RiskAction;
  /** 严重级别。 */
  severity: RiskSeverity;
  /** 拦截到什么时候(0 = 不拦截)。 */
  blockedUntil: number;
  /** 申诉入口怎么走 —— 命中且拦截时必须非空。 */
  appealPath: string;
}

/** 没有命中时的空判定(不是「不知道」,是「确实没问题」)。 */
export function noRiskHit(kind: RiskKind = 'rate_abuse'): RiskVerdict {
  return {
    hit: false,
    kind,
    reason: '',
    action: 'log',
    severity: 'low',
    blockedUntil: 0,
    appealPath: ''
  };
}

/** 申诉入口的固定说法 —— 界面上提示用户走哪条路。 */
export const RISK_APPEAL_PATH =
  '在「个人中心 → 帮助与反馈」提交风控申诉工单,写明被拦的时间与接口路径,客服会复核后恢复。';

export interface RateAbuseOptions {
  /** 统计窗口(毫秒)。 */
  windowMs: number;
  /** 窗口内允许的最大命中次数(超过就拦)。 */
  maxHits: number;
  /** 拦截时长(毫秒)。 */
  blockMs: number;
  /** 严重级别阈值:命中次数达到多少算 high。 */
  highAt?: number;
}

/**
 * 刷量判定 —— **纯函数**,给定窗口内的命中记录,返回要不要拦。
 *
 * 为什么不在判定时顺带写库:判定与留痕要分开,
 * 这样「同一批命中在不同规则下会怎么处置」可以单独测。
 *
 * blockedUntil 用传入的 now 计算,不读系统时钟 —— 可测。
 */
export function judgeRateAbuse(
  hits: Array<{ at: number }>,
  now: number,
  opts: RateAbuseOptions
): RiskVerdict {
  const windowMs = opts.windowMs > 0 ? opts.windowMs : 60_000;
  const maxHits = opts.maxHits > 0 ? opts.maxHits : 20;
  const blockMs = opts.blockMs > 0 ? opts.blockMs : 300_000;
  const highAt = opts.highAt ?? maxHits * 2;
  const inWindow = hits.filter((h) => now - h.at <= windowMs);
  if (inWindow.length <= maxHits) return noRiskHit('rate_abuse');
  const severity: RiskSeverity = inWindow.length >= highAt ? 'high' : 'medium';
  const blockedUntil = severity === 'high' ? now + blockMs : 0;
  return {
    hit: true,
    kind: 'rate_abuse',
    reason:
      '短时间(' +
      Math.round(windowMs / 1000) +
      ' 秒)内这个账号被风控命中 ' +
      inWindow.length +
      ' 次,超过阈值 ' +
      maxHits +
      ' 次。',
    action: severity === 'high' ? 'block' : 'throttle',
    severity,
    blockedUntil,
    appealPath: RISK_APPEAL_PATH
  };
}

/**
 * 越权判定 —— 纯函数。
 *
 * 命中就是命中,没有「先放行看看」:越权意味着**拿别人的凭据看别人的账**,
 * 放行就是把别人的数据递出去。
 */
export function judgeUnauthorized(reasonDetail: string): RiskVerdict {
  return {
    hit: true,
    kind: 'unauthorized',
    reason: '越权访问被拒绝:' + reasonDetail,
    action: 'block',
    severity: 'high',
    blockedUntil: 0,
    appealPath: RISK_APPEAL_PATH
  };
}

/**
 * 连续失败重试判定 —— 纯函数。
 *
 * 连续失败重试是**两类正常情况**之一(上游抖动 / 参数写错了),
 * 所以它默认是 throttle 而不是 block:拦得太死会误伤正常用户。
 */
export function judgeBurstRetry(
  failures: Array<{ at: number }>,
  now: number,
  opts: { windowMs: number; maxFailures: number }
): RiskVerdict {
  const windowMs = opts.windowMs > 0 ? opts.windowMs : 60_000;
  const maxFailures = opts.maxFailures > 0 ? opts.maxFailures : 10;
  const inWindow = failures.filter((f) => now - f.at <= windowMs);
  if (inWindow.length <= maxFailures) return noRiskHit('burst_retry');
  return {
    hit: true,
    kind: 'burst_retry',
    reason:
      '短时间(' +
      Math.round(windowMs / 1000) +
      ' 秒)内连续失败 ' +
      inWindow.length +
      ' 次,超过阈值 ' +
      maxFailures +
      ' 次,已临时限流。',
    action: 'throttle',
    severity: inWindow.length >= maxFailures * 2 ? 'high' : 'medium',
    blockedUntil: 0,
    appealPath: RISK_APPEAL_PATH
  };
}

/* ── 退款 ─────────────────────────────────────────────────────────── */

/**
 * 退款的两类。
 *
 * recharge 充值退款:用户付了钱要退钱 → **扣回**这笔充值发放的积分
 *                 (钱退了积分不能还留着);
 * usage    消费退款:服务没提供 / 误扣费 → **回补**积分到用户账上。
 *
 * 两者都必须在账本上留下 type='refund' 的流水 ——
 * 「只记一条状态」的退款等于没退,用户余额对不上就会来投诉。
 */
export const REFUND_KINDS = ['recharge', 'usage'] as const;

export type RefundKind = (typeof REFUND_KINDS)[number];

export function isRefundKind(value: unknown): value is RefundKind {
  return typeof value === 'string' && (REFUND_KINDS as readonly string[]).includes(value);
}

export const REFUND_KIND_LABELS: Record<RefundKind, string> = {
  recharge: '充值退款(扣回已发放积分)',
  usage: '消费退款(回补积分到账本)'
};

export type RefundValidation =
  | { ok: true; amount: number }
  | { ok: false; error: string };

/**
 * 校验退款金额。
 *
 * 上限是**要退的积分本身**,不是随便填:
 * 充值退款不能超过该订单发放的积分(否则退一笔钱能白拿两次积分),
 * 消费退款不能超过该账户的可用余额(否则回补出来的积分是凭空造的)。
 */
export function validateRefundAmount(
  raw: unknown,
  opts: { max: number; what: string }
): RefundValidation {
  const amount = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, error: '退款金额必须是一个大于 0 的数字' };
  }
  if (amount > opts.max) {
    return {
      ok: false,
      error: '退款金额不能超过' + opts.what + '(' + opts.max + '),当前是 ' + amount
    };
  }
  return { ok: true, amount };
}

/* ── 发票 ─────────────────────────────────────────────────────────── */

/**
 * 发票状态。
 *
 * issued 的含义是「**平台已经把它开出来了**」,不是「已提交」。
 * 没有真实税控系统时,平台侧只能做到 pending/manual_review ——
 * 界面不许把 pending 显示成 issued。
 */
export const INVOICE_STATUSES = ['pending', 'issued', 'failed'] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export function isInvoiceStatus(value: unknown): value is InvoiceStatus {
  return typeof value === 'string' && (INVOICE_STATUSES as readonly string[]).includes(value);
}

export const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  pending: '待开票',
  issued: '已开票',
  failed: '开票失败'
};

/** 开票申请必须带的字段 —— 少一个都不能受理(缺税号开出来的票是废票)。 */
export const INVOICE_REQUIRED_FIELDS = ['title', 'taxNo', 'email'] as const;

/**
 * 校验开票申请。
 *
 * 邮箱要查格式:开票通知发不出去,用户就收不到票,
 * 而那时候票已经「开」了 —— 钱花了、票没到。
 */
export function validateInvoiceRequest(body: {
  title?: unknown;
  taxNo?: unknown;
  email?: unknown;
}): RefundValidation {
  const title = String(body.title ?? '').trim();
  const taxNo = String(body.taxNo ?? '').trim();
  const email = String(body.email ?? '').trim();
  if (title === '') return { ok: false, error: '发票抬头不能为空' };
  if (taxNo === '') return { ok: false, error: '税号不能为空' };
  if (email === '') return { ok: false, error: '接收邮箱不能为空' };
  if (!/^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/.test(email)) {
    return { ok: false, error: '邮箱格式不对:' + email };
  }
  return { ok: true, amount: 0 };
}
