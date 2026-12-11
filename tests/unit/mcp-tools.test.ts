import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpClient, registerMcpTools, tierOfMcpTool } from '@hermes/core/tools/builtin/mcp';
import { ToolRegistry } from '@hermes/core/tools/registry';

describe('MCP 客户端(stdio + http)', () => {
  let dir: string;
  let serverFile: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hermes-mcp-'));
    serverFile = join(dir, 'fake-mcp.mjs');
    writeFileSync(serverFile, [
      "import readline from 'node:readline';",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  let result;",
      "  if (msg.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1.0.0' } };",
      "  else if (msg.method === 'tools/list') result = { tools: [",
      "    { name: 'echo', description: '回声', inputSchema: { type: 'object', properties: { value: { type: 'string' } } }, annotations: { readOnlyHint: true } },",
      "    { name: 'write', description: '写入', inputSchema: { type: 'object' } }",
      "  ] };",
      "  else if (msg.method === 'tools/call') result = { content: [{ type: 'text', text: 'echo:' + (msg.params?.arguments?.value ?? '') }] };",
      "  if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');",
      "});"
    ].join('\n'), 'utf8');
  });

  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('stdio 传输:initialize 后能拿到工具列表', async () => {
    const c = new McpClient({
      id: 'fake', label: '假 MCP', transport: 'stdio',
      command: process.execPath, args: [serverFile]
    });
    await c.connect();
    const tools = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['echo', 'write']);
    await c.close();
  });

  it('调用工具能拿到返回内容', async () => {
    const c = new McpClient({
      id: 'fake', label: '假 MCP', transport: 'stdio',
      command: process.execPath, args: [serverFile]
    });
    await c.connect();
    const out = await c.callTool('echo', { value: '你好' });
    expect(out).toBe('echo:你好');
    await c.close();
  });

  it('档位按 server 声明的能力元数据:readOnlyHint → safe,未声明 → ask', async () => {
    expect(tierOfMcpTool({ name: 'a', annotations: { readOnlyHint: true } })).toBe('safe');
    expect(tierOfMcpTool({ name: 'b' })).toBe('ask');
    expect(tierOfMcpTool({ name: 'c', annotations: { destructiveHint: true } })).toBe('ask');
  });

  it('注册进工具表后,同名工具加服务器前缀避免冲突', async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: 'echo', description: '内置的 echo', inputSchema: {}, defaultTier: 'safe',
      execute: async () => ({ ok: true, output: '内置' })
    });
    const c = new McpClient({
      id: 'srv', label: '服务器', transport: 'stdio',
      command: process.execPath, args: [serverFile]
    });
    await c.connect();
    const created = await registerMcpTools(reg, [c]);
    // 'echo' 与内置的同名 → 加服务器前缀;'write' 不冲突 → 保持原名
    expect(created.map((t) => t.name).sort()).toEqual(['srv__echo', 'write']);
    expect(reg.has('echo')).toBe(true);
    expect(reg.get('srv__echo')?.defaultTier).toBe('safe');
    expect(reg.get('write')?.defaultTier).toBe('ask');
    const out = await reg.get('srv__echo')!.execute({ value: 'x' }, { workspaceRoot: '.', outputLimit: 1000 });
    expect(out.output).toBe('echo:x');
    await c.close();
  });

  it('服务器不可用时给出可读错误', async () => {
    const c = new McpClient({
      id: 'bad', label: '坏服务器', transport: 'stdio',
      command: 'definitely-not-a-real-command-xyz'
    });
    await expect(c.connect()).rejects.toBeTruthy();
  });
});
