import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROUTER_HANDSHAKE_TYPE, type RouterHandshake } from '@hermes/router-core';
import { runServe } from '../../apps/router/src/serve.js';
import { parseArgs } from '../../apps/router/src/args.js';
import { LOCAL_ACCOUNT_LABEL, LOCAL_ACCOUNT_QUOTA_USD } from '../../apps/router/src/constants.js';

/**
 * 本地模式:宿主进程(桌面应用)内嵌调度服务时用的那一套。
 *
 * 契约就一行:stdout 首行是一行 JSON 握手,里面有端口与令牌。
 * 宿主读首行就能用 —— 不用人复制粘贴令牌,也不用再开一个命令去签。
 *
 * 这几条必须钉死:握手行解析不了、令牌不能用、令牌不轮换,
 * 桌面端就会拿着一个失效的令牌去请求,用户看到的是「未授权」,
 * 而根因在几百行之外。
 */

interface Started {
  lines: string[];
  notes: string[];
  close: () => Promise<void>;
  handshake: RouterHandshake | null;
}

/** 起一次 serve,收下它写的每一行。端口传 0,让系统分配 —— 不抢固定端口。 */
async function startServe(opts: {
  dbFile: string;
  handshake: boolean;
  host?: string;
  label?: string;
}): Promise<Started> {
  const lines: string[] = [];
  const notes: string[] = [];
  const res = await runServe(
    {
      dbFile: opts.dbFile,
      port: 0,
      host: opts.host ?? '127.0.0.1',
      handshake: opts.handshake,
      label: opts.label
    },
    {
      write: (line) => lines.push(line),
      note: (line) => notes.push(line)
    }
  );
  return {
    lines,
    notes,
    handshake: res.handshake,
    close: () => res.router.close()
  };
}

function parseHandshake(lines: string[]): RouterHandshake {
  const first = lines[0] ?? '';
  const parsed = JSON.parse(first) as RouterHandshake;
  return parsed;
}

describe('本地模式的握手', () => {
  it('stdout 首行是一行能解析的 JSON 握手,字段齐全', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yueya-local-'));
    const dbFile = join(dir, 'router.db');
    const s = await startServe({ dbFile, handshake: true });
    try {
      expect(s.lines.length).toBeGreaterThan(0);
      const hs = parseHandshake(s.lines);
      expect(hs.type).toBe(ROUTER_HANDSHAKE_TYPE);
      expect(hs.host).toBe('127.0.0.1');
      expect(hs.port).toBeGreaterThan(0);
      expect(hs.token.startsWith('yy_')).toBe(true);
      expect(hs.db).toBe(dbFile);
      expect(hs.version).not.toBe('');
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('握手里的令牌真的能用(拿它查余额能通)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yueya-local-'));
    const dbFile = join(dir, 'router.db');
    const s = await startServe({ dbFile, handshake: true });
    try {
      const hs = parseHandshake(s.lines);
      const res = await fetch('http://' + hs.host + ':' + hs.port + '/v1/balance', {
        headers: { authorization: 'Bearer ' + hs.token }
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; data: { quota_usd: number } };
      expect(body.ok).toBe(true);
      // 本地账号花的是用户自己的钱,额度只是兜底 —— 不是商业限额。
      expect(body.data.quota_usd).toBe(LOCAL_ACCOUNT_QUOTA_USD);
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('同一个库再起一次:账号复用,令牌换新的,旧令牌立刻作废', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yueya-local-'));
    const dbFile = join(dir, 'router.db');
    const first = await startServe({ dbFile, handshake: true });
    const hs1 = parseHandshake(first.lines);
    await first.close();

    const second = await startServe({ dbFile, handshake: true });
    try {
      const hs2 = parseHandshake(second.lines);
      // 账号复用:账本里还是那一条账号(不是每次启动多一条)。
      const conn = new DatabaseSync(dbFile);
      try {
        const rows = conn.prepare('SELECT label, quota_usd FROM accounts').all() as Array<{
          label: string;
          quota_usd: number;
        }>;
        expect(rows.length).toBe(1);
        expect(rows[0]!.label).toBe(LOCAL_ACCOUNT_LABEL);
        expect(rows[0]!.quota_usd).toBe(LOCAL_ACCOUNT_QUOTA_USD);
      } finally {
        conn.close();
      }

      // 令牌轮换:新的不一样。
      expect(hs2.token).not.toBe(hs1.token);
      // 旧令牌立刻作废 —— 上一轮流出去的令牌这轮用不了了。
      const res = await fetch('http://' + hs2.host + ':' + hs2.port + '/v1/balance', {
        headers: { authorization: 'Bearer ' + hs1.token }
      });
      expect(res.status).toBe(401);
    } finally {
      await second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('监听 0.0.0.0 时,握手给的是能连的回环地址(不是 0.0.0.0)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yueya-local-'));
    const s = await startServe({ dbFile: join(dir, 'router.db'), handshake: true, host: '0.0.0.0' });
    try {
      const hs = parseHandshake(s.lines);
      expect(hs.host).toBe('127.0.0.1');
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('普通模式还是老样子写人类可读的那行,不是 JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yueya-local-'));
    const s = await startServe({ dbFile: join(dir, 'router.db'), handshake: false });
    try {
      expect(s.handshake).toBeNull();
      expect(s.lines[0]).toContain('yueya-router 已启动');
      expect(() => JSON.parse(s.lines[0] ?? '')).toThrow();
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});

describe('握手模式的参数', () => {
  it('--handshake 是开关,不跟取值', () => {
    const r = parseArgs(['--handshake']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.args.handshake).toBe(true);
  });

  it('--handshake=false 不开握手', () => {
    const r = parseArgs(['--handshake=false']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.args.handshake).toBe(false);
  });

  it('--handshake=乱写要报错(不能默默当成 true)', () => {
    const r = parseArgs(['--handshake=乱写']);
    expect(r.ok).toBe(false);
  });

  it('不写 --handshake 就是没开', () => {
    const r = parseArgs(['--port', '0']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.args.handshake).toBeUndefined();
  });
});
