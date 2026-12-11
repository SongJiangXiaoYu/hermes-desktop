import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticate, bearerToken } from '../../apps/router/src/auth.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import { ACCOUNT_STATUS_SUSPENDED } from '../../apps/router/src/constants.js';
import { openRouterDb } from '../../apps/router/src/db.js';

describe('调度服务鉴权', () => {
  let dir = '';
  let db = openRouterDb(':memory:');
  let token = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-auth-'));
    db = openRouterDb(join(dir, 'router.db'));
    token = createAccount(db, { label: '测试', quotaUsd: 5 }).token;
  });

  afterEach(() => {
    try { db.close(); } catch { /* 已关就算了 */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('从 Authorization 头里取 Bearer 令牌', () => {
    expect(bearerToken('Bearer abc123')).toBe('abc123');
    expect(bearerToken('bearer abc123')).toBe('abc123');
    expect(bearerToken('abc123')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
    // 令牌里带空格是畸形头,应当当场拒掉,而不是当成一个长令牌去查库
    expect(bearerToken('Bearer a b')).toBeNull();
  });

  it('缺 Authorization 头判 401', () => {
    const res = authenticate(db, undefined);
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
  });

  it('令牌不对判 401', () => {
    const res = authenticate(db, 'Bearer yy_wrong');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
  });

  it('令牌正确放行并带回账号', () => {
    const res = authenticate(db, 'Bearer ' + token);
    expect(res.ok).toBe(true);
    expect(res.account).toBeDefined();
    expect(res.account!.quota_usd).toBe(5);
  });

  it('账号被停用判 403', () => {
    const created = createAccount(db, { label: '测试', quotaUsd: 5 });
    db.prepare('UPDATE accounts SET status = ? WHERE id = ?')
      .run(ACCOUNT_STATUS_SUSPENDED, created.account.id);
    const res = authenticate(db, 'Bearer ' + created.token);
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
  });
});
