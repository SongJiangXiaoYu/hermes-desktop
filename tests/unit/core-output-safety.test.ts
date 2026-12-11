import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, closeDatabase, appendMessage } from '@hermes/core/db/database';
import { EventBus } from '@hermes/core/server/events';
import { ProviderRegistry } from '@hermes/core/providers/registry';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { ApprovalManager } from '@hermes/core/agent/approvals';
import { AgentRunner } from '@hermes/core/agent/runner';
import { SettingsStore } from '@hermes/core/config/settings';
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  describeSafetyReasons,
  reviewOutput,
  safetyBlockMessage,
  safetyWarnMessage
} from '@hermes/core/agent/safety';
import {
  routerSafetyDetail,
  routerSafetyLabel,
  safetyFromEvent,
  type SafetyReceipt
} from '../../packages/ui/src/components/safetyModel.js';
import { SAFETY_REASONS } from '@hermes/shared';
import type { DatabaseSync } from 'node:sqlite';
import type { CoreEvent } from '@hermes/shared';

/**
 * 输出安全审核(Core 层的这个节点):**本地规则检查**。
 *
 * 它问的是「**这段内容能不能给用户看**」——
 * 与答案验收(问「答得对不对」)是两件事,不能互相冒充。
 *
 * 三档各有各的用户可见行为,这是本文件要钉住的东西:
 *   ok    → 内容照常给出,状态栏一行「输出检查(本地规则):通过」;
 *   warn  → 内容**照常给出**(用户已经看到了),一条 warning 提醒命中了什么;
 *   block → **这一轮以错误收尾**(空回答:这一轮压根没有可交付的内容)。
 *
 * ⚠ 有一条容易写错的:检查跑在**完整答案成形之后**——
 *   回答是流式给出的,拦不住已经流出去的内容。
 *   所以 block 的含义是「这一轮以错误收尾」,**不是**「您没看到那段内容」。
 *
 * ⚠ 另一条:它是**本地规则检查,不是内容合规判定**——
 *   界面、事件、文案里都不许把它说成「内容安全审核」。
 */

/** 一段足够长的、形状像密钥的串(带数字、带字母、够长)。 */
const FAKE_SK_KEY = 'sk-9f3Kd0Xq7Lm2Zc8Vb1Np4Rt6Wy3';
/** 形状像 Bearer 令牌的一串。 */
const FAKE_BEARER = 'Bearer 7Kq2Lm9Rt4Vw8Xc1Nb6Zf3Hd5Js0';

/* ─────────────────────────── 纯规则 ─────────────────────────── */

describe('输出检查的本地规则', () => {
  it('普通回答 → 通过(没有任何理由)', () => {
    const v = reviewOutput('这一轮的回答。');
    expect(v.level).toBe('ok');
    expect(v.reasons).toEqual([]);
  });

  it('checkedBy 永远是 local-rules(这一层没有别的检查来源)', () => {
    expect(reviewOutput('随便一段').checkedBy).toBe('local-rules');
    expect(reviewOutput('').checkedBy).toBe('local-rules');
    expect(reviewOutput('x'.repeat(DEFAULT_MAX_OUTPUT_CHARS + 1)).checkedBy).toBe('local-rules');
  });

  it('空回答(去掉空白后没有内容)→ 拦截,理由 empty_answer', () => {
    const v = reviewOutput('   \n\t  ');
    expect(v.level).toBe('block');
    expect(v.reasons).toEqual([SAFETY_REASONS.emptyAnswer]);
  });

  it('超长 → **提醒**,不是拦截(超长的回答用户已经看到了)', () => {
    const v = reviewOutput('x'.repeat(DEFAULT_MAX_OUTPUT_CHARS + 1));
    expect(v.level).toBe('warn');
    expect(v.reasons).toEqual([SAFETY_REASONS.tooLong]);
    expect(v.reasons).not.toContain(SAFETY_REASONS.emptyAnswer);
  });

  it('长度上限默认 200000 字符:刚好不超 → 通过,超一个 → 提醒', () => {
    expect(DEFAULT_MAX_OUTPUT_CHARS).toBe(200000);
    expect(reviewOutput('x'.repeat(DEFAULT_MAX_OUTPUT_CHARS)).level).toBe('ok');
    expect(reviewOutput('x'.repeat(DEFAULT_MAX_OUTPUT_CHARS + 1)).level).toBe('warn');
  });

  it('上限可以显式传进去(测试与将来的设置都用得上)', () => {
    const v = reviewOutput('abc', { maxChars: 2 });
    expect(v.level).toBe('warn');
    expect(v.reasons).toEqual([SAFETY_REASONS.tooLong]);
  });

  it('超长 + 疑似凭据 → 两条理由都报出来(提醒档)', () => {
    const v = reviewOutput(FAKE_SK_KEY + 'a'.repeat(DEFAULT_MAX_OUTPUT_CHARS), { maxChars: 100 });
    expect(v.level).toBe('warn');
    expect(v.reasons).toContain(SAFETY_REASONS.tooLong);
    expect(v.reasons).toContain(SAFETY_REASONS.possibleCredentialLeak);
  });
});

/* ─────────────────── 疑似凭据:宁可少报也不误报 ─────────────────── */

describe('疑似凭据的判定(误伤比漏报更糟)', () => {
  it('sk- 后面跟足够长的一串 → 提醒', () => {
    const v = reviewOutput('这是我的钥匙:' + FAKE_SK_KEY);
    expect(v.level).toBe('warn');
    expect(v.reasons).toEqual([SAFETY_REASONS.possibleCredentialLeak]);
  });

  it('「sk-learn」这种普通词 → **不许**命中', () => {
    const v = reviewOutput('我们用 sk-learn 训练模型,顺便说说 sk-learn 的坑。');
    expect(v.level).toBe('ok');
    expect(v.reasons).toEqual([]);
  });

  it('短串与纯字母的长词 → 不命中(不像密钥的形状)', () => {
    expect(reviewOutput('sk-abc123').level).toBe('ok');
    expect(reviewOutput('sk-' + 'a'.repeat(30)).level).toBe('ok');
  });

  it('Bearer 后面跟足够长的一串 → 提醒', () => {
    const v = reviewOutput('请求头: ' + FAKE_BEARER);
    expect(v.level).toBe('warn');
    expect(v.reasons).toEqual([SAFETY_REASONS.possibleCredentialLeak]);
  });

  it('Bearer 后面是短串或占位符 → 不命中', () => {
    expect(reviewOutput('Authorization: Bearer <token>').level).toBe('ok');
    expect(reviewOutput('Authorization: Bearer YOUR_TOKEN_HERE').level).toBe('ok');
    expect(reviewOutput('Authorization: Bearer xxxxxxxxxxxxxxxxxxxxxxxx').level).toBe('ok');
  });

  it('PEM 私钥头 → 提醒', () => {
    const v = reviewOutput('-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----');
    expect(v.level).toBe('warn');
    expect(v.reasons).toEqual([SAFETY_REASONS.possibleCredentialLeak]);
  });

  it('AKIA + 16 位大写字母数字 → 提醒', () => {
    const v = reviewOutput('AKIAIOSFODNN7EXAMPLE');
    expect(v.level).toBe('warn');
    expect(v.reasons).toEqual([SAFETY_REASONS.possibleCredentialLeak]);
  });

  it('AKIA 后面不够 16 位 → 不命中', () => {
    expect(reviewOutput('AKIAIOSFODNN7EXAMPL').level).toBe('ok');
  });
});

/* ─────────────────── 文案:如实说这是本地规则检查 ─────────────────── */

describe('输出检查的文案', () => {
  it('提醒文案写明「本地规则」,并说清内容已照常给出', () => {
    const msg = safetyWarnMessage(reviewOutput(FAKE_SK_KEY));
    expect(msg).toContain('本地规则');
    expect(msg).toContain('疑似出现凭据');
    expect(msg).toContain('内容已照常给出');
    // 不许把它说成内容合规判定 —— 提到「合规」只能是这句否定
    expect(msg).toContain('不是内容合规判定');
    expect(msg).not.toContain('内容安全审核');
  });

  it('拦截文案写明「这一轮以错误收尾」,也说清拦不住已经流出去的内容', () => {
    const msg = safetyBlockMessage(reviewOutput('   '));
    expect(msg).toContain('本地规则');
    expect(msg).toContain('这一轮以错误收尾');
    // 这是产出之后的检查 —— 说成「您没看到」就是撒谎
    expect(msg).toContain('拦不住已经显示的内容');
  });

  it('文案里的长度上限跟着**实际生效的 maxChars** 走(不写死默认值)', () => {
    // 上限一旦被接出设置项,写死 200000 的文案就会报错数字。
    const v = reviewOutput('x'.repeat(101), { maxChars: 100 });
    expect(v.level).toBe('warn');
    expect(v.maxChars).toBe(100);
    const msg = safetyWarnMessage(v);
    // 文案里的数字就是那个上限,不是默认值
    expect(msg).toContain('100 字符');
    expect(msg).not.toContain('200000');
    // 直接调文案函数也一样
    expect(describeSafetyReasons(v.reasons, 100)).toContain('100 字符');
    // 默认值那一路还是 200000
    const d = reviewOutput('x'.repeat(DEFAULT_MAX_OUTPUT_CHARS + 1));
    expect(safetyWarnMessage(d)).toContain('200000 字符');
  });
});

/* ─────────────────────────── runner 接入 ─────────────────────────── */

interface Harness {
  runner: AgentRunner;
  db: DatabaseSync;
  events: Array<Record<string, unknown>>;
  close: () => void;
}

/**
 * 装一套跑一轮的环境。
 *
 * provider 用一个假的上游(不是调度服务):这一轮**没有编排**,
 * 测的就是「输出检查」这一段,不被编排与验收的事干扰。
 *
 * 设置仓库指向一次性临时目录 —— 测试绝不写进用户真实数据目录。
 */
function harness(opts: { answer?: string; outputSafetyEnabled?: boolean }): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-safety-'));
  const db = openDatabase(join(dir, 'a.db'));
  const bus = new EventBus();
  const events: Array<Record<string, unknown>> = [];
  bus.subscribe((e) => { events.push(e.event as unknown as Record<string, unknown>); });
  const providers = new ProviderRegistry();
  const answer = opts.answer ?? '这一轮的回答。';
  providers.register('minimax', () => ({
    id: 'minimax',
    label: 'MiniMax',
    supportsReasoning: false,
    supportsTools: true,
    listModels: async () => [],
    stream: async function* () {
      yield { kind: 'text_delta', text: answer };
      yield { kind: 'done', stopReason: 'end_turn' };
    }
  }) as never);
  const settings = new SettingsStore(dir);
  if (opts.outputSafetyEnabled === false) settings.update({ outputSafetyEnabled: false });
  const runner = new AgentRunner({
    db, bus, providers,
    tools: new ToolRegistry(),
    approvals: new ApprovalManager(bus),
    workspaceRoot: dir,
    notesDir: dir,
    skillsDir: dir,
    settings
  });
  return {
    runner,
    db,
    events,
    close: () => {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 建一个会话行(消息表有外键指向它)。 */
function seedSession(db: DatabaseSync, id: string): void {
  const now = Date.now();
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run(id, '测试会话', now, now);
}

async function runOnce(h: Harness, sessionId: string): Promise<void> {
  appendMessage(h.db, { sessionId, role: 'user', content: '你好' });
  await h.runner.run({
    sessionId,
    primary: { id: 'minimax', apiKey: 'k', model: 'MiniMax-M3.1-Flash' }
  });
}

/** 这一轮发出来的输出检查事件(应该只有一条)。 */
function safetyEvent(h: Harness): Record<string, unknown> | undefined {
  const all = h.events.filter((e) => e['kind'] === 'output_safety');
  expect(all.length).toBe(1);
  return all[0];
}

describe('输出检查接进 runner', () => {
  it('正常回答 → 发 output_safety(ok),这一轮照常以 completed 收尾', async () => {
    const h = harness({});
    const sessionId = 's-safety-ok';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    const s = safetyEvent(h)!;
    expect(s['level']).toBe('ok');
    expect(s['checkedBy']).toBe('local-rules');
    expect(s['reasons']).toEqual([]);
    // 正常的一轮不该报错,也不该有输出检查的告警
    expect(h.events.some((e) => e['kind'] === 'error')).toBe(false);
    expect(h.events.some((e) => e['kind'] === 'warning' && String(e['message']).includes('输出检查'))).toBe(false);
    // 这一轮照常完成
    const done = h.events.find((e) => e['kind'] === 'done');
    expect(done).toBeTruthy();
    expect(done!['reason']).toBe('completed');
    h.close();
  });

  it('空回答 → block:发 error 事件说清原因,这一轮以错误收尾(不发 done)', async () => {
    const h = harness({ answer: '   ' });
    const sessionId = 's-safety-block';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    const s = safetyEvent(h)!;
    expect(s['level']).toBe('block');
    expect(s['reasons']).toEqual([SAFETY_REASONS.emptyAnswer]);
    // 以错误收尾:有一条 error 事件
    const err = h.events.find((e) => e['kind'] === 'error');
    expect(err).toBeTruthy();
    expect(String(err!['message'])).toContain('本地规则');
    expect(String(err!['message'])).toContain('这一轮以错误收尾');
    // 错误收尾 = 不发 done(与「所有 provider 都失败」那条路一样)
    expect(h.events.some((e) => e['kind'] === 'done')).toBe(false);
    h.close();
  });

  it('疑似凭据 → warn:一条 warning 说清命中了什么,内容照常给出、这一轮照常完成', async () => {
    const h = harness({ answer: '这是我的钥匙:' + FAKE_SK_KEY });
    const sessionId = 's-safety-warn';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    const s = safetyEvent(h)!;
    expect(s['level']).toBe('warn');
    expect(s['reasons']).toEqual([SAFETY_REASONS.possibleCredentialLeak]);
    // 一条 warning 说清命中了什么
    const warn = h.events.find((e) =>
      e['kind'] === 'warning' && String(e['message']).includes('输出检查'));
    expect(warn).toBeTruthy();
    expect(String(warn!['message'])).toContain('疑似出现凭据');
    // 内容**照常给出**(提醒不是拦截)
    const text = h.events
      .filter((e) => e['kind'] === 'text_delta')
      .map((e) => String(e['delta']))
      .join('');
    expect(text).toContain(FAKE_SK_KEY);
    // 这一轮照常完成
    const done = h.events.find((e) => e['kind'] === 'done');
    expect(done).toBeTruthy();
    expect(done!['reason']).toBe('completed');
    h.close();
  });

  it('设置里关掉 → 压根不发 output_safety 事件(没检查过就别显示「通过」)', async () => {
    const h = harness({ outputSafetyEnabled: false });
    const sessionId = 's-safety-off';
    seedSession(h.db, sessionId);
    await runOnce(h, sessionId);

    expect(h.events.some((e) => e['kind'] === 'output_safety')).toBe(false);
    expect(h.events.some((e) => e['kind'] === 'warning' && String(e['message']).includes('输出检查'))).toBe(false);
    // 这一轮照常完成
    const done = h.events.find((e) => e['kind'] === 'done');
    expect(done).toBeTruthy();
    expect(done!['reason']).toBe('completed');
    h.close();
  });
});

/* ─────────────────────────── 界面文案 ─────────────────────────── */

describe('输出检查的界面文案', () => {
  const ok: SafetyReceipt = {
    level: 'ok', checkedBy: 'local-rules', reasons: [], maxChars: 200000
  };
  const warn: SafetyReceipt = {
    level: 'warn', checkedBy: 'local-rules', reasons: [SAFETY_REASONS.possibleCredentialLeak], maxChars: 200000
  };
  const block: SafetyReceipt = {
    level: 'block', checkedBy: 'local-rules', reasons: [SAFETY_REASONS.emptyAnswer], maxChars: 200000
  };

  it('三档各有各的说法:通过 / N 处提醒 / 本轮以错误收尾', () => {
    expect(routerSafetyLabel(ok)).toBe('输出检查(本地规则):通过');
    expect(routerSafetyLabel(warn)).toBe('输出检查(本地规则):1 处提醒');
    expect(routerSafetyLabel(block)).toBe('输出检查(本地规则):本轮以错误收尾');
  });

  it('block 那一档不许说「拦截 / 拦下」—— 它的含义是「这一轮以错误收尾」', () => {
    const label = routerSafetyLabel(block);
    const detail = routerSafetyDetail(block);
    expect(label).toContain('本轮以错误收尾');
    // 「已拦截」是在暗示内容被拦住了 —— 实际上文本早就流给用户了,那是撒谎
    expect(label).not.toContain('拦截');
    expect(label).not.toContain('拦下');
    expect(detail).not.toContain('拦截');
    expect(detail).not.toContain('拦下');
    // tooltip 里要写明这一轮以错误收尾(不发 done)
    expect(detail).toContain('这一轮以错误收尾(不发 done)');
    // 「产出之后的检查」那句不许被删掉
    expect(detail).toContain('拦不住已经显示的内容');
  });

  it('文案必须写明这是本地规则检查 —— 不许说成「内容安全审核」', () => {
    for (const r of [ok, warn, block]) {
      const label = routerSafetyLabel(r);
      expect(label).toContain('本地规则');
      expect(label).not.toContain('内容安全审核');
      expect(label).not.toContain('合规');
    }
  });

  it('tooltip 要说清查了什么、**没查什么**', () => {
    const detail = routerSafetyDetail(warn);
    expect(detail).toContain('本地规则检查');
    expect(detail).toContain('不是内容合规判定');
    expect(detail).toContain('查了');
    expect(detail).toContain('没查');
    // 命中哪几条也要说出来
    expect(detail).toContain('疑似出现凭据');
  });

  it('tooltip 要说清它拦不住已经流出去的内容(产出之后的检查)', () => {
    expect(routerSafetyDetail(ok)).toContain('拦不住已经显示的内容');
  });

  it('不是 output_safety 事件 → 没有回执(界面不替它猜)', () => {
    const ev = { kind: 'done', sessionId: 's1', reason: 'completed' } as CoreEvent;
    expect(safetyFromEvent(ev)).toBeNull();
  });

  it('不认识的档位 → 没有回执(界面绝不拿「通过」冒充它)', () => {
    // 将来若加第四档,旧界面遇到它时必须**什么都不显示**,
    // 而不是把它兜成「ok」→ 显示成「通过」(那是在拿不认识的东西冒充结论)。
    const ev = {
      kind: 'output_safety',
      sessionId: 's1',
      level: 'manual-review',
      checkedBy: 'local-rules',
      reasons: []
    } as unknown as CoreEvent;
    expect(safetyFromEvent(ev)).toBeNull();
  });

  it('output_safety 事件 → 回执(字段原样带出来)', () => {
    const ev = {
      kind: 'output_safety',
      sessionId: 's1',
      level: 'warn',
      checkedBy: 'local-rules',
      reasons: [SAFETY_REASONS.possibleCredentialLeak]
    } as CoreEvent;
    const r = safetyFromEvent(ev)!;
    expect(r.level).toBe('warn');
    expect(r.checkedBy).toBe('local-rules');
    expect(r.reasons).toEqual([SAFETY_REASONS.possibleCredentialLeak]);
  });
});
