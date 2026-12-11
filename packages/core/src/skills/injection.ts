export interface InjectedSkill {
  name: string;
  description: string;
  body: string;
  percent: number;
}

/**
 * 技能注入块:按相关度排序,命中后模型应直接照做,别重新踩坑。
 * 禁用技能不会出现在这里(检索时已过滤)。
 */
export function buildSkillInjection(skills: InjectedSkill[]): string {
  if (skills.length === 0) return '';
  const parts: string[] = [
    '## 可复用技能(按相关度排序,命中就直接照做,不要重新踩坑)'
  ];
  for (const s of skills) {
    parts.push('### ' + s.name + '(相关度 ' + s.percent + '%)');
    if (s.description) parts.push(s.description);
    parts.push(s.body);
  }
  return parts.join('\n\n');
}
