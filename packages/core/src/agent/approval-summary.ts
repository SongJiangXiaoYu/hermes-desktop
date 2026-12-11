/**
 * 审批弹窗展示的「影响范围」摘要。
 *
 * 主 Agent 与子代理都要弹审批,摘要格式必须一致 —— 抽成独立模块,
 * 免得两处各写一份、改了一处忘了另一处。
 */
export function summarizeToolCall(toolId: string, args: Record<string, unknown>): string {
  if (toolId === 'shell') return '命令:' + String(args['command'] ?? '');
  if (toolId === 'write_file' || toolId === 'edit_file') {
    return '文件:' + String(args['path'] ?? '') +
      (typeof args['content'] === 'string'
        ? '(' + Buffer.byteLength(args['content'], 'utf8') + ' 字节)'
        : '');
  }
  return toolId + ' ' + JSON.stringify(args).slice(0, 200);
}
