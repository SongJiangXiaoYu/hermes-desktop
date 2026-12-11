import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ToolRegistry } from '@hermes/core/tools/registry';
import { McpManager } from '@hermes/core/tools/mcpManager';
import { saveMcpServers } from '@hermes/core/tools/mcpConfig';

// 真的最小 MCP server(stdio):起真进程,不走假对象
const SERVER_SCRIPT = resolve(__dirname, '..', 'fixtures', 'mcp-server.mjs');

function setup(): { dir: string; registry: ToolRegistry } {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-mcp-'));
  return { dir, registry: new ToolRegistry() };
}

describe('MCP 管理', () => {
  it('连上一个 server 后它的工具进了工具表', async () => {
    const { dir, registry } = setup();
    saveMcpServers(dir, [{
      id: 'echo', label: '回声', transport: 'stdio',
      command: process.execPath, args: [SERVER_SCRIPT]
    }]);
    const mcp = new McpManager({ registry, dataDir: dir });
    const status = await mcp.reload();
    expect(status.length).toBe(1);
    expect(status[0]!.ok).toBe(true);
    expect(status[0]!.tools).toContain('echo');
    expect(registry.has('echo')).toBe(true);
    await mcp.closeAll();
  });

  it('重连后工具表里不能出现两份同名工具', async () => {
    const { dir, registry } = setup();
    saveMcpServers(dir, [{
      id: 'echo', label: '回声', transport: 'stdio',
      command: process.execPath, args: [SERVER_SCRIPT]
    }]);
    const mcp = new McpManager({ registry, dataDir: dir });
    await mcp.reload();
    await mcp.reload();
    await mcp.reload();
    const names = registry.list().map((t) => t.name);
    expect(names.filter((n) => n === 'echo').length).toBe(1);
    await mcp.closeAll();
  });

  it('连不上的 server 如实报原因,不影响别的', async () => {
    const { dir, registry } = setup();
    saveMcpServers(dir, [
      { id: 'bad', label: '坏的', transport: 'stdio', command: '不存在的命令-xyz' },
      { id: 'good', label: '好的', transport: 'stdio', command: process.execPath, args: [SERVER_SCRIPT] }
    ]);
    const mcp = new McpManager({ registry, dataDir: dir });
    const status = await mcp.reload();
    const bad = status.find((s) => s.id === 'bad');
    const good = status.find((s) => s.id === 'good');
    expect(bad!.ok).toBe(false);
    expect(bad!.error).toBeTruthy();
    expect(good!.ok).toBe(true);
    await mcp.closeAll();
  });

  it('停用的 server 不连,状态写明「已停用」', async () => {
    const { dir, registry } = setup();
    saveMcpServers(dir, [{
      id: 'off', label: '停用的', transport: 'stdio',
      command: process.execPath, args: [SERVER_SCRIPT], enabled: false
    }]);
    const mcp = new McpManager({ registry, dataDir: dir });
    const status = await mcp.reload();
    expect(status[0]!.enabled).toBe(false);
    expect(status[0]!.error).toBe('已停用');
    expect(registry.list().length).toBe(0);
    await mcp.closeAll();
  });

  it('删掉一个 server 后它的工具从工具表里消失', async () => {
    const { dir, registry } = setup();
    saveMcpServers(dir, [{
      id: 'echo', label: '回声', transport: 'stdio',
      command: process.execPath, args: [SERVER_SCRIPT]
    }]);
    const mcp = new McpManager({ registry, dataDir: dir });
    await mcp.reload();
    expect(registry.has('echo')).toBe(true);
    await mcp.remove('echo');
    expect(registry.has('echo')).toBe(false);
    await mcp.closeAll();
  });
});