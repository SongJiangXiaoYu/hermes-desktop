/**
 * 上游熔断器(provider 级 × 调用跳)。
 *
 * 某家厂商的端点挂了,现在的行为是:决策那一跳撞一次、执行那一跳再撞一次,
 * 下一轮还是照撞 —— 没有「记住它坏了、暂时不用它」的状态。
 *
 * 熔断打开后:该厂商的模型**不进候选池**(决策层与规则兜底都选不到它)。
 * 冷却期满 → 半开 → 恢复流量,**下一个真实请求就是探针**
 * (不额外发一次探活请求 —— 那样又要花钱,而且探活本身也可能是假的成功)。
 * 探针成功 → 闭合;探针失败 → 重新打开,冷却从头再来。
 *
 * **为什么分两跳(scope)**:决策跳与执行跳是两种请求形态
 * (非流式 JSON vs 流式 SSE),而且执行跳是用户真正拿到回答的那一跳。
 * 合成一个计数会出两种错:
 *   ① 决策跳成功把执行跳的连续失败洗掉 → 坏掉的执行路径永远熔断不了
 *     (决策跳成功 → 计数清零 → 执行跳失败 → 计数又变 1,永远到不了阈值);
 *   ② 决策跳连续超时把整家拉黑 → 用户连能正常出答案的那家也用不了了。
 * 分开记,两种错都不会发生。
 *
 * 状态在进程内:重启后清零(重新试一次不亏)。
 */

import { randomUUID } from 'node:crypto';
import {
  BREAKER_COOLDOWN_MS,
  BREAKER_SCOPE_DECISION,
  BREAKER_SCOPE_EXECUTION,
  BREAKER_THRESHOLD,
  type BreakerScope
} from './constants.js';

export type BreakerState = 'closed' | 'open' | 'half_open';

/**
 * 一条熔断告警。
 *
 * **告警是跨进程可见的那一半**:熔断状态本身活在调度进程的内存里
 * (Map),平台进程看不到,重启就清零。告警行落在账本里 ——
 * 另一进程也读得到,「出事了」不再只存在于某个进程的内存中。
 *
 * 状态变化都留痕:熔断打开写一条,冷却结束恢复再写一条。
 * 只记「出事」不记「好了」,看到的人会以为那家现在还坏着。
 */
export interface BreakerAlert {
  id: string;
  scope: BreakerScope;
  provider: string;
  /** open = 熔断了;closed = 恢复了 */
  state: 'open' | 'closed';
  /** 连续失败次数(closed 那条是恢复时清零前的次数) */
  failures: number;
  /** 冷却时长(毫秒) */
  cooldownMs: number;
  /** 给人看的一句话 */
  message: string;
  createdAt: number;
}

/**
 * 告警的去处。
 *
 * 做成可注入的:熔断器是纯状态机,它不碰数据库(碰了就分不开了)。
 * 生产里接账本(见 apps/router/src/db.ts 的登记),
 * 单测里接一个收集器。
 */
export type BreakerAlertSink = (alert: BreakerAlert) => void;

export interface BreakerStatus {
  /** 哪一跳:决策跳 / 执行跳 */
  scope: BreakerScope;
  provider: string;
  state: BreakerState;
  /** 连续失败次数 */
  failures: number;
  /** 熔断打开的时刻(0 = 没打开过) */
  openedAt: number;
  /** 还要等多久才能恢复(毫秒;不在冷却期就是 0) */
  cooldownLeftMs: number;
}

interface BreakerEntry {
  /** 连续失败次数 */
  failures: number;
  /** 熔断打开的时刻;0 = 没打开过 */
  openedAt: number;
}

export class UpstreamBreakers {
  private readonly states = new Map<string, BreakerEntry>();

  constructor(
    /** 连续失败多少次就熔断 */
    private readonly threshold: number = BREAKER_THRESHOLD,
    /** 熔断后冷却多久才恢复(毫秒) */
    private readonly cooldownMs: number = BREAKER_COOLDOWN_MS,
    /**
     * 现在的时刻(毫秒)。
     *
     * 做成可注入的:冷却期是**时间**相关的行为,
     * 用真的 setTimeout 去等 30 秒会让测试既慢又不稳。
     * 注入一个假时钟,测试就能把时间「拨」到冷却期之后,
     * 断言的是同一份逻辑 —— 只是时间由测试自己控制。
     */
    private readonly now: () => number = Date.now,
    /**
     * 告警的去处(可选)。
     *
     * 不给就只管熔断、不留痕 —— 熔断器自己不该决定「告警记到哪儿」:
     * 那是部署的事(进程级登记一个去处,见 setBreakerAlertSink)。
     */
    private readonly onAlert?: BreakerAlertSink
  ) {}

  /**
   * 发一条告警。**写不进去也不能影响主流程**。
   *
   * 熔断是「保护用户」的动作,告警是「事后留痕」。
   * 留痕失败了就该记一行日志 —— 把用户的请求一起搞挂是本末倒置。
   */
  private emit(state: 'open' | 'closed', scope: BreakerScope, provider: string, failures: number): void {
    if (!this.onAlert) return;
    const label = scope === BREAKER_SCOPE_DECISION ? '决策跳' : '执行跳';
    const alert: BreakerAlert = {
      id: randomUUID(),
      scope,
      provider,
      state,
      failures,
      cooldownMs: this.cooldownMs,
      message:
        state === 'open'
          ? '上游 ' + provider + ' 的' + label + '连续失败 ' + failures + ' 次,已熔断(冷却 ' + this.cooldownMs + ' 毫秒)'
          : '上游 ' + provider + ' 的' + label + '已恢复(冷却结束,探针成功)',
      createdAt: this.now()
    };
    try {
      this.onAlert(alert);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[breaker] 熔断告警写入失败(不影响熔断本身):' + message);
    }
  }

  /** 状态表的键:跳 × 厂商。 */
  private key(scope: BreakerScope, provider: string): string {
    return scope + '|' + provider;
  }

  /**
   * 这个 provider 现在的状态。
   *
   * closed    —— 没熔断过,或者上一次成功了。
   * open      —— 熔断中,还在冷却期。
   * half_open —— 冷却期过了,恢复流量(下一个真实请求就是探针)。
   */
  state(scope: BreakerScope, provider: string): BreakerState {
    const e = this.states.get(this.key(scope, provider));
    if (!e || e.openedAt === 0) return 'closed';
    return this.now() - e.openedAt >= this.cooldownMs ? 'half_open' : 'open';
  }

  /**
   * 这个 provider 现在该不该**排除出候选池**(纯查询,不改状态)。
   *
   * 冷却中 → 排除。冷却期已过(半开)→ **不排除** ——
   * 得让下一个真实请求当探针,否则永远探不活。
   */
  isBlocked(scope: BreakerScope, provider: string): boolean {
    return this.state(scope, provider) === 'open';
  }

  /**
   * 这个 provider 现在是不是**正在冷却**(用来写「上游都在冷却中」这种文案)。
   *
   * 与 isBlocked 同一个判据 —— 冷却是有明确时间边界的;
   * 半开不算冷却(那家已经恢复,只是还没被探针证实)。
   */
  isCooling(scope: BreakerScope, provider: string): boolean {
    return this.isBlocked(scope, provider);
  }

  /**
   * 记一次成功:清零,熔断就闭合。
   *
   * 只清**这一跳**的计数 —— 决策跳成功不代表执行跳那条路是通的。
   */
  recordSuccess(scope: BreakerScope, provider: string): void {
    const e = this.states.get(this.key(scope, provider));
    if (!e) return;
    // 之前是熔断中(或半开)→ 这次成功说明它恢复了:留一条告警。
    // 从没熔断过就成功的不写 —— 没出事就不用报「好了」。
    const recovered = e.openedAt !== 0;
    const failed = e.failures;
    e.failures = 0;
    e.openedAt = 0;
    if (recovered) this.emit('closed', scope, provider, failed);
  }

  /**
   * 记一次失败。
   *
   * 只有**网络层**的失败才该记:连不上、超时、上游报 5xx。
   * 模型回了但内容不合法(解析失败)不是端点坏了 —— 记进去就成了
   * 「这家的模型不可用」,而它其实好好的。
   */
  recordFailure(scope: BreakerScope, provider: string): void {
    const key = this.key(scope, provider);
    const e = this.states.get(key) ?? { failures: 0, openedAt: 0 };
    this.states.set(key, e);
    e.failures++;
    // 从没熔断过 → 连续失败够阈值才熔断。
    if (e.openedAt === 0) {
      if (e.failures >= this.threshold) {
        e.openedAt = this.now();
        // 首次进入熔断 → 留一条告警(这一轮只留这一条)。
        this.emit('open', scope, provider, e.failures);
      }
      return;
    }
    // 冷却期已过(半开)→ 探针失败:重新打开,冷却从头再来。
    // 冷却期还在 → 只记数,不延长冷却(流量本来就进不来,延长没有意义)。
    if (this.now() - e.openedAt >= this.cooldownMs) {
      e.openedAt = this.now();
      // 重新打开 = 新的**一轮**熔断 → 再留一条告警(状态变化都留痕)。
      this.emit('open', scope, provider, e.failures);
    }
  }

  /** 现在的状态(给指标用)。 */
  status(scope: BreakerScope, provider: string): BreakerStatus {
    const e = this.states.get(this.key(scope, provider));
    if (!e || e.openedAt === 0) {
      return {
        scope,
        provider,
        state: 'closed',
        failures: e?.failures ?? 0,
        openedAt: 0,
        cooldownLeftMs: 0
      };
    }
    const left = Math.max(this.cooldownMs - (this.now() - e.openedAt), 0);
    return {
      scope,
      provider,
      state: left > 0 ? 'open' : 'half_open',
      failures: e.failures,
      openedAt: e.openedAt,
      cooldownLeftMs: left
    };
  }

  /** 所有条目(给指标用)。 */
  all(): BreakerStatus[] {
    const out: BreakerStatus[] = [];
    for (const [key, e] of this.states) {
      const sep = key.indexOf('|');
      const scope = key.slice(0, sep) as BreakerScope;
      const provider = key.slice(sep + 1);
      out.push(this.status(scope, provider));
      void e;
    }
    return out;
  }

  /** 清空(测试用)。 */
  reset(): void {
    this.states.clear();
  }
}

/**
 * 进程级的告警去处(一份)。
 *
 * 熔断是进程内的事,告警却要落到**跨进程看得见**的地方(账本)。
 * 但「落到哪儿」是部署的事,不该由熔断器自己决定 ——
 * 所以这里只留一个登记口:开账本时登记一次(见 apps/router/src/db.ts)。
 */
let alertSink: BreakerAlertSink | null = null;

/** 登记告警去处;传 null = 撤掉(测试之间要清,免得串味)。 */
export function setBreakerAlertSink(sink: BreakerAlertSink | null): void {
  alertSink = sink;
}

/**
 * 整个进程一份的熔断器。
 *
 * 放模块级而不是每次调用新建 —— 熔断的意义就在于「记住它坏了」。
 *
 * 告警去处是**调用时**才取的:登记发生在开账本时,那时这个实例早就建好了。
 */
export const breakers = new UpstreamBreakers(
  BREAKER_THRESHOLD,
  BREAKER_COOLDOWN_MS,
  Date.now,
  (alert) => {
    if (alertSink) alertSink(alert);
  }
);

/**
 * 清空熔断状态(测试用)。
 *
 * 熔断是模块级状态:上一个用例把它拉黑了,下一个用例的候选池就少一家,
 * 断言全乱。跟决策缓存一样,测试之间必须清。
 */
export function resetBreakers(): void {
  breakers.reset();
}

/** 熔断器现在管着哪些跳(给指标用)。 */
export const BREAKER_SCOPES: BreakerScope[] = [BREAKER_SCOPE_DECISION, BREAKER_SCOPE_EXECUTION];