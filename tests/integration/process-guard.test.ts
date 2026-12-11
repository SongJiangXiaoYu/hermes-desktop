import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const probe = join(repoRoot, 'tests', 'e2e', 'core-guard-probe.ts');

function runProbe(env: Record<string, string>) {
  return spawnSync(process.execPath, ['--import', 'tsx', probe], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60000
  });
}

describe('进程级异常兜底', () => {
  it('装了兜底,未处理的 rejection 只记日志,进程继续跑', () => {
    const r = runProbe({});
    expect(r.stdout, 'stderr=' + r.stderr).toContain('ALIVE');
    expect(r.stderr).toContain('未处理的 Promise 拒绝');
    expect(r.status).toBe(0);
  });

  it('对照组:不装兜底时,未处理的 rejection 会直接终止进程', () => {
    const r = runProbe({ HERMES_CORE_GUARD: '0' });
    expect(r.stdout).not.toContain('ALIVE');
    expect(r.status).not.toBe(0);
  });
});
