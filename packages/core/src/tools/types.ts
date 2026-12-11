import type { ToolTier } from '../sandbox/tiers.js';
import type { ToolSpec } from '../providers/types.js';

export interface ToolContext {
  /** 工作区根目录(沙箱根),所有路径操作都限制在其内 */
  workspaceRoot: string;
  /** 工具输出截断上限 */
  outputLimit: number;
  signal?: AbortSignal;
  /**
   * 这次工具调用属于哪个会话。
   *
   * 工具要知道会话才找得到「这一轮的编排」(spawn_subagent 按 job 取模型就靠它)。
   * 没有会话(比如定时任务里直接调工具)就不给 —— 工具要能处理「没有编排」的情况。
   */
  sessionId?: string;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** 输出是否因超限被截断 */
  truncated?: boolean;
  error?: string;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** 工具自声明档位(规格 §3.3.2 判定顺序第 1 步) */
  defaultTier: ToolTier;
  /** 参数级升/降档(可选) */
  classify?(args: Record<string, unknown>): { tier?: ToolTier; reason?: string } | null | undefined;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export type { ToolSpec };
