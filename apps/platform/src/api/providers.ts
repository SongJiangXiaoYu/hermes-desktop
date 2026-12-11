import type { DatabaseSync } from 'node:sqlite';
import type { PlatformBreakerView, PlatformProviderView } from '@hermes/platform-core';
import { ROUTER_MODELS, upstreamKey } from '../../../router/src/models.js';
import { loadPolicies, loadProviderConcurrency } from '../policy.js';
import { loadManagedKeyViews, maskKey, readManagedKey } from '../keyring-bridge.js';
import type { RouterLive } from '../live.js';

/**
 * 供应商视图:密钥状态、掩码、模型数、并发上限、熔断状态、健康状态。
 *
 * 密钥来源有两条(托管优先、环境变量兜底):
 *   managed = 平台托管(密文落库,明文永不回显)
 *   env     = 来自环境变量(自建部署的用法)
 *   none    = 没有密钥 —— 这一家现在调不通
 */

/** 目录里出现过的所有供应商(按目录顺序)。 */
export function providerIds(): string[] {
  const out: string[] = [];
  for (const m of ROUTER_MODELS) {
    if (!out.includes(m.provider)) out.push(m.provider);
  }
  return out;
}

export function listProviders(db: DatabaseSync, live: RouterLive): PlatformProviderView[] {
  const policies = loadPolicies(db);
  const managed = loadManagedKeyViews(db);
  const concurrency = loadProviderConcurrency(db);
  return providerIds().map((provider) => {
    const models = ROUTER_MODELS.filter((m) => m.provider === provider);
    const enabled = models.filter((m) => m.enabled);
    const listedModels = enabled.filter((m) => {
      const policy = policies.get(m.id);
      return policy === undefined || policy.listed === 1;
    });
    const managedKey = managed.get(provider);
    const envKey = upstreamKey(provider);
    // 「这家现在调得通吗」要以**调度服务**的视角为准。
    //
    // 为什么不能只看平台自己的环境变量:平台与调度服务是两个进程,
    // 各有各的环境 —— 自建部署时 key 在调度服务的 env 里,平台这边根本没有,
    // 于是界面会说「没有密钥」,而这一家明明在正常跑。
    //
    // 所以顺序是:平台托管的密钥 > 调度服务报的「已配密钥」> 平台自己的 env。
    // 调度服务报不出来时(连不上)才退回平台 env —— 那时至少不是编的。
    const keyedByRouter = live.keyedProviders.includes(provider);
    const keyStatus: PlatformProviderView['keyStatus'] = managedKey
      ? 'managed'
      : keyedByRouter || envKey !== ''
        ? 'env'
        : 'none';
    const breakers: PlatformBreakerView[] = live.breakers
      .filter((b) => b.provider === provider)
      .map((b) => ({
        scope: b.scope,
        provider: b.provider,
        state: b.state,
        failures: b.failures,
        cooldownLeftMs: b.cooldownLeftMs
      }));
    return {
      provider,
      keyStatus,
      // 掩码只给**平台托管**的那把:调度服务 env 里的明文平台看不见,
      // 就不能编一个掩码出来 —— 显示「—」才是实话。
      masked: managedKey ? managedKey.masked : '',
      models: models.length,
      listedModels: listedModels.length,
      concurrencyLimit: concurrency.get(provider) ?? 0,
      breakers,
      health: { status: 'unknown', checkedAt: 0, latencyMs: 0, message: '' }
    };
  });
}

/** 某家供应商的 baseUrl(取它第一个模型的端点)。 */
export function providerBaseUrl(provider: string): string {
  const spec = ROUTER_MODELS.find((m) => m.provider === provider);
  if (!spec) return '';
  const global = (process.env['YUEYA_UPSTREAM_BASE_URL'] ?? '').trim();
  if (global !== '') return global.replace(/\/+$/, '');
  const per = (process.env['YUEYA_UPSTREAM_BASE_URL_' + provider.toUpperCase()] ?? '').trim();
  if (per !== '') return per.replace(/\/+$/, '');
  return spec.baseUrl.replace(/\/+$/, '');
}

/**
 * 健康探针:GET {baseUrl}/models —— 列模型不消耗 token。
 *
 * **探不通就说探不通**:失败时返回 fail + 原因 + 延迟,绝不伪造一个 ok。
 */
export async function probeProviderHealth(
  db: DatabaseSync,
  provider: string
): Promise<PlatformProviderView['health']> {
  const baseUrl = providerBaseUrl(provider);
  if (baseUrl === '') {
    return {
      status: 'fail',
      checkedAt: Date.now(),
      latencyMs: 0,
      message: '这个供应商没有可用的上游端点'
    };
  }
  const key = readManagedKey(db, provider) ?? upstreamKey(provider);
  if (!key) {
    return {
      status: 'fail',
      checkedAt: Date.now(),
      latencyMs: 0,
      message: '没有可用密钥(托管与环境变量都没有),探针发不出去'
    };
  }
  const url = baseUrl + '/models';
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: { authorization: 'Bearer ' + key, 'x-api-key': key },
      signal: AbortSignal.timeout(5000)
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (res.ok) {
      return {
        status: 'ok',
        checkedAt: Date.now(),
        latencyMs,
        message: 'HTTP ' + res.status + ' · 模型列表可读 · ' + url
      };
    }
    return {
      status: 'fail',
      checkedAt: Date.now(),
      latencyMs,
      message: 'HTTP ' + res.status + ' · ' + text.slice(0, 200)
    };
  } catch (err) {
    return {
      status: 'fail',
      checkedAt: Date.now(),
      latencyMs: Date.now() - started,
      message: '探针失败:' + (err instanceof Error ? err.message : String(err))
    };
  }
}
