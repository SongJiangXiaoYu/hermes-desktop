/**
 * 推送通道(规格 §5.2):定时任务与子代理完成后的推送目标,三选一,可在任务级覆盖。
 *
 * 默认走「托盘角标」—— 不依赖 GUI 常驻,Core 作为后台守护进程可独立工作。
 */

import type { EventBus } from '../server/events.js';

export type PushChannel = 'tray' | 'desktop' | 'gateway';

export interface PushMessage {
  title: string;
  body: string;
  taskId?: string;
}

export interface PushAdapter {
  id: PushChannel;
  label: string;
  /** 当前是否可用(如网关未配置) */
  available(): boolean;
  send(msg: PushMessage): Promise<void>;
}

export class PushManager {
  static readonly DEFAULT_CHANNEL: PushChannel = 'tray';

  private readonly adapters = new Map<PushChannel, PushAdapter>();

  register(adapter: PushAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  list(): PushAdapter[] {
    return [...this.adapters.values()];
  }

  get(id: PushChannel): PushAdapter | undefined {
    return this.adapters.get(id);
  }

  /** 推送;通道不可用或失败都返回 false,不影响主流程 */
  async push(id: PushChannel, msg: PushMessage): Promise<boolean> {
    const adapter = this.adapters.get(id);
    if (!adapter) return false;
    try {
      if (!adapter.available()) return false;
      await adapter.send(msg);
      return true;
    } catch {
      return false;
    }
  }
}

/** 托盘角标 + 状态栏:Core 内置,不需要 GUI 常驻 */
export function createTrayAdapter(bus: EventBus): PushAdapter {
  let pending = 0;
  return {
    id: 'tray',
    label: '托盘角标',
    available: () => true,
    async send(msg) {
      pending++;
      bus.publish({ kind: 'tray_badge', count: pending });
      bus.publish({ kind: 'tray_push', title: msg.title, body: msg.body, taskId: msg.taskId });
    }
  };
}

/** 桌面通知:由 Electron 主进程弹 Windows 系统通知(需要 GUI 常驻) */
export function createDesktopAdapter(bus: EventBus): PushAdapter {
  return {
    id: 'desktop',
    label: '桌面通知',
    available: () => true,
    async send(msg) {
      bus.publish({ kind: 'desktop_notify', title: msg.title, body: msg.body, taskId: msg.taskId });
    }
  };
}

/** 网关通道:M6 接入 Telegram / 飞书等 */
export function createGatewayAdapter(bus: EventBus): PushAdapter {
  return {
    id: 'gateway',
    label: '网关通道',
    available: () => false,
    async send(msg) {
      bus.publish({ kind: 'gateway_push', title: msg.title, body: msg.body, taskId: msg.taskId });
    }
  };
}
