import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, type CoreHandle } from '@hermes/core';
import {
  realModelSkipReason,
  resolveRealModelToken,
  shouldRunRealModel
} from '../helpers/real-model-token.js';

/**
 * 真实模型端到端验收。
 *
 * 打的是**真模型**:MiniMax 的 Anthropic 兼容端点,真流式、真工具调用。
 * 没有可用凭据时整组跳过 —— 不拿假 provider 冒充真验收。
 *
 * 凭据来源:**只有显式的环境变量** HERMES_REAL_MODEL_TOKEN
 * (可选 HERMES_REAL_MODEL=1 表示"我知道这组用例会打生产端点")。
 *
 * 这里**不再**回退去读 MiniMax Code 自己的登录态:那会让每一次 `npx vitest run`
 * 都打生产端点、烧用户账号额度,还占住约 31 秒把并行池饿死
 * (表现成几个**随机**转红的文件 —— 被饿死的是受害者,不是它们自己慢)。
 * 判定抽成纯函数放在 tests/helpers/real-model-token.ts,
 * 护栏单测在 tests/unit/test-hygiene.test.ts。
 *
 * 端点:MiniMax Code 用的就是 agent.minimax.cn/mavis/api/v1/llm(Anthropic 协议),
 * 适配器会自己补 /v1/messages。
 */
const REAL_BASE = 'https://agent.minimax.cn/mavis/api/v1/llm';
const REAL_MODEL = 'MiniMax-M3.1-Flash';

const TOKEN = resolveRealModelToken(process.env);
const RUN_REAL_MODEL = shouldRunRealModel(process.env);

let core: CoreHandle;
let base: string;
let auth: () => Record<string, string>;
let workspace: string;
/** 事件总线上的全部事件 —— 失败时打印,看模型到底报了什么 */
const events: string[] = [];

interface MsgRow {
  role: string;
  content: string;
  toolName?: string;
  toolOk?: boolean;
}

async function newSession(): Promise<string> {
  const res = await fetch(base + '/api/sessions', {
    method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json' },
    body: JSON.stringify({ title: '真实模型验收' })
  });
  const body = await res.json() as { data: { id: string } };
  return body.data.id;
}

async function messages(sessionId: string): Promise<MsgRow[]> {
  const res = await fetch(base + '/api/sessions/' + sessionId + '/messages', { headers: auth() });
  const body = await res.json() as { ok: boolean; error?: string; data: MsgRow[] };
  // 这个路由的 data 直接就是消息数组(不是 {messages:[...]})
  return Array.isArray(body.data) ? body.data : [];
}

/** 发一条消息,等这一轮跑完(助手文本落库即视为跑完) */
async function chat(
  sessionId: string,
  content: string,
  opts: { waitForTool?: boolean; timeoutMs?: number } = {}
): Promise<MsgRow[]> {
  const res = await fetch(base + '/api/sessions/' + sessionId + '/chat', {
    method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json' },
    body: JSON.stringify({ content, provider: 'minimax', model: REAL_MODEL, effort: 'low' })
  });
  expect(res.status).toBe(202);

  const deadline = Date.now() + (opts.timeoutMs ?? 120000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200));
    const msgs = await messages(sessionId);
    if (opts.waitForTool) {
      // 等到出现工具结果,且之后还有一条助手文本(说明模型把工具结果接上了)
      const toolDone = msgs.some((m) => m.role === 'tool');
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && !m.toolName);
      if (toolDone && lastAssistant && lastAssistant.content) return msgs;
    } else {
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && !m.toolName);
      if (lastAssistant && lastAssistant.content) return msgs;
    }
  }
  return messages(sessionId);
}

/**
 * 这条**不受上面那组跳过影响**:它把"为什么跳过"钉下来。
 *
 * 整组被跳过时,报告里只有一句 "skipped" —— 那是没有交代的降级。
 * 理由必须说清楚:是「没显式要求跑真模型」,不是出了什么岔子。
 *
 * 用 process.stdout.write 而不是 console.log:vitest 的默认 reporter
 * **完全不打印** console 输出,直写才会出现在跑测试的输出里。
 */
it('真模型验收默认不跑:没显式要求跑真模型,就不打生产端点', () => {
  if (RUN_REAL_MODEL) {
    expect(shouldRunRealModel(process.env)).toBe(true);
    return;
  }
  expect(shouldRunRealModel(process.env)).toBe(false);
  expect(realModelSkipReason(process.env)).toContain('没显式要求跑真模型');
  process.stdout.write('    <跳过> 真实模型端到端(MiniMax):' + realModelSkipReason(process.env) + '\n');
});

describe.skipIf(!RUN_REAL_MODEL)('真实模型端到端(MiniMax)', () => {
  // 这两个钩子**必须在组内**:它们起 core、配真实端点与真实凭据 ——
  // 只在真模型这组真跑的时候才该发生。
  // 放在文件层级的话,只要文件里有**任何**一条用例在跑,钩子就会跟着跑
  // (哪怕那组已经被跳过),于是会拿空凭据去配真实端点,留下一句看不懂的 400。
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-real-'));
    workspace = join(dir, 'ws');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'probe.txt'), '月牙桥边 Agent 真实模型验收探针。', 'utf8');

    core = await startCore({
      dbFile: join(dir, 'real-model.db'),
      credentialsDir: join(dir, 'creds'),
      skillsDir: join(dir, 'skills'),
      workspaceRoot: workspace
    });
    base = 'http://127.0.0.1:' + core.port;
    auth = () => ({ authorization: 'Bearer ' + core.token });

    core.bus.subscribe((envelope) => {
      const e = envelope.event as Record<string, unknown>;
      events.push(String(e.kind) + ' ' + JSON.stringify(e).slice(0, 300));
    });

    // 配真实端点与真实凭据
    const cred = await fetch(base + '/api/credentials/minimax', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: TOKEN, baseUrl: REAL_BASE })
    });
    expect(cred.status).toBe(200);

    await fetch(base + '/api/settings', {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ defaultProvider: 'minimax', defaultModel: REAL_MODEL })
    });
  });

  afterAll(async () => {
    await core?.close();
  });

  it('真对话:模型真的回了一段话', async () => {
    const sid = await newSession();
    const msgs = await chat(sid, '用一句话回答:1+1 等于几?');
    const answer = [...msgs].reverse().find((m) => m.role === 'assistant' && !m.toolName);
    if (!answer) {
      console.log('    <事件> ' + events.slice(-8).join(' || '));
      console.log('    <消息> ' + JSON.stringify(msgs).slice(0, 600));
    }
    expect(answer, '没拿到助手回复').toBeTruthy();
    expect(answer!.content.length).toBeGreaterThan(0);
    console.log('    <模型回复> ' + answer!.content.slice(0, 120).replace(/\n/g, ' '));
  }, 180000);

  it('真工具调用:模型自己调了 read_file 并把内容接上', async () => {
    const sid = await newSession();
    const msgs = await chat(
      sid,
      '请用 read_file 工具读取工作目录下的 probe.txt,把文件内容原样告诉我。',
      { waitForTool: true }
    );
    const toolCall = msgs.find((m) => m.role === 'assistant' && m.toolName === 'read_file');
    expect(toolCall, '模型没有调用 read_file').toBeTruthy();
    const toolResult = msgs.find((m) => m.role === 'tool' && m.toolName === 'read_file');
    expect(toolResult, '没有工具结果').toBeTruthy();
    expect(toolResult!.content).toContain('真实模型验收探针');
    const answer = [...msgs].reverse().find((m) => m.role === 'assistant' && !m.toolName);
    expect(answer!.content.length).toBeGreaterThan(0);
    console.log('    <工具结果> ' + toolResult!.content.slice(0, 80).replace(/\n/g, ' '));
    console.log('    <模型回复> ' + answer!.content.slice(0, 120).replace(/\n/g, ' '));
  }, 180000);

  it('凭据错了要如实报错,不能假装成功', async () => {
    await fetch(base + '/api/credentials/minimax', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-definitely-not-valid', baseUrl: REAL_BASE })
    });
    const sid = await newSession();
    const res = await fetch(base + '/api/sessions/' + sid + '/chat', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你好', provider: 'minimax', model: REAL_MODEL })
    });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 15000));
    const msgs = await messages(sid);
    const answer = [...msgs].reverse().find((m) => m.role === 'assistant' && !m.toolName);
    // 错凭据不该有正文回复;错误走事件总线,不落库
    expect(answer?.content ?? '').toBe('');
    // 恢复正确凭据,免得后面的用例受影响
    await fetch(base + '/api/credentials/minimax', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: TOKEN, baseUrl: REAL_BASE })
    });
  }, 120000);
});
