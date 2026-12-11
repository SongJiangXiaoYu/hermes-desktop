import { safeEqual } from '../util/token.js';

const ALLOWED_ORIGIN_PREFIXES = ['file://', 'devtools://', 'app://'];

export type AuthResult = { ok: true } | { ok: false; status: number; reason: string };

/**
 * 本地服务鉴权。对应设计规格 v0.2 §6.4。
 * - HTTP:要求 Authorization: Bearer <token>
 * - WS  :接受 Authorization 头或 ?token= 查询参数,且 Origin 必须在白名单内
 */
export class AuthGuard {
  constructor(private readonly token: string) {}

  isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return false;
    return ALLOWED_ORIGIN_PREFIXES.some((p) => origin.startsWith(p));
  }

  checkHttp(headers: Record<string, string | string[] | undefined>): AuthResult {
    const raw = headers['authorization'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return { ok: false, status: 401, reason: 'missing authorization' };
    if (!value.startsWith('Bearer ')) {
      return { ok: false, status: 401, reason: 'invalid authorization scheme' };
    }
    const provided = value.slice('Bearer '.length).trim();
    if (!safeEqual(provided, this.token)) {
      return { ok: false, status: 401, reason: 'invalid token' };
    }
    return { ok: true };
  }

  checkWs(
    headers: Record<string, string | string[] | undefined>,
    url: URL
  ): AuthResult {
    const raw = headers['authorization'];
    const headerValue = Array.isArray(raw) ? raw[0] : raw;
    let provided = '';
    if (headerValue && headerValue.startsWith('Bearer ')) {
      provided = headerValue.slice('Bearer '.length).trim();
    } else {
      provided = url.searchParams.get('token') ?? '';
    }
    if (!provided) return { ok: false, status: 401, reason: 'missing token' };
    if (!safeEqual(provided, this.token)) {
      return { ok: false, status: 401, reason: 'invalid token' };
    }
    const origin = Array.isArray(headers['origin']) ? headers['origin'][0] : headers['origin'];
    if (!this.isAllowedOrigin(origin)) {
      return { ok: false, status: 403, reason: 'origin not allowed' };
    }
    return { ok: true };
  }
}
