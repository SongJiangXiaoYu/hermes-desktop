/**
 * 平台与运营支撑层的 DDL —— **真源只有这一处**。
 *
 * 调度服务建表时用这里的语句,平台进程打开同一个库时也用这里的语句:
 * 两边各写一份 SQL,改了一边另一边就会对不上(「no such column」或者更糟 ——
 * 字段悄悄错位)。所以 DDL 只能有一份。
 */

/** 平台策略表:模型上架、售价倍率、灰度放量。 */
export const PLATFORM_POLICY_TABLE = 'platform_policy';

/** 供应商策略表:并发限流池。 */
export const PLATFORM_PROVIDER_TABLE = 'platform_provider';

/** 托管密钥表:密文落库。 */
export const PLATFORM_PROVIDER_KEYS_TABLE = 'provider_keys';

/** 支付订单表:订单、套餐、渠道、支付状态。 */
export const PLATFORM_PAYMENT_ORDERS_TABLE = 'payment_orders';

/** 支付回调事件表:每一次回调都留痕(验签结果 + 处理结果),对账靠它。 */
export const PLATFORM_PAYMENT_EVENTS_TABLE = 'payment_events';

/** 客服工单表:受理、分类、处理记录。 */
export const SUPPORT_TICKET_TABLE = 'support_ticket';

/** 工单处理记录表:每一次状态流转/回复/退款都留一行,时间线可追溯。 */
export const SUPPORT_TICKET_EVENT_TABLE = 'support_ticket_event';

/** 退款单表:每一笔退款的凭据(退了多少、为什么、账本行号)。 */
export const SUPPORT_REFUND_TABLE = 'support_refund';

/** 风控事件表:命中的类型、原因、处置动作、恢复路径。 */
export const SUPPORT_RISK_EVENT_TABLE = 'support_risk_event';

/** 发票表:开票申请与开具结果。 */
export const SUPPORT_INVOICE_TABLE = 'support_invoice';

/** 建表语句(逐条执行)。 */
export const PLATFORM_TABLE_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS ${PLATFORM_POLICY_TABLE} (
  model_id        TEXT PRIMARY KEY,
  listed          INTEGER NOT NULL DEFAULT 1,
  sale_multiplier REAL NOT NULL DEFAULT 1,
  gray_percent    INTEGER NOT NULL DEFAULT 100,
  note            TEXT NOT NULL DEFAULT '',
  updated_at      INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${PLATFORM_PROVIDER_TABLE} (
  provider        TEXT PRIMARY KEY,
  max_concurrency INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${PLATFORM_PROVIDER_KEYS_TABLE} (
  provider   TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL,
  masked     TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${PLATFORM_PAYMENT_ORDERS_TABLE} (
  id              TEXT PRIMARY KEY,
  account_id      TEXT NOT NULL,
  uid             TEXT NOT NULL DEFAULT '',
  plan_id         TEXT NOT NULL DEFAULT '',
  channel         TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending',
  amount_cents    INTEGER NOT NULL DEFAULT 0,
  credits         REAL NOT NULL DEFAULT 0,
  currency        TEXT NOT NULL DEFAULT 'CNY',
  channel_trade_no TEXT NOT NULL DEFAULT '',
  paid_at         INTEGER NOT NULL DEFAULT 0,
  credited        INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${PLATFORM_PAYMENT_EVENTS_TABLE} (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id         TEXT NOT NULL DEFAULT '',
  account_id       TEXT NOT NULL DEFAULT '',
  channel          TEXT NOT NULL DEFAULT '',
  channel_trade_no TEXT NOT NULL DEFAULT '',
  amount_cents     INTEGER NOT NULL DEFAULT 0,
  credits          REAL NOT NULL DEFAULT 0,
  signature_ok     INTEGER NOT NULL DEFAULT 0,
  result           TEXT NOT NULL DEFAULT '',
  detail           TEXT NOT NULL DEFAULT '',
  received_at      INTEGER NOT NULL
)`,
  // ── 客服工单 ───────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS ${SUPPORT_TICKET_TABLE} (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL DEFAULT '',
  uid         TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT 'other',
  status      TEXT NOT NULL DEFAULT 'open',
  priority    TEXT NOT NULL DEFAULT 'normal',
  subject     TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  -- 客服的回复与处理结论(最新一条,完整时间线在事件表里)
  reply       TEXT NOT NULL DEFAULT '',
  -- 关联的订单号 / 预扣单号 / 风控事件号
  ref         TEXT NOT NULL DEFAULT '',
  -- 这次工单实际退了多少积分(账本行号在事件表里)
  refunded    REAL NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  closed_at   INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE TABLE IF NOT EXISTS ${SUPPORT_TICKET_EVENT_TABLE} (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id   TEXT NOT NULL,
  -- created / status / reply / refund / risk
  kind        TEXT NOT NULL DEFAULT '',
  from_status TEXT NOT NULL DEFAULT '',
  to_status   TEXT NOT NULL DEFAULT '',
  actor       TEXT NOT NULL DEFAULT '',
  message     TEXT NOT NULL DEFAULT '',
  -- 记账行号(退款类事件才有):指回 credit_ledger 的那一行
  ledger_id   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${SUPPORT_REFUND_TABLE} (
  id            TEXT PRIMARY KEY,
  ticket_id     TEXT NOT NULL DEFAULT '',
  account_id    TEXT NOT NULL DEFAULT '',
  -- recharge(充值退款,扣回) / usage(消费退款,回补)
  kind          TEXT NOT NULL DEFAULT 'usage',
  amount        REAL NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'CREDIT',
  reason        TEXT NOT NULL DEFAULT '',
  request_id    TEXT NOT NULL DEFAULT '',
  -- 账本那一行的 id(能直接查账本核对这笔退款)
  ledger_id     INTEGER NOT NULL DEFAULT 0,
  balance_after REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${SUPPORT_RISK_EVENT_TABLE} (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL DEFAULT '',
  uid           TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL DEFAULT '',
  severity      TEXT NOT NULL DEFAULT 'low',
  action        TEXT NOT NULL DEFAULT 'log',
  reason        TEXT NOT NULL DEFAULT '',
  appeal_path   TEXT NOT NULL DEFAULT '',
  -- open / appealing / resolved / dismissed
  resolution    TEXT NOT NULL DEFAULT 'open',
  -- 关联工单号(申诉时建的那张)
  ticket_id     TEXT NOT NULL DEFAULT '',
  blocked_until INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ${SUPPORT_INVOICE_TABLE} (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL DEFAULT '',
  uid         TEXT NOT NULL DEFAULT '',
  period      TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL DEFAULT '',
  tax_no      TEXT NOT NULL DEFAULT '',
  email       TEXT NOT NULL DEFAULT '',
  -- pending / issued / failed
  status      TEXT NOT NULL DEFAULT 'pending',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  credits     REAL NOT NULL DEFAULT 0,
  download_url TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
)`
];

/** 索引。 */
export const PLATFORM_INDEXES: Array<{ name: string; table: string; columns: string[] }> = [
  { name: 'idx_platform_policy_updated', table: PLATFORM_POLICY_TABLE, columns: ['updated_at'] },
  { name: 'idx_payment_orders_account', table: PLATFORM_PAYMENT_ORDERS_TABLE, columns: ['account_id', 'created_at'] },
  { name: 'idx_payment_orders_status', table: PLATFORM_PAYMENT_ORDERS_TABLE, columns: ['status', 'created_at'] },
  { name: 'idx_payment_events_order', table: PLATFORM_PAYMENT_EVENTS_TABLE, columns: ['order_id', 'received_at'] },
  { name: 'idx_support_ticket_account', table: SUPPORT_TICKET_TABLE, columns: ['account_id', 'created_at'] },
  { name: 'idx_support_ticket_status', table: SUPPORT_TICKET_TABLE, columns: ['status', 'created_at'] },
  { name: 'idx_support_ticket_event_ticket', table: SUPPORT_TICKET_EVENT_TABLE, columns: ['ticket_id', 'created_at'] },
  { name: 'idx_support_refund_ticket', table: SUPPORT_REFUND_TABLE, columns: ['ticket_id', 'created_at'] },
  { name: 'idx_support_risk_account', table: SUPPORT_RISK_EVENT_TABLE, columns: ['account_id', 'created_at'] },
  { name: 'idx_support_risk_resolution', table: SUPPORT_RISK_EVENT_TABLE, columns: ['resolution', 'created_at'] },
  { name: 'idx_support_invoice_account', table: SUPPORT_INVOICE_TABLE, columns: ['account_id', 'created_at'] }
];
