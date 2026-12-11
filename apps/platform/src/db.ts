import type { DatabaseSync } from 'node:sqlite';
import { openRouterDb } from '../../router/src/db.js';
import { PLATFORM_INDEXES, PLATFORM_TABLE_STATEMENTS } from '@hermes/platform-core';

/**
 * 打开平台账本。
 *
 * 账本是**唯一真源**:平台进程与调度服务进程打开的是同一个 SQLite 文件。
 * 账本那三张表(accounts / requests / ledger)的建表语句在 apps/router/src/db.ts,
 * 这里直接复用它的 openRouterDb —— 不另写一份 SQL,不然两边列名会悄悄错位。
 *
 * 平台自己的三张表(platform_policy / platform_provider / provider_keys)
 * 的 DDL 真源在 packages/platform-core/src/schema.ts,这里用它的
 * PLATFORM_TABLE_STATEMENTS 幂等建表(CREATE TABLE IF NOT EXISTS),
 * 老库会自动补建,不需要迁移脚本。
 */
/** 能进 SQL 的标量(node:sqlite 的 run 只收这些)。 */
export type SqlValue = string | number | bigint | null;

export function openPlatformDb(file: string): DatabaseSync {
  const db = openRouterDb(file);
  // 与调度服务并发写时的兜底:WAL 下读写不互斥,写会等锁。
  db.exec('PRAGMA busy_timeout = 5000');
  for (const stmt of PLATFORM_TABLE_STATEMENTS) db.exec(stmt);
  for (const idx of PLATFORM_INDEXES) {
    db.exec(
      'CREATE INDEX IF NOT EXISTS ' + idx.name + ' ON ' + idx.table + '(' + idx.columns.join(', ') + ')'
    );
  }
  return db;
}
