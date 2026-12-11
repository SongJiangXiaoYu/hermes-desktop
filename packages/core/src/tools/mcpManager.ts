/**
 * MCP server 的生命周期管理(规格 §4.6 工具组「MCP server 管理」)。
 *
 * 改完配置要**热重载**:断开旧连接 → 摘掉旧工具 → 重读配置 → 重连 → 重新注册。
 * 少了摘工具那一步,同名工具会重复注册,模型看到两份一模一样的工具。
 */
import { McpClient, registerMcpTools, type McpServerConfig } from './builtin/mcp.js';
import { loadMcpServers, saveMcpServers } from './mcpConfig.js';
import type { ToolRegistry } from './registry.js';
import type { ProcessRegistry } from '../sandbox/procguard.js';

export interface McpServerStatus {
  id: string;
  label: string;
  enabled: boolean;
  /** 连上了没有 */
  ok: boolean;
  /** 没连上时的原因 */
  error?: string;
  /** 这个 server 提供的工具名 */
  tools: string[];
}

export class McpManager {
  private clients: McpClient[] = [];
  private registeredTools: string[] = [];
  private statuses: McpServerStatus[] = [];
  /** 重载进行中就复用同一个 promise:并发的两次保存不该连两遍 */
  private reloading: Promise<McpServerStatus[]> | null = null;

  constructor(private readonly deps: {
    registry: ToolRegistry;
    processes?: ProcessRegistry;
    dataDir: string;
    /** 连接超时(毫秒) */
    timeoutMs?: number;
  }) {}

  /** 各 server 的当前状态 */
  list(): McpServerStatus[] {
    return this.statuses;
  }

  /** 配置原文(界面回显用) */
  configs(): McpServerConfig[] {
    return loadMcpServers(this.deps.dataDir);
  }

  /** 保存整份配置并重载 */
  async save(servers: McpServerConfig[]): Promise<McpServerStatus[]> {
    saveMcpServers(this.deps.dataDir, servers);
    return this.reload();
  }

  /** 删掉一个并重载 */
  async remove(id: string): Promise<McpServerStatus[]> {
    const rest = this.configs().filter((s) => s.id !== id);
    saveMcpServers(this.deps.dataDir, rest);
    return this.reload();
  }

  /** 热重载 */
  async reload(): Promise<McpServerStatus[]> {
    if (this.reloading) return this.reloading;
    this.reloading = this.doReload();
    try {
      return await this.reloading;
    } finally {
      this.reloading = null;
    }
  }

  /** 全部断开(Core 退出时) */
  async closeAll(): Promise<void> {
    for (const c of this.clients) {
      await c.close().catch(() => { /* 忽略 */ });
    }
    this.clients = [];
  }

  private async doReload(): Promise<McpServerStatus[]> {
    // 1. 旧连接与旧工具
    for (const c of this.clients) await c.close().catch(() => { /* 忽略 */ });
    this.clients = [];
    if (this.registeredTools.length) {
      this.deps.registry.unregister(this.registeredTools);
      this.registeredTools = [];
    }

    // 2. 重读配置,逐个连
    const statuses: McpServerStatus[] = [];
    for (const cfg of loadMcpServers(this.deps.dataDir)) {
      if (cfg.enabled === false) {
        statuses.push({
          id: cfg.id, label: cfg.label, enabled: false,
          ok: false, error: '已停用', tools: []
        });
        continue;
      }
      const client = new McpClient(
        { ...cfg, timeoutMs: cfg.timeoutMs ?? this.deps.timeoutMs ?? 5000 },
        { processes: this.deps.processes }
      );
      try {
        await client.connect();
        const created = await registerMcpTools(this.deps.registry, [client]);
        this.clients.push(client);
        this.registeredTools.push(...created.map((t) => t.name));
        statuses.push({
          id: cfg.id, label: cfg.label, enabled: true, ok: true,
          tools: created.map((t) => t.name)
        });
      } catch (err) {
        // 连不上不影响别的 server:如实报出原因
        statuses.push({
          id: cfg.id, label: cfg.label, enabled: true, ok: false,
          error: err instanceof Error ? err.message : String(err),
          tools: []
        });
      }
    }
    this.statuses = statuses;
    return statuses;
  }
}