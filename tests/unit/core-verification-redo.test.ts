import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import { REDO_STARTED_MARKER } from '@hermes/shared';
import type { FileCredentialStore } from '@hermes/core/credentials/store';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 验收不通过 → 自动重做一次。
 *
 * 要盯住的:
 *   ① 验收通过 → 只跑一次 agent,不发第二次调用;
 *   ② 验收不通过 → 跑两次,第二次的输入里带着**上一版回答**与验收意见;
 *   ③ **只重做一次**:重做后仍不合格就如实报,不许再循环;
 *   ④ **没验成 ≠ 不通过**:没验成不重做(没有可据以重做的意见);
 *   ⑤ issues 为空 → 没有可依据的东西,也不重做;
 *   ⑥ 重做过程中 provider 失败 → 不崩、如实报、保留答案 A;
 *   ⑦ 重做反馈是系统生成的,**不进会话历史**。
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

/** 一次验收结论(假调度服务回什么,这里就写什么)。 */
interface VerifyResult {
  known: boolean;
  passed: boolean;
  issues: string[];
  summary?: string;
  reason?: string;
}

/** 假调度服务的一次验收费用(用来核对 costUsd / totalCostUsd 两个口径)。 */
const VERIFY_COST = 0.00001;

/**
 * 假调度服务:只提供 /v1/verify(按顺序回预置的结论)。
 *
 * 用完最后一个之后重复最后一个 —— 「重做后仍不通过」那个用例就靠它:
 * 第二次验收还是不合格,看客户端会不会**第三次**去重做。
 */
async function serveVerify(results: VerifyResult[]): Promise<{
  url: string;
  close: () => void;
  calls: () => number;
}> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      if (req.url?.startsWith('/v1/verify')) {
        const r = results[Math.min(hits, results.length - 1)]!;
        hits++;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            known: r.known,
            passed: r.passed,
            issues: r.issues,
            summary: r.summary ?? '',
            reason: r.reason ?? '',
            model: 'glm-5.3-flash',
            costUsd: VERIFY_COST
          }
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  return {
    url: 'http://127.0.0.1:' + port + '/v1',
    close: () => { server.close(); },
    calls: () => hits
  };
}

/** 一次模型调用的记录(要看第二次调用的输入里有没有上一版与验收意见)。 */
interface ChatCall {
  model: string;
  system: string;
  messages: Array<{ role: string; content: string }>;
}

/** 难任务:带文件路径与函数调用 → 门控命中(要验)。 */
const TASK = '请帮我看看 src/main.ts 里的 parseUser() 为什么报错';

interface Harness {
  runner: AgentRunner;
  db: DatabaseSync;
  events: Array<Record<string, unknown>>;
  chatCalls: ChatCall[];
  verifyCalls: () => number;
  close: () => void;
}

/**
 * 装一套跑一轮的环境。
 *
 * provider 用一个假的上游(不是调度服务):这样这一轮**没有编排**,
 * 测的就是「验收 + 重做」这一段,不被编排的事干扰。
 */
async function harness(opts: {
  verify: VerifyResult[];
  answers?: string[];
  /** 从第几次调用开始失败(0 基);用 401 —— 鉴权错不重试,调用次数才数得准 */
  failFrom?: number;
  /** 从第几次调用开始抛 AbortError(模拟「用户点了停止」) */
  abortFrom?: number;
}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-vredo-'));
  const router = await serveVerify(opts.verify);
  const db = openDatabase(join(dir, 'a.db'));
  const bus = new EventBus();
  const events: Array<Record<string, unknown>> = [];
  bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
  const chatCalls: ChatCall[] = [];
  const answers = opts.answers ?? ['第一版的回答。'];
  const providers = new ProviderRegistry();
  providers.register('minimax', () => ({
    id: 'minimax',
    label: 'MiniMax',
    supportsReasoning: false,
    supportsTools: true,
    listModels: async () => [],
    stream: async function* (req: {
      model: string;
      system?: string;
      messages: Array<{ role: string; content: string }>;
    }) {
      chatCalls.push({
        model: req.model,
        system: req.system ?? '',
        messages: req.messages ?? []
      });
      const idx = chatCalls.length - 1;
      if (opts.abortFrom !== undefined && idx >= opts.abortFrom) {
        // 模拟「用户点了停止」:runner 认 err.name === 'AbortError'。
        // **不用 opts.signal.abort()** —— 那要求中止精确落在重做那一跳上,
        // 时序是竞态的,会 flaky。
        throw Object.assign(new Error('用户点了停止'), { name: 'AbortError' });
      }
      if (opts.failFrom !== undefined && idx >= opts.failFrom) {
        yield { kind: 'error', message: 'HTTP 401: 钥匙不对', status: 401 };
        return;
      }
      const text = answers[Math.min(idx, answers.length - 1)] ?? '回答。';
      yield { kind: 'text_delta', text };
      yield { kind: 'done', stopReason: 'end_turn' };
    }
  }) as never);
  const runner = new AgentRunner({
    db, bus, providers,
    tools: new ToolRegistry(),
    approvals: new ApprovalManager(bus),
    workspaceRoot: dir,
    notesDir: dir,
    skillsDir: dir,
    credentials: memCredentials({ yueya: 'token', 'yueya:baseUrl': router.url })
  });
  return {
    runner,
    db,
    events,
    chatCalls,
    verifyCalls: router.calls,
    close: () => {
      closeDatabase(db);
      router.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 跑一轮。 */
async function runOnce(h: Harness, sessionId: string): Promise<void> {
  appendMessage(h.db, { sessionId, role: 'user', content: TASK });
  await h.runner.run({
    sessionId,
    primary: { id: 'minimax', apiKey: 'k', model: 'MiniMax-M3.1-Flash' }
  });
}

/** 这一轮发出来的验收事件(应该只有一条)。 */
function verificationEvent(h: Harness): Record<string, unknown> | undefined {
  const all = h.events.filter((e) => e['kind'] === 'verification');
  expect(all.length).toBe(1);
  return all[0];
}

/** 某条 warning 事件(按内容找)。 */
function warningEvent(h: Harness, part: string): Record<string, unknown> | undefined {
  return h.events.find((e) => e['kind'] === 'warning' && String(e['message']).includes(part));
}

/** 库里这个会话的消息(按 seq 升序)。 */
function rows(h: Harness, sessionId: string): Array<{ seq: number; role: string; content: string }> {
  return h.db.prepare(
    'SELECT seq, role, content FROM messages WHERE session_id = ? ORDER BY seq'
  ).all(sessionId) as unknown as Array<{ seq: number; role: string; content: string }>;
}

describe('验收不通过 → 自动重做一次', () => {
  it('验收通过 → 只跑一次 agent,不发第二次调用,事件 redoState=none', async () => {
    const h = await harness({
      verify: [{ known: true, passed: true, issues: [], summary: '都满足了' }]
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    // 只跑了一次
    expect(h.chatCalls.length).toBe(1);
    expect(h.verifyCalls()).toBe(1);
    const v = verificationEvent(h)!;
    expect(v['known']).toBe(true);
    expect(v['needed']).toBe(true);
    expect(v['passed']).toBe(true);
    expect(v['redoState']).toBe('none');
    expect(v['firstIssues']).toEqual([]);
    // 费用:只验了一次,两个口径一致
    expect(v['costUsd']).toBeCloseTo(VERIFY_COST, 10);
    expect(v['totalCostUsd']).toBeCloseTo(VERIFY_COST, 10);
    h.close();
  });

  it('验收不通过 → 跑两次 agent,第二次的输入里带着上一版回答与验收意见', async () => {
    const h = await harness({
      verify: [
        { known: true, passed: false, issues: ['缺一条'], summary: '差一点' },
        { known: true, passed: true, issues: [], summary: '改好了' }
      ],
      answers: ['第一版的回答。', '改好的回答。']
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    // 跑了两次 agent、验了两次
    expect(h.chatCalls.length).toBe(2);
    expect(h.verifyCalls()).toBe(2);
    const second = h.chatCalls[1]!.messages;
    // ① **上一版回答**在重做上下文里(assistant 角色):模型得看见上一版说了什么,
    //    「改好」「不要复述」才成立
    const prev = second.find((m) => m.role === 'assistant' && m.content.includes('第一版'));
    expect(prev).toBeTruthy();
    // ② 验收意见也在
    const feedback = second.find((m) => m.content.includes('没通过自动验收'));
    expect(feedback).toBeTruthy();
    expect(feedback!.content).toContain('缺一条');
    // ③ 重做开始前有一条 warning(界面靠它把上一个气泡收尾)
    const warn = warningEvent(h, REDO_STARTED_MARKER);
    expect(warn).toBeTruthy();
    expect(String(warn!['message'])).toContain('1 处待确认');
    const warnIdx = h.events.indexOf(warn!);
    const answerIdx = h.events.findIndex((e) =>
      e['kind'] === 'text_delta' && String(e['delta']).includes('改好的回答'));
    expect(warnIdx).toBeGreaterThanOrEqual(0);
    expect(answerIdx).toBeGreaterThan(warnIdx);
    // 事件只有一条,内容是**最终**结论(重做后的验收)
    const v = verificationEvent(h)!;
    expect(v['known']).toBe(true);
    expect(v['passed']).toBe(true);
    expect(v['redoState']).toBe('done');
    expect(v['firstIssues']).toEqual(['缺一条']);
    // 费用两个口径:最后一次 vs 本轮全部
    expect(v['costUsd']).toBeCloseTo(VERIFY_COST, 10);
    expect(v['totalCostUsd']).toBeCloseTo(VERIFY_COST * 2, 10);
    h.close();
  });

  it('重做后仍不通过 → 不再重做(agent 只跑两次),最终事件如实显示不通过', async () => {
    const h = await harness({
      verify: [
        { known: true, passed: false, issues: ['缺一条'] },
        { known: true, passed: false, issues: ['还缺一条'] }
      ],
      answers: ['第一版的回答。', '第二版的回答。']
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    // **只重做一次**:第三次不许发生
    expect(h.chatCalls.length).toBe(2);
    expect(h.verifyCalls()).toBe(2);
    const v = verificationEvent(h)!;
    expect(v['passed']).toBe(false);
    expect(v['redoState']).toBe('done');
    // 最终结论是第二次验收的结论
    expect(v['issues']).toEqual(['还缺一条']);
    h.close();
  });

  it('没验成(known=false)→ 不重做(没验成 ≠ 不通过)', async () => {
    const h = await harness({
      verify: [{ known: false, passed: false, issues: [], reason: '上游挂了' }]
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    expect(h.chatCalls.length).toBe(1);
    expect(h.verifyCalls()).toBe(1);
    const v = verificationEvent(h)!;
    expect(v['known']).toBe(false);
    // 要验但没验成(与「本来就不需要验」分开)
    expect(v['needed']).toBe(true);
    // 「没验成」不能显示成「不通过」
    expect(v['passed']).toBe(false);
    expect(v['redoState']).toBe('none');
    expect(String(v['reason'])).toContain('上游挂了');
    h.close();
  });

  it('issues 为空 → 不重做(没有可依据的东西,重做只是盲答一次)', async () => {
    const h = await harness({
      verify: [{ known: true, passed: false, issues: [] }]
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    expect(h.chatCalls.length).toBe(1);
    expect(h.verifyCalls()).toBe(1);
    const v = verificationEvent(h)!;
    expect(v['passed']).toBe(false);
    expect(v['redoState']).toBe('none');
    expect(v['firstIssues']).toEqual([]);
    h.close();
  });

  it('重做过程中 provider 失败 → 不崩、如实报「重做失败」、保留答案 A', async () => {
    const h = await harness({
      verify: [{ known: true, passed: false, issues: ['缺一条'] }],
      answers: ['第一版的回答。'],
      // 第二次调用起失败(401:鉴权错不重试,调用次数才数得准)
      failFrom: 1
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    // ① 不崩:这一轮正常收尾(交付的是答案 A)
    const done = h.events.find((e) => e['kind'] === 'done');
    expect(done).toBeTruthy();
    expect(done!['reason']).toBe('completed');
    // ② 如实报「重做失败」
    const warn = warningEvent(h, '自动重做失败');
    expect(warn).toBeTruthy();
    // ③ 答案 A 仍在(库里只有一条助手消息)
    const assistants = rows(h, sessionId).filter((r) => r.role === 'assistant');
    expect(assistants.length).toBe(1);
    expect(assistants[0]!.content).toContain('第一版');
    // ④ 事件能表达出「试过重做但失败」(三态)
    const v = verificationEvent(h)!;
    expect(v['known']).toBe(true);
    expect(v['passed']).toBe(false);
    expect(v['redoState']).toBe('failed');
    expect(v['firstIssues']).toEqual(['缺一条']);
    // 重做那一跳没有产生第二份答案
    expect(h.chatCalls.length).toBe(2);
    h.close();
  });

  it('重做被中止 → 这一轮以 aborted 收尾,答案 A 保留', async () => {
    const h = await harness({
      verify: [{ known: true, passed: false, issues: ['缺一条'] }],
      answers: ['第一版的回答。'],
      // 第二次调用起抛 AbortError(模拟用户点「停止」)
      abortFrom: 1
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    // ① 这一轮是「被中止」,不是「完成」
    const done = h.events.find((e) => e['kind'] === 'done');
    expect(done).toBeTruthy();
    expect(done!['reason']).toBe('aborted');
    // ② 如实说一声
    expect(warningEvent(h, '自动重做被中止')).toBeTruthy();
    // ③ 答案 A 仍在(库里只有一条助手消息)
    const assistants = rows(h, sessionId).filter((r) => r.role === 'assistant');
    expect(assistants.length).toBe(1);
    expect(assistants[0]!.content).toContain('第一版');
    // ④ 事件能表达出「试过重做但没成」(第三态)
    const v = verificationEvent(h)!;
    expect(v['redoState']).toBe('failed');
    expect(v['firstIssues']).toEqual(['缺一条']);
    h.close();
  });

  it('反馈消息不进会话历史(它是系统生成的,不是用户说的话)', async () => {
    const h = await harness({
      verify: [
        { known: true, passed: false, issues: ['缺一条'] },
        { known: true, passed: true, issues: [] }
      ],
      answers: ['第一版的回答。', '改好的回答。']
    });
    const sessionId = 's-redo';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    const list = rows(h, sessionId);
    // 用户只说过一次话
    const users = list.filter((r) => r.role === 'user');
    expect(users.length).toBe(1);
    expect(users[0]!.content).toBe(TASK);
    // 反馈一个字都没进库
    expect(list.some((r) => r.content.includes('没通过自动验收'))).toBe(false);
    // 两个助手回答都落库了(seq 连续,界面上看得出是两次回答)
    const assistants = list.filter((r) => r.role === 'assistant');
    expect(assistants.length).toBe(2);
    expect(assistants[0]!.content).toContain('第一版');
    expect(assistants[1]!.content).toContain('改好的');
    expect(assistants[1]!.seq).toBe(assistants[0]!.seq + 1);
    h.close();
  });
});
