/**
 * MCP server 配置的读写。
 *
 * 配置文件在 <数据目录>/mcp.json —— 规格 §4.6 工具组要求「MCP server 管理」,
 * 以前只有手改文件这一条路,现在设置页能改。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServerConfig } from './builtin/mcp.js';

export function mcpConfigPath(dataDir: string): string {
  return join(dataDir, 'mcp.json');
}

/** 从 <数据目录>/mcp.json 读 MCP server 配置;读不到或坏了就当没有 */
export function loadMcpServers(dataDir: string): McpServerConfig[] {
  const file = mcpConfigPath(dataDir);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is McpServerConfig => {
      if (!x || typeof x !== 'object') return false;
      const c = x as Partial<McpServerConfig>;
      return typeof c.id === 'string' && c.id.length > 0;
    });
  } catch {
    return [];
  }
}

/** 写回 <数据目录>/mcp.json */
export function saveMcpServers(dataDir: string, servers: McpServerConfig[]): void {
  writeFileSync(mcpConfigPath(dataDir), JSON.stringify(servers, null, 2), 'utf8');
}