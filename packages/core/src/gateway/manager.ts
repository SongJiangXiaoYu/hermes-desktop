import type { DatabaseSync } from 'node:sqlite';
import type { EventBus } from '../server/events.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { FileCredentialStore } from '../credentials/store.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { AgentRunner } from '../agent/runner.js';
import type { SettingsStore } from '../config/settings.js';
import type { ApprovalManager } from '../agent/approvals.js';
import { createSession } from '../server/routes.js';
import { appendMessage } from '../db/database.js';
import { getGatewaySession, upsertGatewaySession, listGatewaySessions } from './store.js';
import type { GatewayAdapter, GatewayApprovalRequest } from './types.js';

export interface GatewayManagerDeps {
  db: DatabaseSync;
  bus: EventBus;
  providers: ProviderRegistry;
  credentials: FileCredentialStore;
  runner: AgentRunner;
  tools: ToolRegistry;
  approvals: ApprovalManager;
  /** 应用设置:网关用默认 provider / 模型,跟桌面端保持一致 */
  settings?: SettingsStore;
}

export interface GatewayConfig {
  /** 远程审批(网关侧批准 ask 档)默认关闭 */
  remoteApproval: boolean;
  /** 允许远程批准的平台用户 id 白名单 */
  allowlist: string[];
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  chatId: string;
  userId: string;
}

/** 给 Promise 加超时:一个适配器卡住不能拖死整轮轮询 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时(' + ms + 'ms)')), ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/**
 * 网关管理器(规格 §3.7 / §6.6)。
 *
 * 收发闭环:Telegram 消息 → 映射到同一个会话 → Agent 处理 → 结果回推 Telegram。
 * 审批路由:网关来源的任务,ask 档默认自动拒绝;开启远程审批后按用户白名单放行;
 * dangerous 档任何情况下都不在网关侧批准。
 */
export class GatewayManager {
  private readonly adapters = new Map<string, GatewayAdapter>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private config: GatewayConfig = { remoteApproval: false, allowlist: [] };
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  /** 轮询是否正在进行 */
  private polling = false;

  constructor(private readonly deps: GatewayManagerDeps) {}

  register(adapter: GatewayAdapter): void {
    const old = this.adapters.get(adapter.id);
    this.adapters.set(adapter.id, adapter);
    if (old && old !== adapter) this.dispose(old);
  }

  /** 注销某个平台(凭据被清掉时把它从轮询里摘掉) */
  unregister(id: string): void {
    const old = this.adapters.get(id);
    this.adapters.delete(id);
    if (old) this.dispose(old);
  }

  /**
   * 关掉适配器持有的常驻资源。
   *
   * 飞书长连接是常驻 WS:换凭据时旧适配器被顶掉,连接还挂着 ——
   * 不主动断开的话,旧连接会继续把消息塞进没人读的队列。
   */
  private dispose(adapter: GatewayAdapter): void {
    const closable = adapter as unknown as { close?: () => Promise<void> | void };
    if (typeof closable.close !== 'function') return;
    try {
      void closable.close();
    } catch {
      // 断开失败不影响主流程
    }
  }

  list(): GatewayAdapter[] {
    return [...this.adapters.values()];
  }

  getConfig(): GatewayConfig {
    return { ...this.config, allowlist: [...this.config.allowlist] };
  }

  setConfig(cfg: Partial<GatewayConfig>): GatewayConfig {
    this.config = {
      remoteApproval: cfg.remoteApproval ?? this.config.remoteApproval,
      allowlist: cfg.allowlist ? [...cfg.allowlist] : this.config.allowlist
    };
    return this.getConfig();
  }

  /** 网关会话(平台 chat → 桌面会话) */
  sessions() {
    return listGatewaySessions(this.deps.db);
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // 不接住的话,一次 rejection 就会终止整个 Core 进程
      void this.pollOnce().catch(() => { /* 单次轮询失败不影响下一轮 */ });
    }, intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** 轮询一次所有适配器;处理到任何事件返回 true */
  async pollOnce(): Promise<boolean> {
    // 上一轮没跑完就别再起一轮:长轮询(Telegram 25s)必然重叠,
    // 两个请求会取到同一批 update,消息被重复投递或丢失。
    if (this.polling) return false;
    this.polling = true;
    let handled = false;
    try {
      for (const adapter of this.adapters.values()) {
        if (!adapter.isConfigured()) continue;
        try {
          // 每个适配器都有超时:一个卡住不能拖死其它平台
          const ev = await withTimeout(adapter.receiveEvent(), 30_000);
          if (!ev) continue;
          handled = true;
          if (ev.kind === 'message') {
            // 不阻塞轮询:消息处理可能一路等到远程审批回调,
            // 若在这里 await,回调就永远轮询不到(死锁)。
            // 但必须接住 rejection,否则进程会被未处理的拒绝打死。
            void this.handleMessage(adapter, ev.message).catch(() => { /* 忽略 */ });
          } else {
            await this.handleCallback(adapter, ev);
          }
        } catch {
          // 单个平台出错不影响其它平台
        }
      }
    } finally {
      this.polling = false;
    }
    return handled;
  }

  /** 网关侧远程审批:推卡片给用户,等回调 */
  async requestApproval(input: GatewayApprovalRequest): Promise<boolean> {
    const adapter = this.adapters.get(input.platform);
    if (!adapter) return false;
    try {
      await adapter.sendMessage({
        chatId: input.chatId,
        text: '需要你批准一次操作:\n' + input.summary + '\n\n理由:' + input.reason,
        buttons: [
          { text: '批准一次', data: 'ap:' + input.approvalId + ':approve' },
          { text: '拒绝', data: 'ap:' + input.approvalId + ':reject' }
        ]
      });
    } catch {
      return false;
    }

    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(input.approvalId)) resolve(false);
      }, 5 * 60_000);
      if (typeof timer.unref === 'function') timer.unref();
      this.pendingApprovals.set(input.approvalId, {
        resolve: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
        chatId: input.chatId,
        userId: input.userId
      });
    });
  }

  private async handleMessage(
    adapter: GatewayAdapter,
    message: { id: string; chatId: string; userId: string; userName?: string; text: string; platform: string }
  ): Promise<void> {
    // 入站消息同样校验白名单 —— 之前只在远程审批(handleCallback)里查,
    // 结果任何能给 bot 发消息的人都会建会话并触发 Agent 跑 safe 档工具。
    // 配了白名单就强制执行;没配(空)则维持原有的"任何人都能触发"行为。
    if (this.config.allowlist.length > 0 && !this.config.allowlist.includes(message.userId)) {
      try {
        await adapter.sendMessage({
          chatId: message.chatId,
          text: '你的账号不在白名单里,无法使用这个助手。'
        });
      } catch { /* 回复失败就算了,关键是不继续往下跑 */ }
      return;
    }
    const chatKey = adapter.id + ':' + message.chatId;
    let mapping = getGatewaySession(this.deps.db, chatKey);
    if (!mapping) {
      const session = createSession(this.deps.db, {
        title: adapter.label + ' · ' + (message.userName ?? message.userId)
      });
      mapping = upsertGatewaySession(
        this.deps.db, chatKey, session.id, adapter.id, message.chatId
      );
    }

    // 用户消息落库:Agent 的上下文来自会话历史,不落库它就看不到用户在问什么
    const row = this.deps.db.prepare(
      'SELECT count(*) AS c FROM messages WHERE session_id = ?'
    ).get(mapping.sessionId) as { c: number };
    appendMessage(this.deps.db, {
      sessionId: mapping.sessionId,
      seq: row.c + 1,
      role: 'user',
      content: message.text
    });

    // 收集这一轮的助手输出
    let reply = '';
    const off = this.deps.bus.subscribe((envelope) => {
      const ev = envelope.event;
      if (ev.kind === 'text_delta' && ev.sessionId === mapping.sessionId) {
        reply += ev.delta;
      }
    });

    // 网关要用用户在设置里选的 provider / 模型,而不是写死 minimax
    const settings = this.deps.settings?.get();
    const providerId = settings?.defaultProvider ?? 'minimax';
    const apiKey = this.deps.credentials.get(providerId) ?? '';
    const model = settings?.defaultModel ?? 'MiniMax-M3.1-Flash';
    try {
      if (!apiKey) {
        throw new Error('还没配置 ' + providerId + ' 的 API Key,请先在桌面端设置里填');
      }
      await this.deps.runner.run({
        sessionId: mapping.sessionId,
        primary: {
          id: providerId,
          apiKey,
          model
        },
        gatewayContext: {
          platform: adapter.id,
          chatId: message.chatId,
          userId: message.userId,
          remoteApproval: this.config.remoteApproval,
          allowlist: this.config.allowlist
        }
      });
    } catch (err) {
      // 跑挂了也要回一句,别让用户干等(以前这里是空 catch,用户那边一片沉默)
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[gateway] 处理消息失败:' + msg);
      try {
        await adapter.sendMessage({
          chatId: message.chatId,
          text: '处理失败:' + msg.slice(0, 300)
        });
      } catch {
        // 回不去就算了
      }
    } finally {
      off();
    }

    if (!reply.trim()) return;
    try {
      await adapter.sendMessage({ chatId: message.chatId, text: reply.trim() });
    } catch {
      // 推不出去就算了,下一轮继续
    }
  }

  private async handleCallback(
    adapter: GatewayAdapter,
    cb: { id: string; userId: string; userName?: string; data: string; chatId: string }
  ): Promise<void> {
    const m = /^ap:([^:]+):(approve|reject)$/.exec(cb.data);
    if (!m) return;
    const approvalId = m[1]!;
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return;

    // 白名单校验:只有名单内的 user id 的批准有效
    if (!this.config.allowlist.includes(cb.userId)) {
      this.pendingApprovals.delete(approvalId);
      pending.resolve(false);
      try {
        await adapter.sendMessage({
          chatId: pending.chatId,
          text: '你的账号不在远程批准白名单里,这条审批没有生效。'
        });
      } catch {
        // 忽略
      }
      return;
    }

    this.pendingApprovals.delete(approvalId);
    pending.resolve(m[2] === 'approve');
  }
}
