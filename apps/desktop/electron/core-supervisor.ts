import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';

const here = __dirname + '/';
import type { CoreHandshake } from '@hermes/shared';

export interface SupervisorEvents {
  'core-ready': (info: { port: number; token: string }) => void;
  'core-exit': (code: number | null) => void;
}

type HandlerMap = {
  [K in keyof SupervisorEvents]: Set<SupervisorEvents[K]>;
};

const CORE_LOG = join(
  process.env.LOCALAPPDATA ?? '.',
  'HermesCore',
  'logs',
  'core.log'
);
function writeCoreLog(msg: string): void {
  try {
    mkdirSync(dirname(CORE_LOG), { recursive: true });
    appendFileSync(CORE_LOG, msg + '\n');
  } catch {
    // 日志失败不影响主流程
  }
}

export class CoreSupervisor {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private readonly handlers: HandlerMap = {
    'core-ready': new Set(),
    'core-exit': new Set()
  };

  constructor(
    private readonly coreEntry: string,
    /** 额外环境变量(例如把应用版本传给 Core 做更新检查) */
    private readonly extraEnv: Record<string, string> = {}
  ) {}

  on<K extends keyof SupervisorEvents>(event: K, cb: SupervisorEvents[K]): void {
    this.handlers[event].add(cb);
  }

  private emit<K extends keyof SupervisorEvents>(event: K, ...args: Parameters<SupervisorEvents[K]>): void {
    for (const fn of this.handlers[event]) {
      (fn as (...a: unknown[]) => void)(...args);
    }
  }

  async start(): Promise<{ port: number; token: string }> {
    // Core 以编译后的 JS 运行(Node 的 --experimental-strip-types 只剥类型,
    // 不做 .js -> .ts 扩展名映射,直接跑 .ts 找不到 './db/database.js')。
    // 开发期与生产期走同一条路径:都是 dist/core.js。
    const child = spawn(process.execPath, [this.coreEntry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        HERMES_CORE_STANDALONE: '1',
        ...this.extraEnv
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;

    const ready = new Promise<{ port: number; token: string }>((resolve, reject) => {
      const rl = createInterface({ input: child.stdout });
      let first = true;
      rl.on('line', (line) => {
        if (!first) return;
        first = false;
        try {
          const hs = JSON.parse(line) as CoreHandshake;
          if (hs.type !== 'hermes-core-handshake') throw new Error('握手类型不符');
          resolve({ port: hs.port, token: hs.token });
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      child.once('exit', (code) => {
        reject(new Error('Core 启动失败,退出码 ' + code));
        this.emit('core-exit', code);
      });
    });

    child.stderr.on('data', (d: Buffer) => {
      writeCoreLog('[stderr] ' + d.toString());
    });
    child.stdout.on('data', (d: Buffer) => {
      writeCoreLog('[stdout] ' + d.toString());
    });
    child.on('error', (e) => { writeCoreLog('[error] ' + e.message); });

    const info = await ready;
    this.emit('core-ready', info);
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
