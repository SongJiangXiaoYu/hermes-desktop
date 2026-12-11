import { spawn, execFileSync } from 'node:child_process';
import type { Tool, ToolResult } from '../types.js';
import { resolveInWorkspace } from '../../sandbox/paths.js';
import type { ProcessRegistry } from '../../sandbox/procguard.js';

/**
 * 解码子进程输出。
 *
 * Windows 上 cmd.exe 没有控制台(我们 windowsHide 了),输出走系统 OEM 代码页 ——
 * 中文系统是 936(GBK)。而 Node 默认按 UTF-8 解,中文会整片变成 U+FFFD。
 *
 * 先按 UTF-8 严格解;解不动(出现非法序列)就按 GB18030 解 ——
 * GB18030 是 GBK 的超集,中文 Windows 的代码页它都覆盖。
 *
 * 注意:不能靠 chcp 65001 解决 —— 没有控制台的进程改不了代码页。
 */
function decodeOutput(buf: Buffer): string {
  if (!buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      // 连 GB18030 都不认(环境没装 full-icu):退回默认解码,至少不崩
      return buf.toString('utf8');
    }
  }
}

function clip(s: string, limit: number): { text: string; truncated: boolean } {
  if (s.length <= limit) return { text: s, truncated: false };
  return {
    text: s.slice(0, limit) + '\n...[输出已截断,原始长度 ' + s.length + ' 字符]',
    truncated: true
  };
}

export function createShellTool(deps: { processes?: ProcessRegistry } = {}): Tool {
  return {
    name: 'shell',
    description: '在工作目录内执行一条 shell 命令并返回输出',
    defaultTier: 'ask',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        cwd: { type: 'string', description: '工作目录(相对工作区,默认为工作区根)' },
        timeoutMs: { type: 'number', description: '超时毫秒数,默认 30000' }
      },
      required: ['command']
    },
    async execute(args, ctx): Promise<ToolResult> {
      const command = String(args['command'] ?? '').trim();
      if (!command) return { ok: false, output: '', error: 'command 不能为空' };

      const cwd = resolveInWorkspace(ctx.workspaceRoot, String(args['cwd'] ?? '') || '.');
      if (!cwd.ok) return { ok: false, output: '', error: cwd.error };

      const timeoutMs = Number(args['timeoutMs']) || 30_000;
      const isWin = process.platform === 'win32';

      return await new Promise<ToolResult>((resolve) => {
        let timedOut = false;
        let settled = false;
        const child = spawn(
          isWin ? (process.env['ComSpec'] ?? 'cmd.exe') : '/bin/sh',
          // Windows:命令外面再包一层引号,并用 windowsVerbatimArguments。
          // 否则 Node 按 MSVCRT 规则把 " 转成 \"，cmd.exe 不认这套转义，
          // 带引号的命令(node -e "..."、echo "a b")会被改坏 ——
          // 最糟的是 node -e "code" 变成一个字符串字面量,什么都没执行却退出码 0。
          isWin ? ['/d', '/s', '/c', '"' + command + '"'] : ['-c', command],
          {
            cwd: cwd.path,
            windowsHide: true,
            env: { ...process.env },
            ...(isWin ? { windowsVerbatimArguments: true } : {})
          }
        );
        if (child.pid) deps.processes?.add(child.pid);

        const killTree = (): void => {
          if (!child.pid) return;
          if (isWin) {
            // 只杀 cmd.exe 会留下孙进程(端口不释放、CPU 继续跑),
            // 但工具却报"已终止" —— 必须连整棵树一起杀。
            try {
              execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true, stdio: 'ignore', timeout: 10000
              });
            } catch {
              // 进程可能已经退出了
            }
          }
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killTree();
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        // 输出边收边截:整段拼进内存,一次大输出就能把常驻进程顶爆
        const CAP = 2 * 1024 * 1024;
        const outParts: Buffer[] = [];
        const errParts: Buffer[] = [];
        let outBytes = 0;
        let dropped = false;
        const append = (chunk: Buffer): void => {
          if (dropped) return;
          outBytes += chunk.length;
          if (outBytes > CAP) {
            outParts.length = 0;
            outParts.push(Buffer.concat([...outParts, chunk]).subarray(0, CAP));
            dropped = true;
            return;
          }
          outParts.push(chunk);
        };
        child.stdout?.on('data', (d: Buffer) => { append(d); });
        child.stderr?.on('data', (d: Buffer) => {
          if (errParts.length < 256) errParts.push(d);
        });

        child.on('error', (e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, output: '', error: e instanceof Error ? e.message : String(e) });
        });

        child.on('close', (code) => {
          const out = decodeOutput(Buffer.concat(outParts));
          const err = decodeOutput(Buffer.concat(errParts)).slice(0, 64 * 1024);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (child.pid) deps.processes?.remove(child.pid);
          const combined = (out + (err ? '\n[stderr]\n' + err : '')).trim();
          const clipped = clip(combined, ctx.outputLimit);
          if (timedOut) {
            resolve({
              ok: false, output: clipped.text, truncated: clipped.truncated,
              error: '命令超时(' + timeoutMs + 'ms),已终止'
            });
            return;
          }
          resolve({
            ok: code === 0,
            output: clipped.text || '(无输出)',
            truncated: clipped.truncated,
            error: code === 0 ? undefined : '退出码 ' + code
          });
        });
      });
    }
  };
}
