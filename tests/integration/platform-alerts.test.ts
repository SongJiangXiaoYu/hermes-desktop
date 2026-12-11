import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startPlatform, type PlatformServer } from '../../apps/platform/src/server.js';
import { insertBreakerAlert, openRouterDb } from '../../apps/router/src/db.js';
import { breakers } from '../../apps/router/src/breaker.js';
import { BREAKER_SCOPE_EXECUTION } from '../../apps/router/src/constants.js';

/**
 * 平台服务通过 keyring-bridge 引用 '@hermes/router-keyring' ——
 * 那是**构建期**的别名(esbuild/rollup 里决定它指向路由侧还是本地实现),
 * 跑测试时没有这个别名。这里给它一个空实现:
 * 本用例只查告警端点,不碰托管密钥。
 */
vi.mock('@hermes/router-keyring', () => ({
  // 适配层只问这几个函数在不在(在 = 用路由侧那份实现,不在 = 用本地那份)。
  maskKey: (plain: string) => plain.slice(0, 4) + '***',
  upsertManagedKey: () => ({}),
  deleteManagedKey: () => false,
  loadManagedKeys: () => new Map()
}));

/**
 * 熔断告警的平台侧可见性。
 *
 * 熔断状态本身是**进程内**的:平台进程看不到调度进程内存里的那个 Map。
 * 告警行是唯一跨进程可见的那一半 —— 所以这个端点只能给「发生过什么」,
 * 不能给「现在熔断了没有」(那个仍然是进程内的快照,走 /v1/platform/live)。
 *
 * 端点是只读的:告警是留痕,不是开关 —— 没有「删告警」「改告警」这类接口。
 * 鉴权沿用平台管理令牌(YUEYA_PLATFORM_TOKEN),信封沿用 {ok,data}/{ok,error}。
 */

const TOKEN = 'platform-alerts-test-token';

describe('平台侧:熔断告警列表', () => {
  let dir = '';
  let platform: PlatformServer;
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-platform-alerts-'));
    process.env.YUEYA_PLATFORM_TOKEN = TOKEN;
    platform = await startPlatform({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + platform.port;

    // 告警用**调度服务那一侧**的写法落库:
    // 读写两边字段名对不上是最难查的一类 bug(列悄悄错位,值看着还挺像)。
    insertBreakerAlert(platform.db, {
      id: 'alert-1',
      scope: BREAKER_SCOPE_EXECUTION,
      provider: 'minimax',
      state: 'open',
      failures: 2,
      cooldownMs: 30_000,
      message: '上游 minimax 的执行跳连续失败 2 次,已熔断',
      createdAt: 1_000
    });
    insertBreakerAlert(platform.db, {
      id: 'alert-2',
      scope: BREAKER_SCOPE_EXECUTION,
      provider: 'minimax',
      state: 'closed',
      failures: 2,
      cooldownMs: 30_000,
      message: '上游 minimax 的执行跳已恢复',
      createdAt: 2_000
    });
  });

  afterAll(async () => {
    delete process.env.YUEYA_PLATFORM_TOKEN;
    await platform?.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 收不掉就算了
    }
  });

  it('带着管理令牌能读到告警(最近的在前)', async () => {
    const res = await fetch(base + '/api/v1/alerts', {
      headers: { authorization: 'Bearer ' + TOKEN }
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: Array<{
        id: string;
        scope: string;
        provider: string;
        state: string;
        failures: number;
        cooldownMs: number;
        message: string;
        createdAt: number;
      }>;
    };
    expect(body.ok).toBe(true);
    expect(body.data).toHaveLength(2);
    // 最近的在前:先看到「恢复」,再看到「熔断」
    expect(body.data[0]!.id).toBe('alert-2');
    expect(body.data[0]!.state).toBe('closed');
    expect(body.data[1]!.id).toBe('alert-1');
    expect(body.data[1]!.state).toBe('open');
    expect(body.data[1]!.provider).toBe('minimax');
    expect(body.data[1]!.scope).toBe(BREAKER_SCOPE_EXECUTION);
    expect(body.data[1]!.failures).toBe(2);
    expect(body.data[1]!.cooldownMs).toBe(30_000);
    expect(body.data[1]!.createdAt).toBe(1_000);
    expect(body.data[1]!.message).toContain('minimax');
  });

  it('limit 生效(别一次把几千条告警拉走)', async () => {
    const res = await fetch(base + '/api/v1/alerts?limit=1', {
      headers: { authorization: 'Bearer ' + TOKEN }
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: unknown[] };
    expect(body.data).toHaveLength(1);
  });

  it('没有令牌 → 401(告警是运营信息,不是公开数据)', async () => {
    const res = await fetch(base + '/api/v1/alerts');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).not.toBe('');
  });

  it('令牌不对 → 401', async () => {
    // 头里的值必须是 Latin-1(中文进不了 HTTP 头) —— 这里用错的 ASCII 令牌。
    const res = await fetch(base + '/api/v1/alerts', {
      headers: { authorization: 'Bearer wrong-token' }
    });
    expect(res.status).toBe(401);
  });

  it('不是 GET → 405(只读端点)', async () => {
    const res = await fetch(base + '/api/v1/alerts', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN }
    });
    expect(res.status).toBe(405);
  });
});

/**
 * 调度侧的生产接线:熔断打开 → 账本里落一条告警。
 *
 * 前面的用例都是「手动往库里塞一条告警」—— 那只证了读的那一半。
 * 这一条证的是**接线**:开账本时登记去处(apps/router/src/db.ts),
 * 模块级熔断器走那个去处,于是熔断一开,行就落进账本 ——
 * 另一个进程也读得到(熔断状态本身仍然是进程内的)。
 */
describe('调度侧:熔断打开 → 账本里落一条告警', () => {
  it('走进程级登记的去处,不用手动往库里塞', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-breaker-alert-write-'));
    const file = join(dir, 'router.db');
    try {
      const db = openRouterDb(file);
      // 开库时已经把去处登记成「写进这个库」了(生产里就是这个接线)。
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
      breakers.recordFailure(BREAKER_SCOPE_EXECUTION, 'minimax');
      const rows = db
        .prepare('SELECT scope, provider, state, failures, message FROM breaker_alert')
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(String(rows[0]!['provider'])).toBe('minimax');
      expect(String(rows[0]!['state'])).toBe('open');
      expect(String(rows[0]!['scope'])).toBe(BREAKER_SCOPE_EXECUTION);
      expect(Number(rows[0]!['failures'])).toBe(2);
      expect(String(rows[0]!['message'])).toContain('minimax');
      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 收不掉就算了
      }
    }
  });
});

describe('老库也能补出告警表', () => {
  it('先建一个没有告警表的旧库,打开后自动补建', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-breaker-alert-migrate-'));
    const file = join(dir, 'old.db');
    try {
      // 造一个「上一版」的库:有账本表,没有告警表。
      const old = new DatabaseSync(file);
      old.exec('CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY)');
      old.close();

      const db = openRouterDb(file);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(tables).toContain('breaker_alert');
      // 索引也要在:告警表是按时间倒着读的,没索引就得全表扫。
      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(indexes.some((n) => n.includes('breaker_alert'))).toBe(true);
      db.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 收不掉就算了
      }
    }
  });
});
