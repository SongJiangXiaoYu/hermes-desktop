import type { ToolSpec } from '../providers/types.js';
import type { Tool } from './types.js';
import { TOOL_DEFAULT_TIERS, type ToolTier } from '../sandbox/tiers.js';

/** 工具注册表:统一登记、对外暴露声明、供 agent 按名字取用 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  /** 内置工具的档位以 tiers.ts 的表为唯一真源,这里只记外部注册的(如 MCP) */
  private readonly declaredTiers = new Map<string, ToolTier>();
  /** 被用户关掉的工具 */
  private readonly disabled = new Set<string>();

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
    if (!TOOL_DEFAULT_TIERS[tool.name]) {
      this.declaredTiers.set(tool.name, tool.defaultTier);
    }
  }

  /**
   * 注销一批工具。
   *
   * MCP server 改配置后要热重载:旧 server 的工具必须摘掉,
   * 否则同名工具会重复注册,模型看到两份一模一样的工具。
   */
  unregister(names: string[]): void {
    for (const name of names) {
      this.tools.delete(name);
      this.declaredTiers.delete(name);
      this.disabled.delete(name);
    }
  }

  /** 外部工具的声明档位,给权限分类器用 */
  tiers(): Record<string, ToolTier> {
    return Object.fromEntries(this.declaredTiers);
  }

  registerAll(tools: Tool[]): void {
    for (const t of tools) this.register(t);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** 关掉的工具取不到 —— 模型看不见它,执行时也拿不到 */
  get(name: string): Tool | undefined {
    if (this.disabled.has(name)) return undefined;
    return this.tools.get(name);
  }

  /** 工具启停 */
  setEnabled(name: string, enabled: boolean): void {
    if (enabled) this.disabled.delete(name);
    else this.disabled.add(name);
  }

  isEnabled(name: string): boolean {
    return !this.disabled.has(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  /** 给 provider 的工具声明:被关掉的工具不进声明 */
  specs(): ToolSpec[] {
    return this.list().filter((t) => this.isEnabled(t.name)).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema
    }));
  }
}
