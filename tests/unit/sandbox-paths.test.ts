import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveInWorkspace } from '@hermes/core/sandbox/paths';

function makeWorkspace(): { ws: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'hermes-paths-'));
  const ws = join(root, 'ws');
  const outside = join(root, 'outside');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'top secret', 'utf8');
  return { ws, outside };
}

describe('工作目录沙箱', () => {
  it('目录内的普通路径放行', () => {
    const { ws } = makeWorkspace();
    const r = resolveInWorkspace(ws, 'notes/a.txt');
    expect(r.ok).toBe(true);
    expect(r.path).toContain('notes');
  });

  it('上级目录被拒绝', () => {
    const { ws } = makeWorkspace();
    expect(resolveInWorkspace(ws, '../outside/secret.txt').ok).toBe(false);
    expect(resolveInWorkspace(ws, '..\\outside\\secret.txt').ok).toBe(false);
  });

  it('绝对路径被拒绝', () => {
    const { ws } = makeWorkspace();
    expect(resolveInWorkspace(ws, 'C:\\Windows\\System32\\drivers').ok).toBe(false);
  });

  it('目录内的符号链接/junction 指向外部时被拒绝', () => {
    const { ws, outside } = makeWorkspace();
    // junction 在 Windows 上不需要管理员权限
    symlinkSync(outside, join(ws, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const r = resolveInWorkspace(ws, 'link/secret.txt');
    expect(r.ok, '指向外部的链接不该放行').toBe(false);
  });

  it('文件名以 .. 开头不算越界', () => {
    const { ws } = makeWorkspace();
    expect(resolveInWorkspace(ws, '..foo.txt').ok).toBe(true);
  });

  it('空路径被拒绝', () => {
    const { ws } = makeWorkspace();
    expect(resolveInWorkspace(ws, '   ').ok).toBe(false);
  });
});
