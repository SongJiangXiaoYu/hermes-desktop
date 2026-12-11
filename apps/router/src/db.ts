import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { PLATFORM_INDEXES, PLATFORM_TABLE_STATEMENTS } from '@hermes/platform-core';
import { LEDGER_KIND_USAGE } from './constants.js';
import { setBreakerAlertSink, type BreakerAlert } from './breaker.js';
import { CREDIT_INDEXES, CREDIT_TABLE_STATEMENTS } from './credits.js';
import { setPolicyDb } from './policy.js';
import { setKeyringDb } from './keyring.js';

/**
 * 熔断告警表的名字。
 *
 * 读写两边共用这一个常量:平台侧读它、调度侧写它 ——
 * 两边各写一份表名,改了一边另一边就「no such table」。
 */
export const BREAKER_ALERT_TABLE = 'breaker_alert';

/**
 * 调度服务的账本 schema。
 *
 * R0 只要三张表:账号、请求、流水。
 * judgements / reservations 是 R3 的产物,本轮不建 —— 提前建空表只会让人
 * 以为功能已经在了。
 *
 * 数组里每个元素是一条完整的 SQL 语句,建表语句整段多行放在一个元素里。
 * 拆成一行一个元素再按分号拼会拼出 "CREATE TABLE ... (" 后面跟分号的坏 SQL。
 */
const ROUTER_TABLE_STATEMENTS = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA foreign_keys = ON',
  // 平台进程与调度服务写**同一个库**(WAL 下写会串行)。
  // 撞上了要等一下,而不是立刻抛 SQLITE_BUSY ——
  // 策略写入是低频操作,等几秒足够;立刻失败则会让运营以为「保存失败」,
  // 而其实只是另一个进程刚好在写。
  'PRAGMA busy_timeout = 5000',
  `CREATE TABLE IF NOT EXISTS accounts (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL DEFAULT '',
  token_hash    TEXT NOT NULL UNIQUE,
  quota_usd     REAL NOT NULL DEFAULT 0,
  used_usd      REAL NOT NULL DEFAULT 0,
  -- 预扣中(冻结)的额度:钱还在用户名下,只是暂时不能花。
  held_usd      REAL NOT NULL DEFAULT 0,
  -- 这个账号绑定的终端用户 UID(平台用户接口用它核对「令牌 ↔ UID」)。
  uid           TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS requests (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  task_id           TEXT NOT NULL DEFAULT '',
  uid               TEXT NOT NULL DEFAULT '',
  role              TEXT NOT NULL,
  tier              TEXT NOT NULL,
  provider          TEXT NOT NULL,
  model             TEXT NOT NULL,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL NOT NULL DEFAULT 0,
  sale_multiplier   REAL NOT NULL DEFAULT 1,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  usage_estimated   INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'ok',
  error             TEXT NOT NULL DEFAULT '',
  kind              TEXT NOT NULL DEFAULT '${LEDGER_KIND_USAGE}',
  parent_request_id TEXT NOT NULL DEFAULT '',
  decision          TEXT NOT NULL DEFAULT '',
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  priority_tier     TEXT NOT NULL DEFAULT '',
  created_at        INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  TEXT NOT NULL,
  request_id  TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,
  amount_usd  REAL NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
)`,
  // 积分账本两张表(预扣单 + 用户侧流水)。DDL 真源在 apps/router/src/credits.ts。
  ...CREDIT_TABLE_STATEMENTS,
  `CREATE TABLE IF NOT EXISTS ${BREAKER_ALERT_TABLE} (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL DEFAULT '',
  provider    TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL DEFAULT '',
  failures    INTEGER NOT NULL DEFAULT 0,
  cooldown_ms INTEGER NOT NULL DEFAULT 0,
  message     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
)`
];

/**
 * 索引:名字 + 表 + 列。
 *
 * 单独列出来,是因为索引要按「它依赖的列在不在」决定建不建 —— 老库的
 * requests 表可能少列(见 migrate)。列不在还硬建,SQLite 直接报
 * "no such column",整个库就开不了了。
 */
const ROUTER_INDEXES: Array<{ name: string; table: string; columns: string[] }> = [
  { name: 'idx_requests_account', table: 'requests', columns: ['account_id', 'created_at'] },
  { name: 'idx_ledger_account', table: 'ledger', columns: ['account_id', 'created_at'] },
  // 告警是按时间倒着读的:没有这个索引,列一次告警就得全表扫。
  { name: 'idx_breaker_alert_created', table: BREAKER_ALERT_TABLE, columns: ['created_at'] },
  ...CREDIT_INDEXES
];

/**
 * 完整 schema(建表 + 索引),拼成一份字符串。
 *
 * openRouterDb 不整段 exec 它 —— 索引要单独按列决定建不建,整段 exec 做不到
 * 这件事(见 createIndexes)。这个导出留着:别处要照着建一个同款库时,
 * 口径只有这一份,不用去抄 SQL。
 */
export const ROUTER_SCHEMA = [
  ...ROUTER_TABLE_STATEMENTS,
  ...ROUTER_INDEXES.map(
    (i) => 'CREATE INDEX IF NOT EXISTS ' + i.name + ' ON ' + i.table + '(' + i.columns.join(', ') + ')'
  )
].join(';\n') + ';';

/**
 * 写一条熔断告警。
 *
 * 告警是**唯一跨进程可见**的那一半:熔断状态本身活在调度进程的内存里,
 * 平台进程看不到(只能轮询快照);这行落进账本,另一个进程也读得到。
 *
 * 写失败由调用方兜住(见 breaker.ts 的 emit):留痕失败不该连累熔断本身。
 */
export function insertBreakerAlert(db: DatabaseSync, alert: BreakerAlert): void {
  db.prepare(
    'INSERT INTO ' + BREAKER_ALERT_TABLE +
      '(id,scope,provider,state,failures,cooldown_ms,message,created_at)' +
      ' VALUES(?,?,?,?,?,?,?,?)'
  ).run(
    alert.id,
    alert.scope,
    alert.provider,
    alert.state,
    alert.failures,
    alert.cooldownMs,
    alert.message,
    alert.createdAt
  );
}

/**
 * 表里有没有这一列。
 *
 * 表名与列名来自本文件的常量,不是外部输入 —— 直接拼进 PRAGMA 是安全的。
 */
function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare('PRAGMA table_info(' + table + ')').all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/**
 * 老库的迁移:R0 建过账本,后来加了列。
 *
 * SQLite 没有 ALTER TABLE ADD COLUMN IF NOT EXISTS,只能先查后加。
 * 表名与列名来自本文件的常量,不是外部输入 —— 直接拼进 SQL 是安全的。
 */
function ensureColumn(db: DatabaseSync, table: string, column: string, decl: string): void {
  if (hasColumn(db, table, column)) return;
  db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + decl);
}

/**
 * 给老库补上后来加的列。
 *
 * 每次 openRouterDb 都跑一遍:新库跑它等于什么都不做(列在建表语句里了),
 * 老库跑它才真的补列。已有列直接跳过。
 */
function migrate(db: DatabaseSync): void {
  // 决策那一跳单独记一行:kind 决定这一行算「决策」还是「执行」。
  ensureColumn(db, 'requests', 'kind', "TEXT NOT NULL DEFAULT '" + LEDGER_KIND_USAGE + "'");
  // 执行行指向它依据的那次决策行;决策行自己是空串。
  ensureColumn(db, 'requests', 'parent_request_id', "TEXT NOT NULL DEFAULT ''");
  // 决策元数据 JSON;只有决策行有。
  ensureColumn(db, 'requests', 'decision', "TEXT NOT NULL DEFAULT ''");
  // 命中缓存的输入 token 数:没核对过缓存价时它按标准输入价记,
  // 但命中量要留着 —— 将来补上缓存价能重算,不用把历史账作废。
  ensureColumn(db, 'requests', 'cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0');
  // 这次用的服务档:standard / priority(优先服务按标准价的 1.5 倍计费)。
  ensureColumn(db, 'requests', 'priority_tier', "TEXT NOT NULL DEFAULT ''");
  // UID:平台侧按用户对账的凭据。客户端带来的那一跳都记在这里;
  // 没有就是空串 —— **不猜、不补**:没有就是没有。
  ensureColumn(db, 'requests', 'uid', "TEXT NOT NULL DEFAULT ''");
  // 这一行当时是按哪个售价倍率算的应收 —— 事后能核对「这行钱是怎么算出来的」。
  // 平台改了倍率之后,历史行必须还是当时那个数:倍率改的是**以后**的账。
  ensureColumn(db, 'requests', 'sale_multiplier', 'REAL NOT NULL DEFAULT 1');
  // 预扣中(冻结)的额度:老库没有这一列,补上,默认 0(没有冻结)。
  ensureColumn(db, 'accounts', 'held_usd', 'REAL NOT NULL DEFAULT 0');
  // 账号绑定的终端用户 UID:老库补空串(没绑过就是没绑过)。
  ensureColumn(db, 'accounts', 'uid', "TEXT NOT NULL DEFAULT ''");
}

/**
 * 建索引。它依赖的列不在就跳过 —— 老库的表形状未必跟现在一样。
 *
 * 少一个索引只是查询慢一点;硬建会让整个库开不了 —— 后者严重得多。
 */
function createIndexes(db: DatabaseSync): void {
  for (const idx of ROUTER_INDEXES) {
    if (!idx.columns.every((c) => hasColumn(db, idx.table, c))) continue;
    db.exec(
      'CREATE INDEX IF NOT EXISTS ' + idx.name + ' ON ' + idx.table + '(' + idx.columns.join(', ') + ')'
    );
  }
}

/**
 * 平台表的索引。
 *
 * 与账本表的索引同一套做法(按列在不在决定建不建):平台表是刚建的,
 * 列肯定在,但这段代码将来也可能被用在别人的库上 —— 列不在还硬建,
 * SQLite 直接报 "no such column",整个库就开不了了。
 */
function createPlatformIndexes(db: DatabaseSync): void {
  for (const idx of PLATFORM_INDEXES) {
    if (!idx.columns.every((c) => hasColumn(db, idx.table, c))) continue;
    db.exec(
      'CREATE INDEX IF NOT EXISTS ' + idx.name + ' ON ' + idx.table + '(' + idx.columns.join(', ') + ')'
    );
  }
}

/**
 * 打开(或新建)账本库,建表,并给老库补上后来加的列。
 *
 * 平台的三张表(策略、供应商、托管密钥)也在这里建:
 * DDL 真源在 @hermes/platform-core,平台进程打开同一个库时用的是同一份语句 ——
 * 两边各写一份 SQL,改了一边另一边就会对不上(「no such column」,或者更糟:
 * 字段悄悄错位)。
 *
 * 全部是 CREATE TABLE IF NOT EXISTS:老库自动补建,不需要迁移脚本,
 * 重复打开同一个库也不会失败。
 */
export function openRouterDb(file: string): DatabaseSync {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // 建表逐条执行:索引单独处理(要按列在不在决定建不建)。
  for (const stmt of ROUTER_TABLE_STATEMENTS) db.exec(stmt);
  for (const stmt of PLATFORM_TABLE_STATEMENTS) db.exec(stmt);
  migrate(db);
  createIndexes(db);
  createPlatformIndexes(db);
  // 登记当前库:策略与托管密钥都是「进程级读当前账本库」的口径
  // (模型池算候选时手上只有模型表,没有 db)。
  setPolicyDb(db);
  setKeyringDb(db);
  // 熔断告警的去处也是进程级登记的:熔断状态活在内存里(跨进程看不见),
  // 告警要落到账本里 —— 那是另一进程也读得到的那一半。
  setBreakerAlertSink((alert) => {
    insertBreakerAlert(db, alert);
  });
  return db;
}
