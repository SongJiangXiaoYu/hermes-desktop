/**
 * 调度服务的运行态(连通性、熔断状态)。
 *
 * 平台进程是**另一个进程**:熔断状态活在调度服务的内存里,平台看不到。
 * 硬造一个「没在冷却」就是撒谎 —— 所以这里的口径是:
 *   - 连得上 → 读它暴露出来的运行态端点;
 *   - 连不上 / 端点没有 → 明确说「未接入」,不填数字。
 */

export interface RouterBreaker {
  scope: string;
  provider: string;
  state: string;
  failures: number;
  cooldownLeftMs: number;
}

export interface RouterLive {
  /** 调度服务连不连得上 */
  connected: boolean;
  baseUrl: string;
  /** 说清楚这一次的结论(连不上就是原因,不是空白) */
  note: string;
  breakers: RouterBreaker[];
  /** 调度服务在用的模型数 */
  models: number;
  /**
   * 调度服务那边**真的配了密钥**的厂商。
   *
   * 为什么要有这一项:平台与调度服务是两个进程,各有各的环境变量。
   * 自建部署时上游 key 在调度服务的 env 里,平台这边读不到 ——
   * 只看自己的 env 会得出「这一家没有密钥」的**错误结论**,
   * 而它明明在正常跑。以调度服务报的为准,才是事实。
   */
  keyedProviders: string[];
  checkedAt: number;
}

/** 调度服务地址。默认 127.0.0.1:8787(apps/router 的默认端口)。 */
export function routerBaseUrl(): string {
  const raw = (process.env['YUEYA_ROUTER_URL'] ?? '').trim();
  if (raw === '') return 'http://127.0.0.1:8787';
  return raw.replace(/\/+$/, '');
}

const PROBE_TIMEOUT_MS = 2500;

async function getJson(url: string, headers?: Record<string, string>): Promise<
  { ok: true; body: Record<string, unknown>; status: number } | { ok: false; error: string; status: number }
> {
  try {
    const res = await fetch(url, {
      headers: headers ?? {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // 不是 JSON 也算数:HTTP 状态码本身就是结论。
    }
    if (!res.ok) {
      return { ok: false, error: 'HTTP ' + res.status + ' ' + text.slice(0, 160), status: res.status };
    }
    return { ok: true, body, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      status: 0
    };
  }
}

/** 读一个字符串数组;不是数组就当没有 —— 读不到就说没有,不猜。 */
function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v) => typeof v === 'string');
}

function toBreakers(value: unknown): RouterBreaker[] {
  if (!Array.isArray(value)) return [];
  const out: RouterBreaker[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    out.push({
      scope: String(rec['scope'] ?? ''),
      provider: String(rec['provider'] ?? ''),
      state: String(rec['state'] ?? 'closed'),
      failures: Number(rec['failures'] ?? 0),
      cooldownLeftMs: Number(rec['cooldownLeftMs'] ?? rec['cooldown_left_ms'] ?? 0)
    });
  }
  return out;
}

/**
 * 探调度服务:连通性 + 熔断状态。
 *
 * 熔断状态优先读 /v1/platform/live(运行态端点);没有就退回 /v1/metrics
 * (需要 YUEYA_ROUTER_TOKEN)。两条路都走不通就说「未接入」。
 */
export async function fetchRouterLive(baseUrl: string = routerBaseUrl()): Promise<RouterLive> {
  const health = await getJson(baseUrl + '/v1/health');
  if (!health.ok) {
    return {
      connected: false,
      baseUrl,
      note: '调度服务连不上(' + baseUrl + '):' + health.error,
      breakers: [],
      models: 0,
      keyedProviders: [],
      checkedAt: Date.now()
    };
  }
  const modelsRaw = health.body['models'];
  const models = Array.isArray(modelsRaw) ? modelsRaw.length : 0;

  // 运行态端点要**运营令牌**(YUEYA_ROUTER_TOKEN),不是账号令牌 ——
  // 它是给平台进程用的凭据。没配这个环境变量时,端点不存在,
  // 这里自然退回 /v1/metrics,再退不到就如实说「未接入」。
  const routerToken = (process.env['YUEYA_ROUTER_TOKEN'] ?? '').trim();
  const live = await getJson(
    baseUrl + '/v1/platform/live',
    routerToken !== '' ? { authorization: 'Bearer ' + routerToken } : undefined
  );
  if (live.ok) {
    return {
      connected: true,
      baseUrl,
      note: '调度服务在线',
      breakers: toBreakers(live.body['breakers']),
      models,
      keyedProviders: toStringList(live.body['keyedProviders']),
      checkedAt: Date.now()
    };
  }

  const token = (process.env['YUEYA_ROUTER_TOKEN'] ?? '').trim();
  if (token !== '') {
    const metrics = await getJson(baseUrl + '/v1/metrics', { authorization: 'Bearer ' + token });
    if (metrics.ok) {
      return {
        connected: true,
        baseUrl,
        note: '调度服务在线(熔断状态取自 /v1/metrics)',
        breakers: toBreakers(metrics.body['upstream_breakers']),
        models,
        keyedProviders: [],
        checkedAt: Date.now()
      };
    }
  }

  return {
    connected: true,
    baseUrl,
    note: '调度服务在线,但没有暴露运行态端点,熔断状态未接入',
    breakers: [],
    models,
    keyedProviders: [],
    checkedAt: Date.now()
  };
}
