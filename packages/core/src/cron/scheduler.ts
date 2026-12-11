import type { DatabaseSync } from 'node:sqlite';
import type { EventBus } from '../server/events.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { FileCredentialStore } from '../credentials/store.js';
import type { PushManager } from '../push/channels.js';
import { parseCron, nextRunAfter, type CronSpec } from './expression.js';
import { listCronTasks, markCronRun, type CronTask } from './store.js';

export interface CronRunResult {
  taskId: string;
  name: string;
  ok: boolean;
  summary: string;
  durationMs: number;
}

export interface CronSchedulerDeps {
  db: DatabaseSync;
  bus: EventBus;
  providers: ProviderRegistry;
  credentials: FileCredentialStore;
  push: PushManager;
}

/**
 * 定时调度器:每 tick 扫一遍任务表,到期的执行并按所选通道推送。
 * 触发时间由「上次运行时间(或创建时间)+ cron 表达式」推出来,
 * 所以进程重启也不会漏触发或重复触发。
 */
export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 上一轮是否还在执行 */
  private running = false;

  constructor(private readonly deps: CronSchedulerDeps) {}

  start(intervalMs = 20_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // 同上:tick 抛错不能连累整个 Core 进程
      void this.tick().catch(() => { /* 单次 tick 失败不影响下一轮 */ });
    }, intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** 检查到期任务并执行,返回本次触发的结果 */
  async tick(now: Date = new Date()): Promise<CronRunResult[]> {
    // 上一轮还没跑完就别再进:LLM 调用常要 20~60 秒,超过默认的 20 秒间隔,
    // 两次 tick 会读到同一个 last_run_at,把同一次触发执行两遍(重复烧额度 + 重复推送)
    if (this.running) return [];
    this.running = true;
    try {
      return await this.tickOnce(now);
    } finally {
      this.running = false;
    }
  }

  private async tickOnce(now: Date): Promise<CronRunResult[]> {
    const fired: CronRunResult[] = [];
    const tasks = listCronTasks(this.deps.db).filter((t) => t.enabled);

    for (const task of tasks) {
      let spec: CronSpec;
      try {
        spec = parseCron(task.expression);
      } catch {
        continue; // 表达式非法:跳过,不改状态,等用户改
      }

      let next: Date;
      try {
        next = nextRunAfter(spec, new Date(task.lastRunAt ?? task.createdAt));
      } catch {
        continue;
      }
      if (next.getTime() > now.getTime()) continue;

      const result = await this.execute(task);
      markCronRun(this.deps.db, task.id, {
        at: now.getTime(),
        ok: result.ok,
        summary: result.summary
      });
      fired.push(result);

      this.deps.bus.publish({
        kind: 'cron_fired',
        taskId: task.id,
        name: task.name,
        ok: result.ok,
        summary: result.summary
      });
      await this.deps.push.push(task.channel, {
        title: task.name,
        body: result.summary,
        taskId: task.id
      });
    }

    return fired;
  }

  /** 立即执行一次(不等触发时间) */
  async runNow(task: CronTask): Promise<CronRunResult> {
    const result = await this.execute(task);
    markCronRun(this.deps.db, task.id, {
      at: Date.now(),
      ok: result.ok,
      summary: result.summary
    });
    this.deps.bus.publish({
      kind: 'cron_fired',
      taskId: task.id,
      name: task.name,
      ok: result.ok,
      summary: result.summary
    });
    await this.deps.push.push(task.channel, {
      title: task.name,
      body: result.summary,
      taskId: task.id
    });
    return result;
  }

  private async execute(task: CronTask): Promise<CronRunResult> {
    const started = Date.now();
    const apiKey = this.deps.credentials.get(task.provider);
    if (!apiKey) {
      return {
        taskId: task.id,
        name: task.name,
        ok: false,
        summary: '未配置 ' + task.provider + ' 的 API Key,请先到设置里填写',
        durationMs: Date.now() - started
      };
    }
    try {
      const adapter = this.deps.providers.get(task.provider, {
        id: task.provider,
        apiKey,
        model: task.model || undefined
      });
      let text = '';
      for await (const ev of adapter.stream({
        model: task.model || 'MiniMax-M3.1-Flash',
        messages: [{ role: 'user', content: task.prompt }],
        maxTokens: 1024
      })) {
        if (ev.kind === 'text_delta') text += ev.text;
        else if (ev.kind === 'error') throw new Error(ev.message);
      }
      return {
        taskId: task.id,
        name: task.name,
        ok: true,
        summary: text.trim().slice(0, 300) || '(无输出)',
        durationMs: Date.now() - started
      };
    } catch (err) {
      return {
        taskId: task.id,
        name: task.name,
        ok: false,
        summary: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started
      };
    }
  }
}
