/**
 * SKILL.md 格式(agentskills.io 兼容):frontmatter + 正文。
 *
 * 文件是技能的唯一真源,用户可以直接手改;数据库只做索引与元数据。
 */

export interface SkillMeta {
  name: string;
  description: string;
  tags: string[];
  tools: string[];
  /** 是否由 Agent 自动生成(面板上会标「自动生成」) */
  auto: boolean;
  /** 禁用后不参与注入,也不参与查重 */
  enabled: boolean;
  /** 来源:market = 从技能市场导入(M9.1);不写 = 本地手写或自动生成 */
  source?: 'market' | 'local';
  /** 市场里的版本号 */
  sourceVersion?: string;
  /** 该来源的签名是否有效 */
  signed?: boolean;
}

export interface SkillFile extends SkillMeta {
  body: string;
}

/**
 * 技能目录名:中文保留,非法字符变横线。
 *
 * 放这里而不是 store.ts —— 市场导入也要用同一套命名,
 * 否则导入的技能和手写的技能会落在不同目录里。
 */
export function slug(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'skill';
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
}

export function parseSkillMarkdown(text: string): SkillFile {
  const normalized = (text ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const meta: Record<string, string> = {};
  let body = normalized;

  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
      body = lines.slice(end + 1).join('\n');
    }
  }

  const rawSource = (meta['source'] ?? '').trim();
  const source = rawSource === 'market' ? 'market' : rawSource === 'local' ? 'local' : undefined;
  const rawSigned = (meta['signed'] ?? '').trim();

  return {
    name: meta['name'] ?? '',
    description: meta['description'] ?? '',
    tags: splitList(meta['tags']),
    tools: splitList(meta['tools']),
    auto: meta['auto'] === 'true',
    enabled: meta['enabled'] !== 'false',
    source,
    sourceVersion: meta['sourceVersion'] ? meta['sourceVersion'].trim() : undefined,
    signed: rawSigned === 'true' ? true : rawSigned === 'false' ? false : undefined,
    body: body.trim()
  };
}

/**
 * 渲染回 SKILL.md。
 *
 * 来源字段只在有值时写 —— 普通技能文件不该多出 source: 这类噪音。
 * 但**有值时必须写回去**:用户编辑一次技能就会走这条路,
 * 少写一行就等于把"来自市场"的标记抹掉了。
 */
export function renderSkillMarkdown(skill: SkillFile): string {
  const lines = [
    '---',
    'name: ' + skill.name,
    'description: ' + skill.description,
    'tags: ' + skill.tags.join(', '),
    'tools: ' + skill.tools.join(', '),
    'auto: ' + (skill.auto ? 'true' : 'false'),
    'enabled: ' + (skill.enabled ? 'true' : 'false')
  ];
  if (skill.source) lines.push('source: ' + skill.source);
  if (skill.sourceVersion) lines.push('sourceVersion: ' + skill.sourceVersion);
  if (skill.signed !== undefined) lines.push('signed: ' + (skill.signed ? 'true' : 'false'));
  lines.push('---', '', skill.body.trim(), '');
  return lines.join('\n');
}
