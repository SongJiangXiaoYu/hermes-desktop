import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { PushChannel } from '../push/channels.js';

export interface CronTask {
  id: string;
  name: string;
  /** 5 段 cron 表达式 */
  expression: string;
  /** 触发后交给模型的提示 */
  prompt: string;
  provider: string;
  model: string;
  channel: PushChannel;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  lastStatus: string;
  lastSummary: string;
  runCount: number;
}

interface CronRow {
  id: string;
  name: string;
  expression: string;
  prompt: string;
  provider: string;
  model: string;
  channel: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_run_at: number | null;
  last_status: string;
  last_summary: string;
  run_count: number;
}

function toTask(r: CronRow): CronTask {
  return {
    id: r.id,
    name: r.name,
    expression: r.expression,
    prompt: r.prompt,
    provider: r.provider,
    model: r.model,
    channel: (r.channel as PushChannel) ?? 'tray',
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastRunAt: r.last_run_at ?? undefined,
    lastStatus: r.last_status,
    lastSummary: r.last_summary,
    runCount: r.run_count
  };
}

export function listCronTasks(db: DatabaseSync): CronTask[] {
  const rows = db.prepare('SELECT * FROM cron_tasks ORDER BY created_at DESC').all() as unknown as CronRow[];
  return rows.map(toTask);
}

export function getCronTask(db: DatabaseSync, id: string): CronTask | undefined {
  const row = db.prepare('SELECT * FROM cron_tasks WHERE id = ?').get(id) as CronRow | undefined;
  return row ? toTask(row) : undefined;
}

export function createCronTask(
  db: DatabaseSync,
  input: {
    name: string;
    expression: string;
    prompt: string;
    provider?: string;
    model?: string;
    channel?: PushChannel;
    enabled?: boolean;
  }
): CronTask {
  const now = Date.now();
  const id = randomUUID();
  db.prepare(
    'INSERT INTO cron_tasks(id, name, expression, prompt, provider, model, channel, enabled,' +
    ' created_at, updated_at, last_status, last_summary, run_count)' +
    ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id, input.name, input.expression, input.prompt,
    input.provider ?? 'minimax', input.model ?? '',
    input.channel ?? 'tray', input.enabled === false ? 0 : 1,
    now, now, '', '', 0
  );
  return getCronTask(db, id)!;
}

export function updateCronTask(
  db: DatabaseSync,
  id: string,
  patch: Partial<{
    name: string; expression: string; prompt: string;
    provider: string; model: string; channel: PushChannel; enabled: boolean;
  }>
): CronTask | undefined {
  const cur = getCronTask(db, id);
  if (!cur) return undefined;
  const next = { ...cur, ...patch };
  db.prepare(
    'UPDATE cron_tasks SET name = ?, expression = ?, prompt = ?, provider = ?, model = ?,' +
    ' channel = ?, enabled = ?, updated_at = ? WHERE id = ?'
  ).run(
    next.name, next.expression, next.prompt, next.provider, next.model,
    next.channel, next.enabled ? 1 : 0, Date.now(), id
  );
  return getCronTask(db, id);
}

export function deleteCronTask(db: DatabaseSync, id: string): boolean {
  const info = db.prepare('DELETE FROM cron_tasks WHERE id = ?').run(id);
  return Number(info.changes) > 0;
}

/** 记录一次执行结果 */
export function markCronRun(
  db: DatabaseSync,
  id: string,
  info: { at: number; ok: boolean; summary: string }
): void {
  db.prepare(
    'UPDATE cron_tasks SET last_run_at = ?, last_status = ?, last_summary = ?,' +
    ' run_count = run_count + 1, updated_at = ? WHERE id = ?'
  ).run(info.at, info.ok ? 'ok' : 'error', info.summary.slice(0, 500), Date.now(), id);
}
