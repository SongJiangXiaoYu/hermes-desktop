/**
 * 权限角色预设 —— 参考 MiniMax Code / WorkBuddy 的权限模型:
 * 用一个「角色」概括一组权限范围与工具可见性,而不是让用户面对散落的开关。
 *
 * 角色落到三个真实的、内核已支持的开关上:
 *   - safeMode   : 新对话默认是否安全模式(危险操作逐次确认)
 *   - disable    : 默认隐藏的工具(可见性)
 * 危险档永远逐次确认(内核层强制),角色不能绕过;它决定的是「默认有多松」。
 */

export type PermissionRole = 'careful' | 'standard' | 'developer';

export interface RolePreset {
  id: PermissionRole;
  label: string;
  summary: string;
  /** 新对话默认安全模式 */
  safeMode: boolean;
  /** 该角色下默认隐藏的工具(仍可在工具列表里手动开启) */
  disable: string[];
}

export const ROLE_PRESETS: ReadonlyArray<RolePreset> = Object.freeze([
  {
    id: 'careful',
    label: '安全优先',
    summary: '浏览器自动化等高风险工具默认关闭，写操作与命令逐次确认。适合把 Agent 交给他人或处理敏感文件。',
    safeMode: true,
    disable: [
      'browser_navigate',
      'browser_click',
      'browser_fill',
      'browser_type',
      'browser_screenshot'
    ]
  },
  {
    id: 'standard',
    label: '标准助手',
    summary: '全部工具可用；读写文件与执行命令需确认，只读操作自动放行。日常使用的推荐档。',
    safeMode: true,
    disable: []
  },
  {
    id: 'developer',
    label: '完全允许',
    summary: '需要确认的操作自动放行（危险命令与系统级写入仍强制确认）。适合你完全信任 Agent 时使用。',
    safeMode: false,
    disable: []
  }
]);

export const DEFAULT_ROLE: PermissionRole = 'standard';

export function rolePreset(id: string): RolePreset {
  return ROLE_PRESETS.find((r) => r.id === id) ?? ROLE_PRESETS[1]!;
}
