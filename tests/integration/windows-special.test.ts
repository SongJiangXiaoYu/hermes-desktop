import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileTools } from '@hermes/core/tools/builtin/fs';
import { createShellTool } from '@hermes/core/tools/builtin/shell';

const TEXT = '月牙桥边 · 真实模型验收 · 中文路径'

describe('Windows 专项:中文 + 空格路径(规格 `7.1)', () => {
  it('工作目录含中文与空格时,读写路径无乱码', async () => {
    const base = mkdtempSync(join(tmpdir(), '我的项目 测试 '));
    const ws = join(base, '子目录 空格');
    mkdirSync(ws, { recursive: true });
    const file = join(ws, '说明 文件.txt');
    writeFileSync(file, TEXT, 'utf8');

    const tools = createFileTools();
    const read = tools.find((t) => t.name === 'read_file')!;
    const r = await read.execute({ path: file }, { workspaceRoot: ws, outputLimit: 65536 });
    expect(r.ok).toBe(true);
    expect(r.output).toContain(TEXT);
    // 读回来的是磁盘上的原样,不是乱码
    expect(r.output).not.toContain('\uFFFD');
  });

  it('shell 在中文路径下输出不乱码', async () => {
    const base = mkdtempSync(join(tmpdir(), '我的项目 测试 '));
    const ws = join(base, '子目录 空格');
    mkdirSync(ws, { recursive: true });
    const file = join(ws, '说明 文件.txt');
    writeFileSync(file, TEXT, 'utf8');

    const shell = createShellTool();
    const r = await shell.execute(
      { command: 'type "' + file + '"' },
      { workspaceRoot: ws, outputLimit: 65536 }
    );
    expect(r.ok).toBe(true);
    expect(r.output).toContain(TEXT);
    expect(r.output).not.toContain('\uFFFD');
  });
});

describe('Windows 专项:输出编码(规格 `7.1)', () => {
  it('cmd.exe 输出的中文按 UTF-8 解,不是 GBK 乱码', async () => {
    const base = mkdtempSync(join(tmpdir(), 'hermes-enc-'));
    const shell = createShellTool();
    const r = await shell.execute(
      { command: 'echo ' + TEXT },
      { workspaceRoot: base, outputLimit: 65536 }
    );
    expect(r.ok).toBe(true);
    expect(r.output).toContain(TEXT);
    expect(r.output).not.toContain('\uFFFD');
  });

  it('路径里的中文在命令输出里也不乱码', async () => {
    const base = mkdtempSync(join(tmpdir(), '我的项目 测试 '));
    const ws = join(base, '子目录 空格');
    mkdirSync(ws, { recursive: true });
    const shell = createShellTool();
    const r = await shell.execute(
      { command: 'cd /d "' + ws + '" && cd' },
      { workspaceRoot: ws, outputLimit: 65536 }
    );
    expect(r.output).toContain('子目录 空格');
    expect(r.output).not.toContain('\uFFFD');
  });
});