import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';

/**
 * 进程回收(规格 §3.3.4)。
 *
 * 规格主方案是自研 procguard.exe + Win32 Job Object;本机没有 C++/Rust 工具链,
 * 拿不到可分发的预编译二进制,这里用**纯 Node 看门狗**达到同样的验收效果:
 * Core 启动一个 watchdog 子进程,它盯着 Core 的 PID;
 * Core 一旦被强杀(watchdog 自己跑 taskkill 也来不及),watchdog 立刻
 * 用 taskkill /T /F 收掉所有登记在册的子进程 —— 进程树归零。
 *
 * 同一个 core.js 用环境变量切换模式,不额外分发任何文件。
 */
export interface ChildPidEntry {
  pid: number;
  /** 登记时间(ms):回收前用来核对 pid 有没有被复用 */
  at: number;
}

export interface ChildPids {
  pids: number[];
  /** 带登记时间的条目;老文件只有 pids,也能用 */
  entries?: ChildPidEntry[];
}

/**
 * 取进程的创建时间(ms)。取不到返回 null。
 *
 * 用来做 PID 复用防护:Windows 会把已退出的 PID 分配给新进程,
 * 拿着旧 PID 去 taskkill 可能杀掉无辜的进程(连它的子进程一起)。
 */
function processStartTime(pid: number): number | null {
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CreationDate' +
        ' | ForEach-Object { $_.ToUniversalTime().ToString("o") }'
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        // cwd 必须是临时目录:Get-CimInstance 会触发 PowerShell 的模块分析缓存,
        // %LOCALAPPDATA% 缺失时那条缓存路径是**相对路径** ——
        // 产物就落在当前工作目录里(可能是用户的项目目录)。
        cwd: tmpdir()
      }
    ).trim();
    if (!out) return null;
    const t = Date.parse(out);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** 进程是否还活着 */
export function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class ProcessRegistry {
  private readonly pids = new Map<number, number>();
  /** 看门狗读的登记文件 */
  private readonly file: string | null;

  constructor(file?: string) {
    this.file = file ?? null;
    this.flush();
  }

  add(pid: number): void {
    if (!Number.isFinite(pid) || pid <= 0) return;
    // 记下登记时间:回收前核对 PID 有没有被复用
    this.pids.set(pid, Date.now());
    this.flush();
  }

  remove(pid: number): void {
    this.pids.delete(pid);
    this.flush();
  }

  list(): number[] {
    return [...this.pids.keys()];
  }

  /** 把在册进程写进文件,给看门狗用 */
  private flush(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const entries: ChildPidEntry[] = [...this.pids.entries()]
        .map(([pid, at]) => ({ pid, at }));
      // 原子写:先写临时文件再 rename。
      // 直接 writeFileSync 是先截断再写,写到一半被杀就留下半截文件,
      // 看门狗读到坏文件就会一个进程都收不掉。
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify({ pids: this.list(), entries }), 'utf8');
      renameSync(tmp, this.file);
    } catch {
      // 写不进去也不影响主流程
    }
  }

  /** 兜底回收:逐个 taskkill /T /F,收掉整棵进程树 */
  reapAll(): void {
    for (const pid of this.pids.keys()) {
      try {
        execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10_000
        });
      } catch {
        // 进程可能已退出
      }
    }
    this.pids.clear();
    this.flush();
  }
}

/** 看门狗模式:盯着 Core,Core 一死就回收子进程树 */
export function runWatchdog(corePid: number, pidsFile: string): void {
  const tick = (): void => {
    if (!isAlive(corePid)) {
      try {
        if (existsSync(pidsFile)) {
          let pids: number[] = [];
          let entries: ChildPidEntry[] = [];
          try {
            const data = JSON.parse(readFileSync(pidsFile, 'utf8')) as ChildPids;
            pids = data.pids ?? [];
            entries = data.entries ?? [];
          } catch {
            // 登记文件损坏(写到一半被杀):别整体放弃,
            // 按正则把能认出来的 pid 捞出来,至少回收大部分子进程
            try {
              const raw = readFileSync(pidsFile, 'utf8');
              pids = [...raw.matchAll(/\b(\d{2,7})\b/g)]
                .map((m) => Number(m[1]))
                .filter((n) => Number.isFinite(n) && n > 0);
            } catch {
              pids = [];
            }
          }
          for (const pid of pids) {
            // PID 复用防护:登记时间对不上说明这个 PID 已经是别的进程了,
            // 杀了它连它的子进程一起杀,可能误伤用户自己的程序。
            const entry = entries.find((e) => e.pid === pid);
            if (entry?.at) {
              const started = processStartTime(pid);
              if (started !== null && Math.abs(started - entry.at) > 60_000) {
                continue;
              }
            }
            try {
              execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
                stdio: 'ignore',
                windowsHide: true,
                timeout: 10_000
              });
            } catch {
              // 忽略
            }
          }
        }
      } catch {
        // 忽略
      }
      process.exit(0);
    }
    setTimeout(tick, 500);
  };
  tick();
}
