#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPlatform } from './server.js';

/**
 * 平台进程的命令行入口。
 *
 *   node dist/platform.js serve [--db <账本路径>] [--port <端口>] [--host <地址>]
 *
 * 账本默认是调度服务用的那一份(apps/router/data/router.db)——
 * 平台与调度服务直连同一个库,账本是唯一真源。
 */

interface CliArgs {
  command: string;
  db?: string;
  port?: number;
  host?: string;
}

const KNOWN_FLAGS = ['db', 'port', 'host'];

function parseArgs(argv: string[]): { ok: true; args: CliArgs } | { ok: false; error: string } {
  const out: CliArgs = { command: argv[0] ?? 'serve' };
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (!token.startsWith('--')) {
      return { ok: false, error: '无法识别的参数: ' + token };
    }
    const eq = token.indexOf('=');
    const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    if (!KNOWN_FLAGS.includes(name)) {
      return { ok: false, error: '无法识别的参数: --' + name };
    }
    const value = eq >= 0 ? token.slice(eq + 1) : argv[i + 1];
    if (value === undefined || (eq < 0 && value.startsWith('--'))) {
      return { ok: false, error: '参数 --' + name + ' 缺少取值' };
    }
    if (eq < 0) i++;
    if (name === 'db') out.db = value;
    else if (name === 'host') out.host = value;
    else {
      const port = Number(value);
      if (!Number.isFinite(port) || port < 0 || port > 65535) {
        return { ok: false, error: '--port 必须是一个合法端口,当前是: ' + value };
      }
      out.port = port;
    }
  }
  return { ok: true, args: out };
}

/** 账本默认路径:调度服务用的那一份。 */
export function defaultDbFile(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const beside = resolve(moduleDir, '../../router/data/router.db');
  if (existsSync(beside)) return beside;
  const fromCwd = resolve(process.cwd(), 'apps/router/data/router.db');
  if (existsSync(fromCwd)) return fromCwd;
  return beside;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error('[yueya-platform] ' + parsed.error);
    process.exit(2);
    return;
  }
  const args = parsed.args;
  if (args.command !== 'serve') {
    console.error('[yueya-platform] 未知命令: ' + args.command + '(只有 serve)');
    process.exit(2);
    return;
  }
  const dbFile = args.db ? resolve(process.cwd(), args.db) : defaultDbFile();
  const platform = await startPlatform({
    dbFile,
    ...(args.port === undefined ? {} : { port: args.port }),
    ...(args.host === undefined ? {} : { host: args.host })
  });
  console.log('[yueya-platform] 已启动: http://127.0.0.1:' + platform.port);
  console.log('[yueya-platform] 账本文件: ' + dbFile);
  if ((process.env['YUEYA_PLATFORM_TOKEN'] ?? '').trim() === '') {
    console.warn(
      '[yueya-platform] 警告:未配置 YUEYA_PLATFORM_TOKEN,所有管理端点都会返回 401'
    );
  }
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[yueya-platform] 启动失败: ' + message);
  process.exit(1);
});
