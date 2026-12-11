import { afterAll, describe, expect, it } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const root = '<LOCAL_PATH>';

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** 假 provider:让 Core 调 shell 跑一条长命令 */
function startFakeProvider(): Promise<{ url: string; close: () => void }> {
  let turn = 0;
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      turn++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const NL = String.fromCharCode(10);
      const send = (o: unknown) => { res.write('data: ' + JSON.stringify(o) + NL + NL); };
      send({ type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } });
      if (turn === 1) {
        send({
          type: 'content_block_start', index: 0,
          content_block: { type: 'tool_use', id: 't1', name: 'shell' }
        });
        send({
          type: 'content_block_delta', index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"command":"ping -n 30 127.0.0.1"}' }
        });
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'tool_use' } });
      } else {
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好了' } });
        send({ type: 'content_block_stop', index: 0 });
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn' } });
      }
      send({ type: 'message_stop' });
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve({
        url: 'http://127.0.0.1:' + (typeof a === 'object' && a ? a.port : 0),
        close: () => server.close()
      });
    });
  });
}

describe('进程回收(规格 §3.3.4:杀 Agent 后进程树归零)', () => {
  it('Core 被强杀后,shell 子进程被看门狗回收', async () => {
    const provider = await startFakeProvider();
    const dir = mkdtempSync(join(tmpdir(), 'hermes-reap-'));
    const pidsFile = join(dir, 'HermesCore', 'run', 'child-pids.json');

    // Core 的 schema.sql?raw 只有打包后可用,这里现打一个 bundle
    const bundle = join(root, 'packages', 'core', 'dist', 'core-test.js');
    execFileSync(process.execPath, [
      join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
      'src/index.ts', '--bundle', '--platform=node', '--target=node24', '--format=esm',
      '--loader:.sql=text', '--external:node:sqlite', '--external:ws',
      '--external:playwright-core', '--outfile=' + bundle
    ], { cwd: join(root, 'packages', 'core'), stdio: 'ignore' });

    const core = spawn(process.execPath, [bundle], {
      env: {
        ...process.env,
        LOCALAPPDATA: dir,
        HERMES_CORE_STANDALONE: '1',
        HERMES_FAKE_PROVIDER_URL: provider.url,
        HERMES_WORKSPACE: dir
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    // 等 Core 握手
    const handshake = await new Promise<{ port: number; token: string }>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Core 启动超时')), 20_000);
      core.stdout?.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl > 0) {
          clearTimeout(timer);
          resolve(JSON.parse(buf.slice(0, nl)) as { port: number; token: string });
        }
      });
      core.on('exit', (code) => { clearTimeout(timer); reject(new Error('Core 退出 ' + code)); });
    });

    const auth = { authorization: 'Bearer ' + handshake.token, 'content-type': 'application/json' };
    const created = await fetch('http://127.0.0.1:' + handshake.port + '/api/sessions', {
      method: 'POST', headers: auth, body: JSON.stringify({ title: '回收测试' })
    });
    const cb = await created.json() as { data: { id: string } };

    await fetch('http://127.0.0.1:' + handshake.port + '/api/sessions/' + cb.data.id + '/chat', {
      method: 'POST', headers: auth, body: JSON.stringify({ content: '跑个长命令' })
    });

    // 等子进程登记进 pids 文件
    let pid = 0;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (existsSync(pidsFile)) {
        try {
          const data = JSON.parse(readFileSync(pidsFile, 'utf8')) as { pids: number[] };
          if (data.pids.length > 0) { pid = data.pids[0]!; break; }
        } catch { /* 读文件时可能正在写 */ }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(pid).toBeGreaterThan(0);
    expect(isAlive(pid)).toBe(true);

    // 强杀 Core
    core.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 500));

    // 看门狗应在几秒内把子进程收掉
    let gone = false;
    const dl2 = Date.now() + 15_000;
    while (Date.now() < dl2) {
      if (!isAlive(pid)) { gone = true; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(gone, '子进程 ' + pid + ' 在 Core 被强杀后应被回收').toBe(true);

    provider.close();
  }, 60_000);
});
