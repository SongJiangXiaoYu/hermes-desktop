/**
 * 平台策略接入调度服务的集成测。
 *
 * 验的是**平台改的东西真的改变了调度服务的行为**:
 *   - 策略表为空 → 行为与平台上线前逐字节一致(最重要的安全性质);
 *   - 售价倍率 → 真的进到账本里(应收 = 成本 × 倍率,成本列不动);
 *   - 上架/下架 → 真的进到候选池里;
 *   - 托管密钥 → 真的优先于环境变量,且明文不落库。
 *
 * 假上游的写法照抄 router-usage.test.ts:决策那一跳(stream:false)回一段
 * 严格 JSON,执行那一跳(stream:true)回 SSE。
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { costOf, pinnedFailureMessage } from '@hermes/router-core';
import { startRouter, type RouterServer } from '../../apps/router/src/server.js';
import { createAccount } from '../../apps/router/src/ledger.js';
import {
  availableModels,
  candidatesFor,
  modelByTier,
  ROUTER_MODELS,
  upstreamKey
} from '../../apps/router/src/models.js';
import { refreshPolicies } from '../../apps/router/src/policy.js';
import {
  deleteManagedKey,
  loadManagedKeys,
  maskKey,
  upsertManagedKey
} from '../../apps/router/src/keyring.js';

/** 决策那一跳报的 token 数:与执行那一跳刻意不同 —— 两行的钱要能分开看。 */
const DECISION_INPUT_TOKENS = 8;
const DECISION_OUTPUT_TOKENS = 4;

/** 执行那一跳报的 token 数。 */
const EXEC_INPUT_TOKENS = 11;
const EXEC_OUTPUT_TOKENS = 7;

/** 环境变量里那把 key(自建部署的用法)。 */
const ENV_KEY = 'env-key-value';

/** 平台托管的那把 key:与上面那把**故意不一样**,才能验出优先级。 */
const MANAGED_KEY = 'managed-key-value-9876';

/**
 * 假上游同时扮演决策模型与执行模型:靠请求体里的 stream 字段分派。
 */
function startFakeUpstream(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      let parsed: { stream?: boolean } = {};
      try { parsed = JSON.parse(body) as { stream?: boolean }; } catch { /* 不是 JSON 就当没给字段 */ }
      if (parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            difficulty: 'easy',
            preferred_model: 'minimax-m31-flash',
            reason: '任务简单',
            confidence: 0.9
          }) } }],
          usage: {
            prompt_tokens: DECISION_INPUT_TOKENS,
            completion_tokens: DECISION_OUTPUT_TOKENS
          }
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }]
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: EXEC_INPUT_TOKENS, completion_tokens: EXEC_OUTPUT_TOKENS }
      }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ url: 'http://127.0.0.1:' + port + '/v1', close: () => server.close() });
    });
  });
}

/** 一行请求明细。 */
interface RequestRow {
  id: string;
  kind: string;
  provider: string;
  model: string;
  cost_usd: number;
  sale_multiplier: number;
}

describe('平台策略接入调度服务', () => {
  let dir = '';
  let router: RouterServer;
  let upstream: { url: string; close: () => void };
  let token = '';
  let accountId = '';
  let base = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-router-platform-'));
    upstream = await startFakeUpstream();
    process.env.YUEYA_UPSTREAM_BASE_URL = upstream.url;
    process.env.YUEYA_UPSTREAM_KEY = ENV_KEY;
    router = await startRouter({ dbFile: join(dir, 'router.db'), port: 0 });
    base = 'http://127.0.0.1:' + router.port;
    const acc = createAccount(router.db, { label: '平台策略', quotaUsd: 50 });
    token = acc.token;
    accountId = acc.account.id;
  });

  afterAll(async () => {
    await router?.close();
    upstream?.close();
    delete process.env.YUEYA_UPSTREAM_BASE_URL;
    delete process.env.YUEYA_UPSTREAM_KEY;
    delete process.env.YUEYA_PLATFORM_SECRET;
    delete process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  beforeEach(() => {
    // 每个用例从「平台没下发任何策略」开始 —— 策略表空了才是默认行为。
    router.db.prepare('DELETE FROM platform_policy').run();
    refreshPolicies(router.db);
  });

  /** 写一条平台策略(模拟平台进程往同一份账本库里写)。 */
  function writePolicy(row: {
    modelId: string;
    listed?: number;
    saleMultiplier?: number;
    grayPercent?: number;
  }): void {
    router.db
      .prepare(
        'INSERT INTO platform_policy(model_id, listed, sale_multiplier, gray_percent, note, updated_at)' +
          ' VALUES(?,?,?,?,?,?)'
      )
      .run(
        row.modelId,
        row.listed ?? 1,
        row.saleMultiplier ?? 1,
        row.grayPercent ?? 100,
        '',
        Date.now()
      );
    // 平台写完 → 调度服务最多 2 秒后生效(TTL 缓存)。测试里强制刷新,
    // 不靠 sleep 等那 2 秒 —— 等时间点的测试迟早会随机红。
    refreshPolicies(router.db);
  }

  /** 任务 id 计数:每次请求一个,用来把账本行按这一次请求圈出来。 */
  let taskSeq = 0;

  /**
   * 发一次聊天请求。
   *
   * 每次带一个**独有的 task id**:账本里的行是累加的,
   * 不圈出这一次请求的行,断言就会把上一个用例的行也算进去 ——
   * 那种失败看着像功能有问题,其实是断言写错了。
   */
  async function chat(
    message: string,
    model = 'yueya/auto'
  ): Promise<{ status: number; body: { ok: boolean; error?: string }; taskId: string }> {
    taskSeq += 1;
    const taskId = 'platform-task-' + taskSeq;
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'x-yueya-task-id': taskId
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: message }],
        stream: true
      })
    });
    const text = await res.text();
    let body: { ok: boolean; error?: string } = { ok: false };
    try { body = JSON.parse(text) as { ok: boolean; error?: string }; } catch { /* 不是 JSON */ }
    return { status: res.status, body, taskId };
  }

  /** 这一次请求在账本里留下的明细(按写入顺序)。 */
  function requestRows(taskId: string): RequestRow[] {
    return router.db
      .prepare(
        'SELECT id, kind, provider, model, cost_usd, sale_multiplier FROM requests' +
          ' WHERE task_id = ? ORDER BY rowid'
      )
      .all(taskId) as unknown as RequestRow[];
  }

  /** 某一行请求对应的流水金额。 */
  function ledgerAmount(requestId: string): number {
    const row = router.db
      .prepare('SELECT amount_usd FROM ledger WHERE request_id = ?')
      .get(requestId) as { amount_usd: number } | undefined;
    return row ? Number(row.amount_usd) : 0;
  }

  /** 账号已用(应收累计)。 */
  function usedUsd(): number {
    const row = router.db.prepare('SELECT used_usd FROM accounts WHERE id = ?').get(accountId) as {
      used_usd: number;
    };
    return Number(row.used_usd);
  }

  it('策略表为空时:应收 ≡ 成本,余额按成本累加(与平台上线前完全一致)', async () => {
    const before = usedUsd();
    const res = await chat('空策略时的请求');
    expect(res.status).toBe(200);

    const rows = requestRows(res.taskId);
    // 一次调用留下两行:决策那一跳 + 执行那一跳。
    expect(rows.length).toBe(2);
    for (const row of rows) {
      // 应收 = 成本(倍率 1 时两者必须完全相等)
      expect(ledgerAmount(row.id)).toBeCloseTo(row.cost_usd, 12);
      // 倍率快照也是 1 —— 没有策略行就是默认倍率
      expect(row.sale_multiplier).toBe(1);
    }
    // 余额 = 两行成本之和(本地计费模式下决策开销也进用户的账)
    const totalCost = rows.reduce((sum, r) => sum + r.cost_usd, 0);
    expect(usedUsd()).toBeCloseTo(before + totalCost, 12);
  });

  it('售价倍率真实参与计费:成本列不变,应收 = 成本 × 1.6,余额按应收累加', async () => {
    writePolicy({ modelId: 'minimax-m31-flash', saleMultiplier: 1.6 });
    const before = usedUsd();

    const res = await chat('倍率生效时的请求');
    expect(res.status).toBe(200);

    const rows = requestRows(res.taskId);
    expect(rows.length).toBe(2);
    const exec = rows.find((r) => r.kind === 'usage');
    expect(exec).toBeDefined();

    // 成本**没有**被乘:它就是上游实收,期望值从模型表算(不写死数字)。
    const flash = ROUTER_MODELS.find((m) => m.id === 'minimax-m31-flash');
    expect(flash).toBeTruthy();
    const execCost = costOf(flash!, { inputTokens: EXEC_INPUT_TOKENS, outputTokens: EXEC_OUTPUT_TOKENS });
    expect(exec!.cost_usd).toBeCloseTo(execCost, 12);

    // 应收 = 成本 × 倍率
    expect(ledgerAmount(exec!.id)).toBeCloseTo(execCost * 1.6, 9);
    // 倍率快照:事后能核对这一行当时是按什么倍率算的
    expect(exec!.sale_multiplier).toBe(1.6);

    // 余额累加的是**应收**,不是成本
    const totalBilled = rows.reduce((sum, r) => sum + ledgerAmount(r.id), 0);
    expect(totalBilled).toBeCloseTo((execCost + costOf(flash!, {
      inputTokens: DECISION_INPUT_TOKENS,
      outputTokens: DECISION_OUTPUT_TOKENS
    })) * 1.6, 9);
    expect(usedUsd()).toBeCloseTo(before + totalBilled, 9);
    // 余额 ≠ 成本(否则说明倍率根本没进账)
    expect(usedUsd() - before).toBeGreaterThan(
      rows.reduce((sum, r) => sum + r.cost_usd, 0)
    );
  });

  it('平台下架的模型不进候选池,规则兜底也不选它', async () => {
    writePolicy({ modelId: 'minimax-m31-flash', listed: 0 });

    // 候选池里没有它了
    expect(availableModels().some((m) => m.id === 'minimax-m31-flash')).toBe(false);
    expect(candidatesFor('commander').some((m) => m.id === 'minimax-m31-flash')).toBe(false);
    // 同档位兜底也不会挑到它
    expect(modelByTier('fast')?.id).not.toBe('minimax-m31-flash');

    const res = await chat('下架之后的请求');
    expect(res.status).toBe(200);
    const exec = requestRows(res.taskId).find((r) => r.kind === 'usage');
    expect(exec).toBeDefined();
    expect(exec!.model).not.toBe('MiniMax-M3.1-Flash');
    // 池子里还剩旗舰档的 minimax-m3 → 兜底选它
    expect(exec!.model).toBe('MiniMax-M3');
  });

  it('钉住一个被平台下架的模型:按「模型不存在」处理(文案与状态码走共享真源)', async () => {
    writePolicy({ modelId: 'minimax-m31-flash', listed: 0 });
    const res = await chat('钉住下架模型', 'yueya/model/minimax-m31-flash');
    expect(res.status).toBe(400);
    // 文案与状态码来自 router-core 的 pinned-errors —— 客户端的匹配器认的就是它
    expect(res.body.error).toBe(pinnedFailureMessage('model_not_found', 'minimax-m31-flash', ''));
  });

  it('灰度:不在灰度内的账号换成同档位里命中最便宜的可用模型', async () => {
    // 再配一家:同档位里要有一个**允许**的模型可换,否则只能 503。
    process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK = 'deepseek-key';
    try {
      // 把 fast 档里更便宜的那个(mimimax-m31-flash)挡在这个账号的灰度外
      writePolicy({ modelId: 'minimax-m31-flash', grayPercent: 0 });

      const res = await chat('灰度换模型的请求');
      expect(res.status).toBe(200);
      const exec = requestRows(res.taskId).find((r) => r.kind === 'usage');
      expect(exec).toBeDefined();
      // AI 点名的是 minimax-m31-flash(它不在灰度内)→ 换成同档位里命中最便宜的可用模型
      expect(exec!.model).not.toBe('MiniMax-M3.1-Flash');
      expect(exec!.model).toBe('deepseek-flash');
    } finally {
      delete process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK;
      refreshPolicies(router.db);
    }
  });

  it('灰度里一个可用模型都没有:503 并说清原因', async () => {
    process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK = 'deepseek-key';
    try {
      // fast 档的两个模型全挡住 → 换不出来
      writePolicy({ modelId: 'minimax-m31-flash', grayPercent: 0 });
      writePolicy({ modelId: 'deepseek-flash', grayPercent: 0 });

      const res = await chat('灰度里没有模型的请求');
      expect(res.status).toBe(503);
      expect(res.body.error).toContain('灰度');
    } finally {
      delete process.env.YUEYA_UPSTREAM_KEY_DEEPSEEK;
      refreshPolicies(router.db);
    }
  });

  it('平台托管的密钥优先于环境变量', async () => {
    process.env.YUEYA_PLATFORM_SECRET = 'platform-secret-for-test';
    try {
      upsertManagedKey(router.db, 'minimax', MANAGED_KEY);
      // 托管的那把生效,环境变量那把还在但不算数
      expect(upstreamKey('minimax')).toBe(MANAGED_KEY);
      expect(process.env.YUEYA_UPSTREAM_KEY).toBe(ENV_KEY);
      // 别的供应商没托管 → 还是走环境变量(自建部署的兜底)
      expect(upstreamKey('deepseek')).toBe('');
    } finally {
      deleteManagedKey(router.db, 'minimax');
      delete process.env.YUEYA_PLATFORM_SECRET;
    }
  });

  it('托管密钥:写进去能解出原文,库里存的是密文,掩码不含原文', () => {
    process.env.YUEYA_PLATFORM_SECRET = 'platform-secret-for-test';
    try {
      const plain = 'sk-managed-abcdefghijklmnop';
      const { masked } = upsertManagedKey(router.db, 'minimax', plain);
      // 掩码:保留头尾,中间是星号,不含原文
      expect(masked).not.toContain(plain);
      expect(masked).toContain('sk-m');
      expect(masked.endsWith('mnop')).toBe(true);

      // 往返:进程内能解出原文
      const keys = loadManagedKeys(router.db);
      expect(keys.get('minimax')?.plain).toBe(plain);
      expect(keys.get('minimax')?.masked).toBe(masked);

      // 库里存的是密文 —— 明文一个字都不该在里面
      const row = router.db
        .prepare('SELECT ciphertext FROM provider_keys WHERE provider = ?')
        .get('minimax') as { ciphertext: string };
      expect(row.ciphertext).not.toContain(plain);
      expect(Buffer.from(row.ciphertext, 'base64').toString('utf8')).not.toContain(plain);
    } finally {
      deleteManagedKey(router.db, 'minimax');
      delete process.env.YUEYA_PLATFORM_SECRET;
    }
  });

  it('短密钥只显示长度,不显示内容', () => {
    expect(maskKey('abcd')).toBe('****(长度 4)');
    expect(maskKey('')).toBe('');
  });

  it('没有 YUEYA_PLATFORM_SECRET 时拒绝写入托管密钥,而且不落库', () => {
    delete process.env.YUEYA_PLATFORM_SECRET;
    expect(() => upsertManagedKey(router.db, 'zhipu', 'sk-nope')).toThrow();
    const row = router.db
      .prepare('SELECT count(*) AS n FROM provider_keys WHERE provider = ?')
      .get('zhipu') as { n: number };
    // 拒绝写入 = 真的没写,不是「写了但记 0」
    expect(Number(row.n)).toBe(0);
  });
});
