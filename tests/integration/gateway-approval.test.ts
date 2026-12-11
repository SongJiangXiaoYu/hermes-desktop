import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startCore, type CoreHandle } from '@hermes/core';
import { TelegramAdapter } from '@hermes/core/gateway/telegram';
import type { GatewayManager } from '@hermes/core/gateway/manager';

function startFakeTelegram() {
  const sent: Array<{ path: string; body: any }> = [];
  let updates: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      sent.push({ path: req.url ?? '', body });
      const send = (obj: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url?.includes('/sendMessage')) {
        send({ ok: true, result: { message_id: sent.length, chat: { id: body.chat_id }, text: body.text } });
        return;
      }
      if (req.url?.includes('/getUpdates')) {
        const offset = Number(new URL(req.url, 'http://x').searchParams.get('offset') ?? '0');
        send({ ok: true, result: updates.filter((u) => u.update_id >= offset) });
        return;
      }
      send({ ok: false, error_code: 404, description: 'Not Found' });
    });
  });
  return new Promise<{
    url: string; sent: typeof sent; push: (u: unknown) => void; close: () => void;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      resolve({
        url: 'http://127.0.0.1:' + port,
        sent,
        push: (u) => { updates.push(u); },
        close: () => server.close()
      });
    });
  });
}

let updateSeq = 0;
const nextUpdateId = (): number => ++updateSeq;

const waitFor = async (fn: () => boolean, timeout = 8000): Promise<boolean> => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return fn();
};

describe('网关审批路由(规格 §6.6)', () => {
  let core: CoreHandle;
  let tg: Awaited<ReturnType<typeof startFakeTelegram>>;
  let dir: string;
  let manager: GatewayManager;
  /** 被"执行"过的 shell 命令(假工具,不会真的跑) */
  let executed: string[];
  /** 每轮 provider 收到的消息,用来检查回喂给 Agent 的拒绝理由 */
  let seenRequests: any[];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-gwappr-'));
    tg = await startFakeTelegram();
    core = await startCore({
      dbFile: join(dir, 'gw.db'),
      credentialsDir: join(dir, 'creds'),
      workspaceRoot: dir
    });
    core.credentials.set('minimax', 'test-key');

    executed = [];
    seenRequests = [];
    // 假 shell 工具:只记录,不真的执行任何命令
    core.tools.register({
      name: 'shell',
      description: '执行命令',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
      defaultTier: 'ask',
      execute: async (args) => {
        executed.push(String(args['command'] ?? ''));
        return { ok: true, output: '命令已执行' };
      }
    });

    const NL = String.fromCharCode(10);
    const done = new Set<string>();
    core.providers.register('minimax', () => ({
      id: 'minimax', label: 'MiniMax', supportsReasoning: true, supportsTools: true,
      listModels: async () => [],
      stream: async function* (req: any) {
        seenRequests.push(req);
        const all = JSON.stringify(req.messages ?? []);
        const first = String(req.messages?.[0]?.content ?? '');
        if (!done.has(first)) {
          done.add(first);
          const cmd = all.includes('危险') ? 'rm -rf /' : 'npm run build';
          yield { kind: 'tool_call_end', id: 't1', name: 'shell', input: { command: cmd } };
          yield { kind: 'done', stopReason: 'tool_use' };
          return;
        }
        yield { kind: 'text_delta', text: '我知道了' };
        yield { kind: 'done', stopReason: 'end_turn' };
      }
    }) as never);

    const adapter = new TelegramAdapter({ token: 'tok', baseUrl: tg.url });
    manager = core.gateway;
    manager.register(adapter);
  });

  afterAll(async () => {
    manager?.stop();
    tg?.close();
    await core?.close();
  });

  const sendFromTelegram = async (chatId: string, userId: string, text: string) => {
    tg.push({
      update_id: nextUpdateId(),
      message: { message_id: 1, chat: { id: chatId }, from: { id: userId, username: 'u' + userId }, text }
    });
    await manager.pollOnce();
  };

  it('ask 档在网关来源下默认自动拒绝,并把理由回喂给 Agent', async () => {
    executed = [];
    manager.setConfig({ remoteApproval: false, allowlist: [] });
    await sendFromTelegram('1001', '99', '普通任务');

    const got = await waitFor(() =>
      seenRequests.some((r) => JSON.stringify(r.messages ?? []).includes('需要桌面端批准'))
    );
    expect(got).toBe(true);
    expect(executed).toEqual([]);
  });

  it('dangerous 档网关侧永远不批准', async () => {
    executed = [];
    manager.setConfig({ remoteApproval: true, allowlist: ['99'] });
    await sendFromTelegram('1002', '99', '危险任务');

    const got = await waitFor(() =>
      seenRequests.some((r) => JSON.stringify(r.messages ?? []).includes('危险操作必须在桌面端确认'))
    );
    expect(got, 'requests=' + seenRequests.length + ' last=' + JSON.stringify(seenRequests.slice(-1))).toBe(true);
    expect(executed).toEqual([]);
    // 网关侧也不该发出批准按钮
    const cards = tg.sent.filter((s) => s.body?.reply_markup);
    expect(cards.length).toBe(0);
  });

  it('远程审批开启 + 白名单内用户批准 → 放行执行', async () => {
    executed = [];
    manager.setConfig({ remoteApproval: true, allowlist: ['99'] });
    await sendFromTelegram('1003', '99', '需要批准的任务');

    // 等审批卡片推出去,取出里面的 approvalId
    const cardsBefore = tg.sent.filter((s) => s.body?.reply_markup).length;
    const cardOk = await waitFor(() =>
      tg.sent.filter((s) => s.body?.reply_markup).length > cardsBefore
    );
    expect(cardOk).toBe(true);
    const card = tg.sent.filter((s) => s.body?.reply_markup).pop()!;
    const cbData = card.body.reply_markup.inline_keyboard[0][0].callback_data as string;
    expect(cbData.startsWith('ap:')).toBe(true);

    // 用户点了「批准一次」
    tg.push({
      update_id: nextUpdateId(),
      callback_query: {
        id: 'cb1',
        from: { id: 99, username: 'u99' },
        data: cbData,
        message: { message_id: 2, chat: { id: '1003' }, text: '需要你批准一次操作' }
      }
    });
    await manager.pollOnce();

    const done = await waitFor(() => executed.length > 0);
    expect(done).toBe(true);
    expect(executed[0]).toBe('npm run build');
  });

  it('白名单外的用户批准无效,工具不执行', async () => {
    executed = [];
    manager.setConfig({ remoteApproval: true, allowlist: ['99'] });
    // 白名单内的用户(99)提交任务,拿到审批卡片 —— 入站消息现在也走白名单,
    // 所以任务必须由白名单内的人发起;这里要测的是"白名单外的批准无效"。
    await sendFromTelegram('1004', '99', '另一个用户的任务');

    const cardsBefore = tg.sent.filter((s) => s.body?.reply_markup).length;
    const cardOk = await waitFor(() =>
      tg.sent.filter((s) => s.body?.reply_markup).length > cardsBefore
    );
    expect(cardOk).toBe(true);
    const card = tg.sent.filter((s) => s.body?.reply_markup).pop()!;
    const cbData = card.body.reply_markup.inline_keyboard[0][0].callback_data as string;

    // 白名单外的用户(77)来点批准 → 无效
    tg.push({
      update_id: nextUpdateId(),
      callback_query: {
        id: 'cb2',
        from: { id: 77, username: 'u77' },
        data: cbData,
        message: { message_id: 3, chat: { id: '1004' }, text: '需要你批准一次操作' }
      }
    });
    await manager.pollOnce();

    // 用户被告知不在白名单
    const warned = await waitFor(() =>
      tg.sent.some((s) => String(s.body?.text ?? '').includes('不在远程批准白名单'))
    );
    expect(warned, 'sent=' + JSON.stringify(tg.sent.map((x) => x.body?.text ?? x.body))).toBe(true);
    expect(executed).toEqual([]);
  });

  it('白名单外的用户连任务都发不起来(入站消息也走白名单)', async () => {
    executed = [];
    manager.setConfig({ remoteApproval: true, allowlist: ['99'] });
    const cardsBefore = tg.sent.filter((s) => s.body?.reply_markup).length;
    await sendFromTelegram('1005', '77', '不该被执行的任务');

    // 用户被拒绝,且不产生新的审批卡片
    const warned = await waitFor(() =>
      tg.sent.some((s) => String(s.body?.text ?? '').includes('不在白名单'))
    );
    expect(warned).toBe(true);
    expect(tg.sent.filter((s) => s.body?.reply_markup).length).toBe(cardsBefore);
    expect(executed).toEqual([]);
  });
});
