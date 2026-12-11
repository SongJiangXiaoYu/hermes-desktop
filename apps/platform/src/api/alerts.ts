import type { DatabaseSync } from 'node:sqlite';
import { BREAKER_ALERT_TABLE } from '../../../router/src/db.js';

/**
 * 熔断告警(只读)。
 *
 * **告警是跨进程可见的那一半**:熔断状态本身活在调度服务的内存里
 * (进程内 Map,重启清零),平台进程看不到 —— 只能轮询 /v1/platform/live
 * 看当前快照。告警行落在账本里,这里是它的读取口:
 * 「什么时候、哪家、哪一跳出的事」能查得到。
 *
 * 只读:告警是留痕,不是开关 —— 没有「删告警」「改告警」这类接口。
 * 留痕能被人改掉就不再是留痕了。
 */

/** 告警视图。 */
export interface PlatformAlertView {
  id: string;
  /** 哪一跳:决策跳 / 执行跳 */
  scope: string;
  provider: string;
  /** open = 熔断了;closed = 恢复了 */
  state: string;
  /** 连续失败次数 */
  failures: number;
  /** 冷却时长(毫秒) */
  cooldownMs: number;
  /** 给人看的一句话 */
  message: string;
  createdAt: number;
}

/**
 * 最近的告警(新的在前)。
 *
 * limit 有上下限:默认 100,最多 500 —— 告警是给人看的,
 * 一次拉几千条既没人看得完,也会把控制台拖慢。
 */
export function listAlerts(
  db: DatabaseSync,
  opts: { limit?: number } = {}
): PlatformAlertView[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const rows = db
    .prepare(
      'SELECT id, scope, provider, state, failures, cooldown_ms, message, created_at' +
        ' FROM ' + BREAKER_ALERT_TABLE +
        ' ORDER BY created_at DESC, rowid DESC LIMIT ?'
    )
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row['id'] ?? ''),
    scope: String(row['scope'] ?? ''),
    provider: String(row['provider'] ?? ''),
    state: String(row['state'] ?? ''),
    failures: Number(row['failures'] ?? 0),
    cooldownMs: Number(row['cooldown_ms'] ?? 0),
    message: String(row['message'] ?? ''),
    createdAt: Number(row['created_at'] ?? 0)
  }));
}
