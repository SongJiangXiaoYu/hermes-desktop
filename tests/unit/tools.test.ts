import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { createFileTools } from '@hermes/core/tools/builtin/fs';
import { createShellTool } from '@hermes/core/tools/builtin/shell';

let root: string;
let reg: ToolRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hermes-tools-'));
  reg = new ToolRegistry();
  for (const t of createFileTools()) reg.register(t);
  reg.register(createShellTool());
});

afterEach(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

const ctx = () => ({ workspaceRoot: root, outputLimit: 65536 });

describe('工具注册表', () => {
  it('注册后可按名字取到,取不到返回 undefined', () => {
    expect(reg.has('read_file')).toBe(true);
    expect(reg.has('nope')).toBe(false);
    expect(reg.get('nope')).toBeUndefined();
  });

  it('对外暴露的工具声明含 name/description/inputSchema', () => {
    const specs = reg.specs();
    expect(specs.length).toBeGreaterThan(0);
    const s = specs.find((x) => x.name === 'read_file');
    expect(s?.description).toBeTruthy();
    expect(s?.inputSchema).toBeTruthy();
  });
});

describe('文件工具', () => {
  it('read_file 读到内容', async () => {
    writeFileSync(join(root, 'a.txt'), 'hello hermes');
    const r = await reg.get('read_file')!.execute({ path: 'a.txt' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain('hello hermes');
  });

  it('read_file 拒绝越界路径', async () => {
    const r = await reg.get('read_file')!.execute({ path: 'C:/Windows/System32/drivers/etc/hosts' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toContain('越界');
  });

  it('write_file 写入并可读回', async () => {
    const r = await reg.get('write_file')!.execute({ path: 'sub/b.txt', content: 'x' }, ctx());
    expect(r.ok).toBe(true);
    expect(readFileSync(join(root, 'sub', 'b.txt'), 'utf8')).toBe('x');
  });

  it('write_file 拒绝越界路径', async () => {
    const r = await reg.get('write_file')!.execute({ path: '../escape.txt', content: 'x' }, ctx());
    expect(r.ok).toBe(false);
  });

  it('edit_file 精确替换,找不到时报错而不是乱改', async () => {
    writeFileSync(join(root, 'c.txt'), 'aaa bbb aaa');
    const ok = await reg.get('edit_file')!.execute(
      { path: 'c.txt', oldText: 'aaa', newText: 'zzz' }, ctx()
    );
    expect(ok.ok).toBe(true);
    expect(readFileSync(join(root, 'c.txt'), 'utf8')).toBe('zzz bbb zzz');

    const miss = await reg.get('edit_file')!.execute(
      { path: 'c.txt', oldText: 'not-here', newText: 'x' }, ctx()
    );
    expect(miss.ok).toBe(false);
    expect(readFileSync(join(root, 'c.txt'), 'utf8')).toBe('zzz bbb zzz');
  });

  it('list_dir 列出目录内容', async () => {
    writeFileSync(join(root, 'one.txt'), '1');
    writeFileSync(join(root, 'two.txt'), '2');
    const r = await reg.get('list_dir')!.execute({}, ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain('one.txt');
    expect(r.output).toContain('two.txt');
  });

  it('glob 按模式匹配文件', async () => {
    writeFileSync(join(root, 'x.ts'), 'a');
    writeFileSync(join(root, 'y.md'), 'b');
    const r = await reg.get('glob')!.execute({ pattern: '**/*.ts' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain('x.ts');
    expect(r.output).not.toContain('y.md');
  });

  it('grep 搜到内容并给出文件与行号', async () => {
    writeFileSync(join(root, 'g.ts'), 'const magic = 1;\nconst other = 2;');
    const r = await reg.get('grep')!.execute({ pattern: 'magic' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain('g.ts');
    expect(r.output).toContain('1');
  });
});

describe('shell 工具', () => {
  it('执行命令并回传输出', async () => {
    const r = await reg.get('shell')!.execute({ command: 'echo hermes-ok' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain('hermes-ok');
  });

  it('工作目录越界被拒绝', async () => {
    const r = await reg.get('shell')!.execute({ command: 'echo x', cwd: 'C:/Windows' }, ctx());
    expect(r.ok).toBe(false);
  });
});
