import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saleAmountOf } from '@hermes/platform-core';
import { costOf } from '../../../packages/router-core/src/pricing.js';
import { ROUTER_MODELS } from '../../router/src/models.js';
import { openPlatformDb } from '../src/db.js';
import { upsertPolicy } from '../src/policy.js';

/**
 * 种子数据。
 *
 * 这一份数据的唯一要求:**它得像是真的**。
 * 金额全部由「真实成本价 × 售价倍率」算出来(用 platform-core 的 saleAmountOf
 * 与 router-core 的 costOf),不是手写的随机数 —— 手写的数字会让看板上的
 * 成本/应收/毛利三列对不上,那样的种子比没有种子更坏。
 *
 * 幂等:固定账户 id 前缀,每次跑先把上一轮这个 seed 造的东西清干净再重建。
 */

const SEED_PREFIX = 'seed-acct-';

interface SeedAccount {
  id: string;
  label: string;
  quotaUsd: number;
  status: 'active' | 'suspended';
  /** 这个账户跑多少条明细 */
  requests: number;
  /** 随机数种子(固定 → 数据分布可复现) */
  seed: number;
}

const SEED_ACCOUNTS: SeedAccount[] = [
  { id: SEED_PREFIX + '01', label: '家庭版 · 阿岚', quotaUsd: 120, status: 'active', requests: 96, seed: 20261101 },
  { id: SEED_PREFIX + '02', label: '工作室 · 白泽', quotaUsd: 300, status: 'active', requests: 118, seed: 20261102 },
  { id: SEED_PREFIX + '03', label: '试点 · 校园客服', quotaUsd: 50, status: 'suspended', requests: 41, seed: 20261103 },
  { id: SEED_PREFIX + '04', label: '企业版 · 星舟', quotaUsd: 800, status: 'active', requests: 137, seed: 20261104 },
  { id: SEED_PREFIX + '05', label: '试用 · 新用户', quotaUsd: 20, status: 'active', requests: 27, seed: 20261105 }
];

/**
 * 平台策略(种子)。
 *
 * 至少要有:一个模型倍率 1.6、一个模型下架、一个模型灰度 50%,其余走默认。
 * 倍率同时参与下面金额的计算 —— 策略表与账本必须自洽。
 */
interface SeedPolicy {
  modelId: string;
  listed: boolean;
  saleMultiplier: number;
  grayPercent: number;
  note: string;
}

const SEED_POLICIES: SeedPolicy[] = [
  {
    modelId: 'minimax-m3',
    listed: true,
    saleMultiplier: 1.6,
    grayPercent: 100,
    note: '旗舰档按 1.6 倍率售卖(成本 ¥2.10/¥8.40,应收按倍率折算)'
  },
  {
    modelId: 'glm-5.3',
    listed: false,
    saleMultiplier: 1,
    grayPercent: 100,
    note: '已下架:上游稳定性不达标,恢复前不进候选池'
  },
  {
    modelId: 'claude-sonnet-5-5',
    listed: true,
    saleMultiplier: 1,
    grayPercent: 50,
    note: '灰度 50%:按账号稳定分桶放量'
  }
];

const POLICY_MULTIPLIER = new Map<string, number>(
  SEED_POLICIES.map((p) => [p.modelId, p.saleMultiplier])
);

/** 线性同余随机数:固定种子 → 每次跑出来的分布一样,便于对照。 */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  const index = Math.min(items.length - 1, Math.floor(rand() * items.length));
  return items[index]!;
}

const ERROR_MESSAGES = [
  '上游超时:决策跳 3s 未返回,已退回规则选型',
  '上游返回 429(限流),已重试一次仍失败',
  '连接被拒绝:端点未响应(熔断计数 +1)',
  '上游返回 502,响应体为空',
  '流式响应中断,已丢弃本轮结果'
];

/** 判据模型(便宜、快):决策那一跳用它。 */
const DECISION_MODELS = ['minimax-m31-flash', 'deepseek-flash', 'qwen-flash'];
/** 验收模型:balanced 档,便宜够用。 */
const VERIFY_MODELS = ['qwen-plus', 'glm-5.3-flash', 'kimi-k3'];
/** 执行模型:覆盖不同档位与厂商。 */
const EXECUTION_MODELS = [
  'minimax-m31-flash',
  'minimax-m3',
  'deepseek-flash',
  'deepseek-v4-pro',
  'kimi-k3',
  'kimi-k3.1-pro',
  'qwen-flash',
  'qwen-plus',
  'qwen3.8-max',
  'glm-4.7-flash',
  'glm-5.3-flash',
  'glm-5.3',
  'claude-haiku-5-5',
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'gpt-5-mini'
];

function specById(id: string) {
  return ROUTER_MODELS.find((m) => m.id === id) ?? null;
}

/** 账本默认路径:调度服务用的那一份。 */
function defaultDbFile(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const beside = resolve(moduleDir, '../../router/data/router.db');
  if (existsSync(beside)) return beside;
  return resolve(process.cwd(), 'apps/router/data/router.db');
}

function argDb(): string {
  const idx = process.argv.indexOf('--db');
  if (idx >= 0) {
    const value = process.argv[idx + 1];
    if (value && !value.startsWith('--')) return resolve(process.cwd(), value);
  }
  return defaultDbFile();
}

interface SeedSummary {
  accounts: number;
  requests: number;
  ledgerRows: number;
  errors: number;
  decisions: number;
  verifications: number;
  cacheHits: number;
  priorityRows: number;
  billedUsd: number;
  costUsd: number;
}

function seedAccount(
  db: ReturnType<typeof openPlatformDb>,
  account: SeedAccount
): { requests: number; ledgerRows: number; billedUsd: number; costUsd: number; extra: SeedSummary } {
  const rand = makeRandom(account.seed);
  const now = Date.now();
  const dayMs = 86_400_000;
  const summary: SeedSummary = {
    accounts: 0,
    requests: 0,
    ledgerRows: 0,
    errors: 0,
    decisions: 0,
    verifications: 0,
    cacheHits: 0,
    priorityRows: 0,
    billedUsd: 0,
    costUsd: 0
  };

  const insertRequest = db.prepare(
    'INSERT INTO requests(id,account_id,task_id,uid,role,tier,provider,model,input_tokens,' +
      'output_tokens,cost_usd,latency_ms,usage_estimated,status,error,kind,' +
      'parent_request_id,decision,cache_read_tokens,priority_tier,created_at)' +
      ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  );
  const insertLedger = db.prepare(
    'INSERT INTO ledger(account_id,request_id,kind,amount_usd,note,created_at) VALUES(?,?,?,?,?,?)'
  );

  let billedUsd = 0;
  let costUsd = 0;
  let requestCount = 0;
  let ledgerCount = 0;

  for (let i = 0; i < account.requests; i++) {
    const roll = rand();
    const isDecision = roll < 0.16;
    const isVerification = !isDecision && roll < 0.24;
    const modelId = isDecision
      ? pick(rand, DECISION_MODELS)
      : isVerification
        ? pick(rand, VERIFY_MODELS)
        : pick(rand, EXECUTION_MODELS);
    const spec = specById(modelId);
    if (!spec) continue;

    // 输入量:多数是短任务,少量长上下文(触发长上下文分档)。
    const longContext = rand() < 0.08;
    const inputTokens = longContext
      ? 520_000 + Math.floor(rand() * 300_000)
      : 400 + Math.floor(rand() * 18_000);
    const outputTokens = 80 + Math.floor(rand() * 2400);
    const cacheReadTokens =
      spec.cacheReadIn !== undefined && rand() < 0.3
        ? Math.floor(inputTokens * (0.2 + rand() * 0.5))
        : 0;
    const priority = spec.priorityMultiplier !== undefined && rand() < 0.22;

    const kind = isDecision ? 'decision' : isVerification ? 'verification' : 'usage';
    const tier = isDecision ? 'fast' : isVerification ? 'judge' : spec.tier;
    const role = isVerification ? 'judge' : tier === 'batch' ? 'batch' : 'commander';

    // 成本:router-core 的 costOf —— 唯一真源(长上下文分档、缓存价、优先服务倍率都在里面)。
    const cost = costOf(spec, {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      priority
    });
    // 应收:成本 × 售价倍率(platform-core 的 saleAmountOf)。
    const multiplier = POLICY_MULTIPLIER.get(modelId) ?? 1;
    const billed = saleAmountOf(cost, multiplier);

    // 决策记录:AI 判的 / 规则兜底的 / 命中缓存的。
    let decision = '';
    if (isDecision) {
      const source = rand() < 0.68 ? 'ai' : 'rule_fallback';
      const cached = source === 'ai' && rand() < 0.18;
      const difficulty = pick(rand, ['easy', 'normal', 'hard']);
      decision = JSON.stringify({
        source,
        difficulty,
        cached,
        reason: cached ? '同样的任务,答案已经判过' : '按难度选档',
        confidence: source === 'ai' ? 0.62 + rand() * 0.35 : 0,
        preferredModel: modelId,
        promptVersion: 'v1',
        ...(source === 'rule_fallback'
          ? { fallbackReason: pick(rand, ['ai_timeout', 'ai_unreachable', 'no_key']) }
          : {})
      });
      summary.decisions++;
    }

    const failed = !isDecision && rand() < 0.065;
    const error = failed ? pick(rand, ERROR_MESSAGES) : '';
    const status = failed ? 'error' : 'ok';
    const latencyMs =
      isDecision
        ? 180 + Math.floor(rand() * 2600)
        : tier === 'flagship'
          ? 1400 + Math.floor(rand() * 9000)
          : 320 + Math.floor(rand() * 3200);

    const uid = 'uid-' + account.id.slice(-2) + '-' + String(i % 6 + 1).padStart(2, '0');
    const taskId = 'task-' + account.id.slice(-2) + '-' + String(Math.floor(i / 3)).padStart(4, '0');
    // 时间:最近 14 天,白天多一点。
    const dayOffset = Math.floor(rand() * 14);
    const hour = Math.min(23, Math.floor(rand() * rand() * 24));
    const createdAt = now - dayOffset * dayMs - (23 - hour) * 3_600_000 + Math.floor(rand() * 60_000);

    const requestId = 'seed-req-' + account.id.slice(-2) + '-' + String(i).padStart(4, '0');
    insertRequest.run(
      requestId,
      account.id,
      taskId,
      uid,
      role,
      tier,
      spec.provider,
      spec.model,
      inputTokens,
      outputTokens,
      cost,
      latencyMs,
      rand() < 0.12 ? 1 : 0,
      status,
      error,
      kind,
      '',
      decision,
      cacheReadTokens,
      priority ? 'priority' : '',
      createdAt
    );
    insertLedger.run(account.id, requestId, kind, billed, spec.model, createdAt);

    requestCount++;
    ledgerCount++;
    billedUsd += billed;
    costUsd += cost;
    if (failed) summary.errors++;
    if (isVerification) summary.verifications++;
    if (cacheReadTokens > 0) summary.cacheHits++;
    if (priority) summary.priorityRows++;
  }

  summary.requests = requestCount;
  summary.ledgerRows = ledgerCount;
  summary.billedUsd = Math.round(billedUsd * 1e10) / 1e10;
  summary.costUsd = Math.round(costUsd * 1e10) / 1e10;
  return { requests: requestCount, ledgerRows: ledgerCount, billedUsd: summary.billedUsd, costUsd: summary.costUsd, extra: summary };
}

function main(): void {
  const dbFile = argDb();
  const db = openPlatformDb(dbFile);
  console.log('[seed] 账本: ' + dbFile);

  // 幂等:先把上一轮这个 seed 造的东西清掉。
  const ids = SEED_ACCOUNTS.map((a) => a.id);
  const placeholders = ids.map(() => '?').join(',');
  db.prepare('DELETE FROM ledger WHERE account_id IN (' + placeholders + ')').run(...ids);
  db.prepare('DELETE FROM requests WHERE account_id IN (' + placeholders + ')').run(...ids);
  db.prepare('DELETE FROM accounts WHERE id IN (' + placeholders + ')').run(...ids);

  const total: SeedSummary = {
    accounts: 0,
    requests: 0,
    ledgerRows: 0,
    errors: 0,
    decisions: 0,
    verifications: 0,
    cacheHits: 0,
    priorityRows: 0,
    billedUsd: 0,
    costUsd: 0
  };

  db.exec('BEGIN');
  try {
    for (const account of SEED_ACCOUNTS) {
      const now = Date.now();
      db.prepare(
        'INSERT INTO accounts(id,label,token_hash,quota_usd,used_usd,status,created_at,updated_at)' +
          ' VALUES(?,?,?,?,0,?,?,?)'
      ).run(
        account.id,
        account.label,
        'seed-token-not-usable-' + account.id,
        account.quotaUsd,
        account.status,
        now - 14 * 86_400_000,
        now
      );
      const result = seedAccount(db, account);
      // 已用 = 这批流水的应收之和(账与流水必须自洽)。
      db.prepare('UPDATE accounts SET used_usd = ? WHERE id = ?').run(result.billedUsd, account.id);
      total.requests += result.requests;
      total.ledgerRows += result.ledgerRows;
      total.billedUsd += result.billedUsd;
      total.costUsd += result.costUsd;
      total.errors += result.extra.errors;
      total.decisions += result.extra.decisions;
      total.verifications += result.extra.verifications;
      total.cacheHits += result.extra.cacheHits;
      total.priorityRows += result.extra.priorityRows;
      console.log(
        '[seed] 账户 ' + account.label + '(' + account.status + '): ' +
          result.requests + ' 条明细 / ' + result.ledgerRows + ' 条流水'
      );
    }
    for (const policy of SEED_POLICIES) {
      upsertPolicy(db, policy.modelId, {
        listed: policy.listed,
        saleMultiplier: policy.saleMultiplier,
        grayPercent: policy.grayPercent,
        note: policy.note
      });
      console.log(
        '[seed] 策略 ' + policy.modelId + ': 上架=' + (policy.listed ? '是' : '否') +
          ' 倍率=' + policy.saleMultiplier + ' 灰度=' + policy.grayPercent + '%'
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已经回滚过了 */
    }
    throw err;
  }

  total.accounts = SEED_ACCOUNTS.length;
  total.billedUsd = Math.round(total.billedUsd * 1e10) / 1e10;
  total.costUsd = Math.round(total.costUsd * 1e10) / 1e10;
  const margin = Math.round((total.billedUsd - total.costUsd) * 1e10) / 1e10;
  console.log(
    '[seed] 完成: 账户 ' + total.accounts + ' 个 / 明细 ' + total.requests + ' 条 / 流水 ' +
      total.ledgerRows + ' 条'
  );
  console.log(
    '[seed] 其中 决策 ' + total.decisions + ' · 验收 ' + total.verifications + ' · 失败 ' +
      total.errors + ' · 命中缓存 ' + total.cacheHits + ' · 优先服务 ' + total.priorityRows
  );
  console.log(
    '[seed] 应收 $' + total.billedUsd.toFixed(6) + ' · 成本 $' + total.costUsd.toFixed(6) +
      ' · 毛利 $' + margin.toFixed(6)
  );
  db.close();
}

main();
