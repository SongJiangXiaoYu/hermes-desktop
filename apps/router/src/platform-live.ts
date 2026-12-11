/**
 * 调度服务的**运行态** —— 平台进程要看它跨进程拿不到的东西。
 *
 * 为什么需要这个端点:熔断状态活在**调度服务的内存里**
 * (apps/router/src/breaker.ts 的模块级单例),平台是另一个进程,看不见。
 * 而「这一家现在在不在冷却」是运营必须知道的:它决定了要不要换家、
 * 要不要加备用 key —— 没有它,平台只能显示「未接入」或者更糟:假装没熔断。
 *
 * 这里只给**只读**的运行态:熔断状态、各厂商的存活情况、模型数。
 * 任何会改状态的都不在这里 —— 那是平台写策略表的活(见 policy.ts)。
 *
 * 鉴权:平台用 YUEYA_ROUTER_TOKEN 调它。没配这个环境变量时,
 * **这个端点不存在**(404)—— 运行态是运营信息,不该裸奔在局域网里。
 */
import { breakers, BREAKER_SCOPES } from './breaker.js';
import { configuredProviders, keyedProviders, coolingProviders } from './models.js';
import { ROUTER_MODELS } from './models.js';

/**
 * 这个端点要不要开。
 *
 * 判据是**环境变量在不在**,不是别的:本地桌面端内嵌的调度服务没有这个变量,
 * 所以那个进程里这个端点不存在 —— 桌面端那份只对自己开放。
 */
export function platformLiveEnabled(): boolean {
  return (process.env['YUEYA_ROUTER_TOKEN'] ?? '').trim() !== '';
}

/**
 * 运行态的形状。
 *
 * breakers 是数组而不是按厂商索引的对象:决策跳与执行跳是**两套**熔断
 * (同一家厂商可能决策跳通、执行跳断),按厂商索引会把两条信息压成一条。
 */
export interface PlatformLiveState {
  breakers: Array<{
    scope: string;
    provider: string;
    state: string;
    failures: number;
    cooldownLeftMs: number;
  }>;
  /** 配了密钥的厂商 */
  keyedProviders: string[];
  /** 配了密钥但型号全停用的厂商 —— 与「没配密钥」是两回事 */
  configuredProviders: string[];
  /** 正在冷却的厂商(按跳分) */
  cooling: { decision: string[]; execution: string[] };
  /** 当前在池子里的模型数 */
  modelCount: number;
}

/** 读一份运行态快照。 */
export function readPlatformLive(): PlatformLiveState {
  return {
    breakers: breakers.all().map((b) => ({
      scope: b.scope,
      provider: b.provider,
      state: b.state,
      failures: b.failures,
      cooldownLeftMs: b.cooldownLeftMs
    })),
    keyedProviders: keyedProviders(),
    configuredProviders: configuredProviders(),
    cooling: {
      decision: coolingProviders(BREAKER_SCOPES[0] ?? 'decision'),
      execution: coolingProviders(BREAKER_SCOPES[1] ?? 'execution')
    },
    modelCount: ROUTER_MODELS.filter((m) => m.enabled).length
  };
}
