import type {
  PlatformAccountView,
  PlatformLedgerRow,
  PlatformMetricsView,
  PlatformModelView,
  PlatformOverview,
  PlatformProviderView
} from '@hermes/platform-core';

/**
 * 控制台与平台 API 的唯一通道。
 *
 * 令牌存在 localStorage,每次请求带 Authorization: Bearer。
 * 401 一律当成「令牌不对/没配」处理:把令牌清掉并把原因原样带出去,
 * 不静默重试,也不假装还在加载。
 */

export const TOKEN_STORAGE_KEY = 'yueya.platform.token';

/** 按天的一行(看板画趋势用)。服务端在 PlatformMetricsView 之外附带的扩展。 */
export interface DayPoint {
  day: string;
  requests: number;
  errors: number;
  decisions: number;
  fallbacks: number;
  costUsd: number;
  billedUsd: number;
  marginUsd: number;
  errorRate: number;
  degradeRate: number;
  p50: number;
  p95: number;
  /**
   * 这一天里「没核对过官网单价」的请求数。
   *
   * 它们的成本是 0 —— 那个 0 的意思是「不按价算」,不是「免费」。
   */
  unpricedRequests: number;
}

export interface MetricsPayload extends PlatformMetricsView {
  series: DayPoint[];
}

export interface HealthPayload {
  service: string;
  version: string;
  db: string;
  ledger: { accounts: number; requests: number; ledgerRows: number };
  keyring: { source: string; secretConfigured: boolean };
  router: {
    connected: boolean;
    baseUrl: string;
    note: string;
    models: number;
    breakers: Array<{
      scope: string;
      provider: string;
      state: string;
      failures: number;
      cooldownLeftMs: number;
    }>;
  };
}

export interface CreatedAccountPayload {
  account: PlatformAccountView;
  token: string;
  tokenShownOnce: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function readToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function currentToken(): string {
  return readToken();
}

export function saveToken(token: string): void {
  try {
    if (token === '') localStorage.removeItem(TOKEN_STORAGE_KEY);
    else localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    /* 存不下就算了,本次会话仍然有效 */
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const token = readToken();
  if (token !== '') headers['authorization'] = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (err) {
    throw new ApiError('连不上平台服务:' + (err instanceof Error ? err.message : String(err)), 0);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  const envelope = parsed as { ok?: boolean; data?: T; error?: string } | null;
  if (!res.ok || (envelope && envelope.ok === false)) {
    const message =
      envelope && typeof envelope.error === 'string' && envelope.error !== ''
        ? envelope.error
        : 'HTTP ' + res.status + (text === '' ? '' : ' · ' + text.slice(0, 160));
    if (res.status === 401) saveToken('');
    throw new ApiError(message, res.status);
  }
  return (envelope?.data ?? null) as T;
}

export const api = {
  health: (): Promise<HealthPayload> => request<HealthPayload>('GET', '/api/v1/health'),
  overview: (): Promise<PlatformOverview> => request<PlatformOverview>('GET', '/api/v1/overview'),
  models: (): Promise<PlatformModelView[]> => request<PlatformModelView[]>('GET', '/api/v1/models'),
  patchModel: (id: string, patch: Record<string, unknown>): Promise<PlatformModelView> =>
    request<PlatformModelView>('PATCH', '/api/v1/models/' + encodeURIComponent(id), patch),
  providers: (): Promise<PlatformProviderView[]> =>
    request<PlatformProviderView[]>('GET', '/api/v1/providers'),
  setKey: (provider: string, key: string): Promise<{ provider: string; masked: string }> =>
    request<{ provider: string; masked: string }>(
      'PUT',
      '/api/v1/providers/' + encodeURIComponent(provider) + '/key',
      { key }
    ),
  deleteKey: (provider: string): Promise<{ provider: string; deleted: boolean }> =>
    request<{ provider: string; deleted: boolean }>(
      'DELETE',
      '/api/v1/providers/' + encodeURIComponent(provider) + '/key'
    ),
  probeHealth: (
    provider: string
  ): Promise<{
    provider: string;
    status: 'unknown' | 'ok' | 'fail';
    checkedAt: number;
    latencyMs: number;
    message: string;
  }> =>
    request('POST', '/api/v1/providers/' + encodeURIComponent(provider) + '/health'),
  accounts: (): Promise<PlatformAccountView[]> => request<PlatformAccountView[]>('GET', '/api/v1/accounts'),
  createAccount: (label: string, quotaUsd: number): Promise<CreatedAccountPayload> =>
    request<CreatedAccountPayload>('POST', '/api/v1/accounts', { label, quota_usd: quotaUsd }),
  patchAccount: (
    id: string,
    patch: Record<string, unknown>
  ): Promise<PlatformAccountView> =>
    request<PlatformAccountView>('PATCH', '/api/v1/accounts/' + encodeURIComponent(id), patch),
  rotateToken: (id: string): Promise<CreatedAccountPayload> =>
    request<CreatedAccountPayload>('POST', '/api/v1/accounts/' + encodeURIComponent(id) + '/token'),
  ledger: (params: { accountId?: string; kind?: string; limit?: number }): Promise<PlatformLedgerRow[]> => {
    const q = new URLSearchParams();
    if (params.accountId) q.set('accountId', params.accountId);
    if (params.kind) q.set('kind', params.kind);
    if (params.limit !== undefined) q.set('limit', String(params.limit));
    const suffix = q.toString();
    return request<PlatformLedgerRow[]>('GET', '/api/v1/ledger' + (suffix ? '?' + suffix : ''));
  },
  metrics: (hours: number): Promise<MetricsPayload> =>
    request<MetricsPayload>('GET', '/api/v1/metrics?hours=' + String(hours))
};
