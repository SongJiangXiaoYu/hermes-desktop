import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { dirname, join } from 'node:path';
import { ROUTER_HANDSHAKE_TYPE, type RouterHandshake } from '@hermes/router-core';

export interface RouterSupervisorEvents {
  'router-ready': (info: RouterHandshake) => void;
  'router-exit': (code: number | null) => void;
}

type HandlerMap = {
  [K in keyof RouterSupervisorEvents]: Set<RouterSupervisorEvents[K]>;
};

const ROUTER_LOG = join(
  process.env.LOCALAPPDATA ?? '.',
  'HermesCore',
  'logs',
  'router.log'
);
function writeRouterLog(msg: string): void {
  try {
    mkdirSync(dirname(ROUTER_LOG), { recursive: true });
    appendFileSync(ROUTER_LOG, msg + '\n');
  } catch {
    // 日志失败不影响主流程
  }
}

/**
 * 调度服务(yueya-router)的受管子进程。
 *
 * 与 CoreSupervisor 同一套路:spawn 子进程,读 stdout 首行 JSON 握手,
 * 拿到端口与令牌。
 *
 * 握手那一行由调度服务自己打印(见 apps/router 的 serve --handshake):
 * 它自签发/轮换本地账号的令牌,明文只出现在那一行里 ——
 * 用户不用在终端里复制粘贴,也不用在任何地方手填令牌。
 */
export class RouterSupervisor {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private readonly handlers: HandlerMap = {
    'router-ready': new Set(),
    'router-exit': new Set()
  };

  constructor(
    private readonly routerEntry: string,
    /** 账本文件路径(桌面端数据目录下) */
    private readonly dbFile: string,
    /** 传给调度服务的环境变量(各家上游密钥等) */
    private readonly extraEnv: Record<string, string> = {}
  ) {}

  on<K extends keyof RouterSupervisorEvents>(event: K, cb: RouterSupervisorEvents[K]): void {
    this.handlers[event].add(cb);
  }

  private emit<K extends keyof RouterSupervisorEvents>(
    event: K,
    ...args: Parameters<RouterSupervisorEvents[K]>
  ): void {
    for (const fn of this.handlers[event]) {
      (fn as (...a: unknown[]) => void)(...args);
    }
  }

  async start(): Promise<RouterHandshake> {
    const child = spawn(
      process.execPath,
      [
        this.routerEntry,
        'serve',
        '--handshake',
        '--port',
        '0',
        '--db',
        this.dbFile,
        // 桌面端内嵌的这一套是「本地模式」:花的是用户自己的上游 key 的钱,
        // 路由开销照实计入额度。写出来而不是靠默认值,默认值改了也不会悄悄变。
        '--billing-mode',
        'local'
      ],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          ...this.extraEnv
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }
    );
    this.child = child;

    const ready = new Promise<RouterHandshake>((resolve, reject) => {
      const rl = createInterface({ input: child.stdout });
      let first = true;
      rl.on('line', (line) => {
        if (!first) return;
        first = false;
        try {
          const hs = JSON.parse(line) as RouterHandshake;
          if (hs.type !== ROUTER_HANDSHAKE_TYPE) throw new Error('握手类型不符');
          if (!hs.port || !hs.token) throw new Error('握手里没有端口或令牌');
          resolve(hs);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      child.once('exit', (code) => {
        reject(new Error('调度服务启动失败,退出码 ' + code));
        this.emit('router-exit', code);
      });
    });

    child.stderr.on('data', (d: Buffer) => {
      writeRouterLog('[stderr] ' + d.toString());
    });
    child.stdout.on('data', (d: Buffer) => {
      writeRouterLog('[stdout] ' + d.toString());
    });
    child.on('error', (e) => { writeRouterLog('[error] ' + e.message); });

    const info = await ready;
    this.emit('router-ready', info);
    return info;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    child.kill();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
}
