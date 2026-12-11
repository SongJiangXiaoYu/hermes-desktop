import { describe, expect, it } from 'vitest';
import { AuthGuard } from '@hermes/core/server/auth';
import { generateToken } from '@hermes/core/util/token';

describe('AuthGuard', () => {
  const guard = new AuthGuard(generateToken());

  it('生成 256 位熵的 token(64 位十六进制)', () => {
    const t = generateToken();
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(generateToken()).not.toBe(t);
  });

  it('无 Authorization 头 → 401', () => {
    const r = guard.checkHttp({});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(401);
  });

  it('错误 token → 401', () => {
    const r = guard.checkHttp({ authorization: 'Bearer deadbeef' });
    expect(r.ok).toBe(false);
  });

  it('正确 token → 通过', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    expect(g.checkHttp({ authorization: 'Bearer ' + token }).ok).toBe(true);
  });

  it('非 Bearer 方案 → 401', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    expect(g.checkHttp({ authorization: 'Basic ' + token }).ok).toBe(false);
  });

  it('token 用时间安全比较:前缀/后缀都不通过', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    expect(g.checkHttp({ authorization: 'Bearer ' + token.slice(0, 63) }).ok).toBe(false);
    expect(g.checkHttp({ authorization: 'Bearer ' + token + 'x' }).ok).toBe(false);
  });

  it('Origin 白名单:仅允许 file:// devtools:// app://', () => {
    expect(guard.isAllowedOrigin('file://')).toBe(true);
    expect(guard.isAllowedOrigin('devtools://devtools')).toBe(true);
    expect(guard.isAllowedOrigin('app://hermes')).toBe(true);
    expect(guard.isAllowedOrigin('https://evil.example.com')).toBe(false);
    expect(guard.isAllowedOrigin('http://localhost:8080')).toBe(false);
    expect(guard.isAllowedOrigin(undefined)).toBe(false);
  });

  it('WS 握手:无 token 拒绝', () => {
    const r = guard.checkWs({ origin: 'app://hermes' }, new URL('ws://127.0.0.1:1234/'));
    expect(r.ok).toBe(false);
  });

  it('WS 握手:查询参数 token 正确且 Origin 合法则通过', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    const r = g.checkWs({ origin: 'app://hermes' }, new URL('ws://127.0.0.1:1234/?token=' + token));
    expect(r.ok).toBe(true);
  });

  it('WS 握手:Authorization 头也可用', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    const r = g.checkWs(
      { authorization: 'Bearer ' + token, origin: 'file://' },
      new URL('ws://127.0.0.1:1234/')
    );
    expect(r.ok).toBe(true);
  });

  it('WS 握手:恶意 Origin 拒绝', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    const r = g.checkWs(
      { origin: 'https://evil.example.com', authorization: 'Bearer ' + token },
      new URL('ws://127.0.0.1:1234/')
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(403);
  });

  it('WS 握手:无 Origin 一律拒绝(防止无 Origin 的裸连)', () => {
    const token = generateToken();
    const g = new AuthGuard(token);
    const r = g.checkWs({ authorization: 'Bearer ' + token }, new URL('ws://127.0.0.1:1234/'));
    expect(r.ok).toBe(false);
  });
});