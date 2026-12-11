/**
 * 平台策略仓储 —— 调度服务读**同一份 SQLite** 里的 platform_policy / platform_provider。
 *
 * 为什么策略不靠 HTTP 拉:平台与调度服务是两个进程,共用同一份账本库
 * (WAL 下读写不互斥)。策略落库、调度服务读同一张表 —— 中间没有服务、
 * 没有消息队列,也就没有「平台说改好了、调度服务还不知道」的第二份状态。
 *
 * **没有策略行 = 默认行为**(上架、倍率 1.0、灰度 100%)。
 * 策略表为空时,调度服务的行为与平台上线前**逐字节一致** ——
 * 这是首版最重要的安全性质:平台不跑、或平台还没建表,都不能改变任何人的账。
 * 所以这一层读不到任何东西时一律走 defaultPolicy,绝不用「猜一个」的值。
 *
 * 为什么有缓存:每个请求都查一次库没有必要,而平台改策略是低频操作。
 * 2 秒 TTL 是折中 —— 改完最多等 2 秒生效(用户感知不到),
 * 高并发下却不用每次请求都打一次 SQLite。
 *
 * 口径只有一份:倍率与灰度的判定都用 @hermes/platform-core 里的
 * saleAmountOf / grayAllows,这里**不重写** —— 两边各判一次迟早对不上。
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MAX_CONCURRENCY,
  defaultPolicy,
  grayAllows,
  PLATFORM_POLICY_TABLE,
  PLATFORM_PROVIDER_TABLE,
  type PlatformPolicyRow,
  type ProviderPolicyRow
} from '@hermes/platform-core';

/**
 * 策略缓存的存活时间(毫秒)。
 *
 * 2 秒:平台改完策略最多等 2 秒就生效(控制台写「已下发」),
 * 又不至于让每个请求都去查一次库。
 *
 * 想要立刻生效(控制台改完就断言的那种)用 refreshPolicies() 强制重读。
 */
export const POLICY_CACHE_TTL_MS = 2000;

/** 一份策略快照:模型级策略 + 供应商级策略,以及它是何时读出来的。 */
interface PolicySnapshot {
  policies: Map<string, PlatformPolicyRow>;
  providers: Map<string, ProviderPolicyRow>;
  fetchedAt: number;
}

/**
 * 当前生效的账本库。
 *
 * 为什么要有这个「当前库」:模型池(apps/router/src/models.ts)在算候选、
 * 在算灰度的时候手上只有模型表,没有 db —— 而策略住在账本库里。
 * openRouterDb 打开库时登记它,这里是唯一一处「进程正在用哪个库」的登记点。
 *
 * 记账那条路(db 是显式参数)不走这里 —— 显式传进来的库永远比「当前库」准。
 */
let activeDb: DatabaseSync | null = null;

/**
 * 每个库一份快照。
 *
 * 用 WeakMap 不用一个全局 Map:同一个进程里可能同时开着多个库
 * (测试里一个文件一个库,桌面端也可能开临时库),按库分开才不会串。
 * WeakMap 还有个好处:库关了、没人引用了,快照跟着一起回收,不会泄漏。
 */
const snapshots = new WeakMap<DatabaseSync, PolicySnapshot>();

/** 空快照:没有库、或表还不存在时用它 —— 语义就是「默认行为」。 */
const EMPTY_SNAPSHOT: PolicySnapshot = {
  policies: new Map(),
  providers: new Map(),
  fetchedAt: 0
};

/**
 * 登记当前库。openRouterDb 在建完表之后调它。
 *
 * 传 null = 断开(进程里没有账本了)—— 之后所有读策略的地方都走默认行为。
 */
export function setPolicyDb(db: DatabaseSync | null): void {
  activeDb = db;
}

/** 当前登记的库(没登记就是 null)。 */
export function activePolicyDb(): DatabaseSync | null {
  return activeDb;
}

/**
 * 读一份快照:缓存没过期就用缓存,过期了重新读库。
 *
 * 没给库就用当前登记的那个 —— 没有当前库就返回空快照(默认行为)。
 */
function snapshotOf(db: DatabaseSync | null | undefined): PolicySnapshot {
  const target = db ?? activeDb;
  if (!target) return EMPTY_SNAPSHOT;
  const cached = snapshots.get(target);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < POLICY_CACHE_TTL_MS) return cached;
  const fresh = loadSnapshot(target);
  snapshots.set(target, fresh);
  return fresh;
}

/**
 * 从库里读全量策略。
 *
 * 读全量而不是按模型逐条查:策略表是几十行的量级,一次读进来
 * 比每次请求查一次库便宜得多,而且快照是原子的 —— 不会出现
 * 「读到一半平台改了,一半旧一半新」的状态。
 *
 * 表还不存在时(不是本进程建的库)当成没有策略:老库没有平台表不等于
 * 「所有模型都下架」—— 那会让调度服务直接停摆。
 */
function loadSnapshot(db: DatabaseSync): PolicySnapshot {
  const policies = new Map<string, PlatformPolicyRow>();
  const providers = new Map<string, ProviderPolicyRow>();
  try {
    const rows = db
      .prepare(
        'SELECT model_id, listed, sale_multiplier, gray_percent, note, updated_at FROM ' +
          PLATFORM_POLICY_TABLE
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const modelId = String(row['model_id'] ?? '');
      if (modelId === '') continue;
      policies.set(modelId, {
        model_id: modelId,
        listed: Number(row['listed'] ?? 1),
        sale_multiplier: Number(row['sale_multiplier'] ?? 1),
        gray_percent: Number(row['gray_percent'] ?? 100),
        note: String(row['note'] ?? ''),
        updated_at: Number(row['updated_at'] ?? 0)
      });
    }
  } catch {
    // 表还没有 → 当成没有策略(默认行为)。不抛:调度服务不能因为
    // 平台那三张表没建就起不来。
  }
  try {
    const rows = db
      .prepare('SELECT provider, max_concurrency, updated_at FROM ' + PLATFORM_PROVIDER_TABLE)
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const provider = String(row['provider'] ?? '');
      if (provider === '') continue;
      providers.set(provider, {
        provider,
        max_concurrency: Number(row['max_concurrency'] ?? DEFAULT_MAX_CONCURRENCY),
        updated_at: Number(row['updated_at'] ?? 0)
      });
    }
  } catch {
    // 同上:没有供应商策略表 = 全部用默认值(不限并发)。
  }
  return { policies, providers, fetchedAt: Date.now() };
}

/**
 * 这个模型的平台策略。
 *
 * **没有策略行就返回默认策略**(上架、倍率 1、灰度 100%)——
 * 这就是「策略表为空时行为与今天一致」的实现方式:默认策略与今天的行为等价,
 * 不是靠「没有策略就特判」。
 *
 * db 可以显式传(记账那条路有明确的库);不传就用当前登记的库。
 */
export function getPolicy(modelId: string, db?: DatabaseSync | null): PlatformPolicyRow {
  const row = snapshotOf(db).policies.get(modelId);
  return row ?? defaultPolicy(modelId);
}

/**
 * 这个供应商的平台策略(并发限流池)。
 *
 * 没有策略行 = 不限并发(max_concurrency = 0)。
 */
export function getProviderPolicy(
  provider: string,
  db?: DatabaseSync | null
): ProviderPolicyRow {
  const row = snapshotOf(db).providers.get(provider);
  return (
    row ?? {
      provider,
      max_concurrency: DEFAULT_MAX_CONCURRENCY,
      updated_at: 0
    }
  );
}

/**
 * 平台当前下发的全部策略行。
 *
 * 只列**真的存在的行**:没下发过的模型不在里面 —— 列出来会让人以为
 * 「平台管着它」,而实际上它走的是默认行为。
 */
export function listPolicies(db?: DatabaseSync | null): PlatformPolicyRow[] {
  return [...snapshotOf(db).policies.values()].sort((a, b) =>
    a.model_id.localeCompare(b.model_id)
  );
}

/**
 * 强制重读策略,绕过 TTL 缓存。
 *
 * 谁用:平台刚写完策略想立刻确认生效时,以及测试(不能靠 sleep 等 2 秒)。
 *
 * 没有传库就用当前登记的那个。
 */
export function refreshPolicies(db?: DatabaseSync | null): void {
  const target = db ?? activeDb;
  if (!target) return;
  snapshots.delete(target);
  snapshotOf(target);
}

/**
 * 这个模型在平台上架吗。
 *
 * listed = 0 就是下架。没有策略行 = 上架(默认行为)。
 *
 * 判据只用 listed 这一列 —— 不看别的:上架就是上架,
 * 「倍率是 1.2 所以算不算下架」不是这里要回答的问题。
 */
export function isPolicyListed(modelId: string, db?: DatabaseSync | null): boolean {
  return getPolicy(modelId, db).listed !== 0;
}

/**
 * 这个账号能不能用这个模型(灰度判定)。
 *
 * **没有账号 id 就不做判定**(返回 true):没有账号就没有分桶对象,
 * 而模型目录、模型池这些入口本来就没有账号上下文 ——
 * 在那里按灰度过滤会把整个池子清空,那是错的方向。
 *
 * 有账号 id 时用 platform-core 的 grayAllows:同一个账号每一次都落在
 * 同一个桶里,灰度才可对照(今天命中新模型的账号,明天也命中)。
 */
export function grayAllowsFor(
  modelId: string,
  accountId: string,
  db?: DatabaseSync | null
): boolean {
  if (!accountId) return true;
  return grayAllows(getPolicy(modelId, db).gray_percent, accountId);
}
