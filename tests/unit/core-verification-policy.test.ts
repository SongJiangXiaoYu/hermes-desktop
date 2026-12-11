import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { createYueyaAdapter } from '@hermes/core/providers/yueya';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import { SettingsStore } from '@hermes/core/config/settings';
import {
  LONG_TASK_CHARS,
  classifyDifficulty,
  extractFeatures,
  shouldVerify
} from '@hermes/router-core';
import type { FileCredentialStore } from '@hermes/core/credentials/store';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 验收门控:只对复杂/长任务做。
 *
 * 三件事要盯住:
 *   ① 简单的短问答**不验** —— 一次验收是一次真实的上游调用;
 *   ② 用户把开关关掉 → 一律不验(设置优先);
 *   ③ 门控**只看本轮**:上一轮拿到过编排/难度,不许漏进这一轮。
 *
 * 判据只有一份:router-core 的 shouldVerify(与路由器同一份代码),
 * Core 不另抄一份难度判据。
 */

/** 内存里的凭据仓库(测试用:不碰用户真实数据目录,也不落盘)。 */
function memCredentials(entries: Record<string, string>): FileCredentialStore {
  const map = new Map(Object.entries(entries));
  return {
    get: (id: string) => map.get(id),
    set: (id: string, key: string) => { map.set(id, key); },
    setMany: (e: Record<string, string>) => {
      for (const [k, v] of Object.entries(e)) map.set(k, v);
    },
    removeMany: (ids: string[]) => { for (const id of ids) map.delete(id); },
    remove: (id: string) => { map.delete(id); },
    isEncrypted: () => false
  } as unknown as FileCredentialStore;
}

/** 建一个会话行(消息表有外键指向它)。 */
function seedSession(db: DatabaseSync, id: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run(id, '测试会话', now, now);
}

/**
 * 假调度服务。
 *
 * /v1/orchestrate → 回一份编排(难度可配);
 * /v1/verify → 回验收结论(记调用次数);
 * /v1/chat/completions → 回一段 SSE。
 */
async function serveFakeRouter(opts: { commander?: string; difficulty?: string }): Promise<{
  url: string;
  close: () => void;
  verifyCalls: () => number;
  orchestrateCalls: () => number;
}> {
  let verifyHits = 0;
  let orchestrateHits = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      if (req.url?.startsWith('/v1/orchestrate')) {
        orchestrateHits++;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            known: true,
            difficulty: opts.difficulty ?? 'hard',
            commander: opts.commander ?? 'minimax-m31-flash',
            workers: [],
            reason: '任务可以拆开做',
            confidence: 0.8,
            source: 'ai',
            fallbackReason: '',
            workersReason: '',
            latencyMs: 12,
            decisionModel: 'glm-5.3-flash'
          }
        }));
        return;
      }
      if (req.url?.startsWith('/v1/verify')) {
        verifyHits++;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            known: true,
            passed: true,
            issues: [],
            summary: '都满足了',
            model: 'glm-5.3-flash',
            costUsd: 0.00001
          }
        }));
        return;
      }
      if (req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { content: '这一轮的回答。' } }]
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  return {
    // 凭据里存的是带 /v1 的基址(与真实配置一致),客户端要自己剥掉尾部
    url: 'http://127.0.0.1:' + port + '/v1',
    close: () => { server.close(); },
    verifyCalls: () => verifyHits,
    orchestrateCalls: () => orchestrateHits
  };
}

/** 真的走调度服务的适配器(外面套一层,原样转发)。 */
function recordingYueya(baseUrl: string) {
  return (cfg: { apiKey: string; baseUrl?: string }) => {
    const inner = createYueyaAdapter({
      id: 'yueya',
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl ?? baseUrl
    });
    return {
      id: inner.id,
      label: inner.label,
      supportsReasoning: inner.supportsReasoning,
      supportsTools: inner.supportsTools,
      listModels: () => inner.listModels(),
      async *stream(req: Parameters<typeof inner.stream>[0]) {
        yield* inner.stream(req);
      }
    };
  };
}

/** 难任务:带文件路径与函数调用 → 本地难度 hard。 */
const HARD_TASK = '请帮我看看 src/main.ts 里的 parseUser() 为什么报错';
/** 简单的一问一答:难度 easy、也不长。 */
const EASY_TASK = '你好';
/** 长任务:不含代码、不含多步序列词,只是长(≥ LONG_TASK_CHARS)。 */
const LONG_TASK = '请帮我把这份材料整理成一份报告,说明每一部分的结论与依据。'.repeat(30);

interface Harness {
  runner: AgentRunner;
  db: DatabaseSync;
  events: Array<Record<string, unknown>>;
  verifyCalls: () => number;
  orchestrateCalls: () => number;
  lastPlan: () => unknown;
  close: () => void;
}

/** 装一套跑一轮的环境(数据目录、库、设置全在临时目录里)。 */
async function harness(opts: {
  router?: { commander?: string; difficulty?: string };
  /** 验收开关:false = 用户显式关掉 */
  verificationEnabled?: boolean;
  /** 有没有配调度服务的凭据(false = 没配) */
  withCredentials?: boolean;
} = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-vpolicy-'));
  const router = await serveFakeRouter(opts.router ?? {});
  const db = openDatabase(join(dir, 'a.db'));
  const bus = new EventBus();
  const events: Array<Record<string, unknown>> = [];
  bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
  const providers = new ProviderRegistry();
  providers.register('yueya', recordingYueya(router.url) as never);
  // 设置落在临时目录里(绝不写进用户真实数据目录)
  const settings = new SettingsStore(join(dir, 'settings'));
  if (opts.verificationEnabled === false) {
    settings.update({ verificationEnabled: false });
  }
  const runner = new AgentRunner({
    db, bus, providers,
    tools: new ToolRegistry(),
    approvals: new ApprovalManager(bus),
    workspaceRoot: dir,
    notesDir: dir,
    skillsDir: dir,
    credentials: opts.withCredentials === false
      ? undefined
      : memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url }),
    settings
  });
  return {
    runner,
    db,
    events,
    verifyCalls: router.verifyCalls,
    orchestrateCalls: router.orchestrateCalls,
    lastPlan: () => runner.lastOrchestration('s-vpolicy'),
    close: () => {
      closeDatabase(db);
      router.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 跑一轮(把一条用户消息写进会话再跑)。 */
async function runOnce(h: Harness, sessionId: string, text: string): Promise<void> {
  appendMessage(h.db, { sessionId, role: 'user', content: text });
  await h.runner.run({
    sessionId,
    primary: { id: 'yueya', apiKey: 'token', model: 'yueya/auto' }
  });
}

describe('验收门控的判据(与路由器同一份代码)', () => {
  it('难度 hard → 验', () => {
    expect(shouldVerify({ difficulty: 'hard', taskChars: 10 })).toBe(true);
  });

  it('难度 easy 且短 → 不验', () => {
    expect(shouldVerify({ difficulty: 'easy', taskChars: 10 })).toBe(false);
  });

  it('难度 easy 但很长 → 验(用 LONG_TASK_CHARS)', () => {
    // 注:本地难度下 easy 必然短(classifyDifficulty 的 easy 要 msgLen < 200),
    // 所以「easy 但很长」在这条链路上走不到 —— 这条是对**策略层**的直接断言。
    // taskChars 是策略层的兜底判据,不影响结论(不改 classifyDifficulty:
    // 那是路由器与客户端共用的判据,改它会动到路由器的选型)。
    expect(shouldVerify({ difficulty: 'easy', taskChars: LONG_TASK_CHARS })).toBe(true);
  });

  it('难度 normal → 验', () => {
    expect(shouldVerify({ difficulty: 'normal', taskChars: 10 })).toBe(true);
  });

  it('本地难度用 router-core 的 classifyDifficulty(不在 Core 里另抄一份)', () => {
    const hard = extractFeatures([{ role: 'user', content: HARD_TASK }]);
    expect(classifyDifficulty(hard)).toBe('hard');
    const easy = extractFeatures([{ role: 'user', content: EASY_TASK }]);
    expect(classifyDifficulty(easy)).toBe('easy');
    const long = extractFeatures([{ role: 'user', content: LONG_TASK }]);
    expect(classifyDifficulty(long)).toBe('normal');
    // 门槛就是同一把尺子
    expect(shouldVerify({ difficulty: classifyDifficulty(hard), taskChars: hard.msgLen })).toBe(true);
    expect(shouldVerify({ difficulty: classifyDifficulty(easy), taskChars: easy.msgLen })).toBe(false);
  });
});

describe('验收门控在跑一轮时的表现', () => {
  it('难任务 → 验(调了调度服务的验收接口)', async () => {
    const h = await harness();
    const sessionId = 's-vpolicy';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId, HARD_TASK);
    expect(h.verifyCalls()).toBe(1);
    h.close();
  });

  it('简单的一问一答 → 不验(省掉那次真实调用)', async () => {
    const h = await harness();
    const sessionId = 's-vpolicy';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId, EASY_TASK);
    expect(h.verifyCalls()).toBe(0);
    // 事件要说清「这一轮没验」,不许让界面留着上一轮的验收结论
    const v = h.events.find((e) => e['kind'] === 'verification');
    expect(v).toBeTruthy();
    expect(v!['known']).toBe(false);
    // 「本来就不需要验」与「要验但没验成」是两回事(needed 分开)
    expect(v!['needed']).toBe(false);
    expect(String(v!['reason'])).toContain('无需验收');
    h.close();
  });

  it('设置关掉 → 一律不验(用户显式关掉优先)', async () => {
    const h = await harness({ verificationEnabled: false });
    const sessionId = 's-vpolicy';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId, HARD_TASK);
    expect(h.verifyCalls()).toBe(0);
    // 关掉之后**也要发事件**(needed=false):界面据此把上一轮的验收结论清掉
    const v = h.events.find((e) => e['kind'] === 'verification');
    expect(v).toBeTruthy();
    expect(v!['known']).toBe(false);
    expect(v!['needed']).toBe(false);
    h.close();
  });

  it('没配调度服务 → 要验但没验成(needed=true,与「不需要验」分开)', async () => {
    const h = await harness({ withCredentials: false });
    const sessionId = 's-vpolicy';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId, HARD_TASK);
    const v = h.events.find((e) => e['kind'] === 'verification');
    expect(v).toBeTruthy();
    expect(v!['known']).toBe(false);
    expect(v!['needed']).toBe(true);
    expect(String(v!['reason'])).toContain('没有配置调度服务');
    h.close();
  });

  it('没配调度服务 + 简单任务 → 门控优先(本来就不需要验,不是「没验成」)', async () => {
    const h = await harness({ withCredentials: false });
    const sessionId = 's-vpolicy';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId, EASY_TASK);
    const v = h.events.find((e) => e['kind'] === 'verification');
    expect(v).toBeTruthy();
    expect(v!['known']).toBe(false);
    // **门控优先**:这一轮本来就不需要验,不能说成「要验但没验成」
    // (「没配服务 + 简单问答」是最常见的组合,不能把它误报成故障)
    expect(v!['needed']).toBe(false);
    h.close();
  });

  it('门控只看本轮:上一轮的难度不许漏进这一轮', async () => {
    const h = await harness();
    const sessionId = 's-vpolicy';
    seedSession(h.db, sessionId);
    // 第一轮:难任务 → 门控命中 → 拿到编排(难度 hard)→ 验了
    await runOnce(h, sessionId, HARD_TASK);
    expect(h.verifyCalls()).toBe(1);
    expect(h.orchestrateCalls()).toBe(1);
    expect(h.lastPlan()).toBeTruthy();
    // 第二轮:简单的一问一答 → 门控不命中
    // **不能**因为上一轮拿到过编排(difficulty hard)就跟着验
    await runOnce(h, sessionId, EASY_TASK);
    expect(h.verifyCalls()).toBe(1);
    // 门控没命中 → 本轮的编排状态清干净(不留过期的编排)
    expect(h.lastPlan()).toBeNull();
    h.close();
  });
});
