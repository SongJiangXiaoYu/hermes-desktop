import type { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildMatchQuery, ftsIndexText } from '../memory/tokenize.js';
import { parseSkillMarkdown, renderSkillMarkdown, slug, type SkillFile } from './format.js';

export interface Skill extends SkillFile {
  id: number;
  /** 相对 skills 目录的路径,如 「读配置/SKILL.md」 */
  path: string;
  hitCount: number;
  createdAt: number;
  updatedAt: number;
}

interface SkillRow {
  id: number;
  path: string;
  name: string;
  description: string;
  tags: string;
  tools: string;
  body: string;
  auto: number;
  enabled: number;
  /** 来源:market = 从技能市场导入 */
  source: string;
  source_version: string;
  signed: number;
  hit_count: number;
  created_at: number;
  updated_at: number;
}

function splitList(v: string): string[] {
  if (!v) return [];
  return v.split('|').map((s) => s.trim()).filter(Boolean);
}

function toSkill(row: SkillRow): Skill {
  return {
    id: row.id,
    path: row.path,
    name: row.name,
    description: row.description,
    tags: splitList(row.tags),
    tools: splitList(row.tools),
    body: row.body,
    auto: row.auto === 1,
    enabled: row.enabled === 1,
    source: row.source === 'market' ? 'market' : row.source === 'local' ? 'local' : undefined,
    sourceVersion: row.source_version || undefined,
    signed: row.signed === 1 ? true : row.signed === 0 ? false : undefined,
    hitCount: row.hit_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function indexSkill(db: DatabaseSync, s: Skill): void {
  db.prepare('DELETE FROM skills_fts WHERE rowid = ?').run(s.id);
  db.prepare(
    'INSERT INTO skills_fts(rowid, name, description, tags, body, path, updated_at)' +
    ' VALUES (?,?,?,?,?,?,?)'
  ).run(
    s.id,
    ftsIndexText(s.name),
    ftsIndexText(s.description),
    ftsIndexText(s.tags.join(' ')),
    ftsIndexText(s.body),
    s.path,
    s.updatedAt
  );
}

/** 列出全部技能(按更新时间倒序) */
export function listSkills(db: DatabaseSync): Skill[] {
  const rows = db.prepare(
    'SELECT * FROM skills ORDER BY updated_at DESC'
  ).all() as unknown as SkillRow[];
  return rows.map(toSkill);
}

export function getSkill(db: DatabaseSync, id: number): Skill | undefined {
  const row = db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as SkillRow | undefined;
  return row ? toSkill(row) : undefined;
}

/**
 * 保存技能:同名视为改写更新(技能可被后续同类任务改写,不是只增不减)。
 */
export function saveSkill(
  db: DatabaseSync,
  dir: string,
  input: {
    name: string;
    description?: string;
    tags?: string[];
    tools?: string[];
    body: string;
    auto?: boolean;
    /** 来源标记:市场导入的技能带上,用户编辑时不能丢 */
    source?: 'market' | 'local';
    sourceVersion?: string;
    signed?: boolean;
  }
): Skill {
  const name = input.name.trim();
  if (!name) throw new Error('技能名不能为空');

  const existing = listSkills(db).find((s) => s.name === name);
  const now = Date.now();
  const relPath = existing?.path ?? (slug(name) + '/SKILL.md');
  const file = join(dir, relPath);

  const meta: SkillFile = {
    name,
    description: input.description ?? existing?.description ?? '',
    tags: input.tags ?? existing?.tags ?? [],
    tools: input.tools ?? existing?.tools ?? [],
    auto: input.auto ?? existing?.auto ?? false,
    enabled: existing?.enabled ?? true,
    // 来源信息从已有技能继承:用户编辑一次不该把「来自市场」的标记抹掉
    source: input.source ?? existing?.source,
    sourceVersion: input.sourceVersion ?? existing?.sourceVersion,
    signed: input.signed ?? existing?.signed,
    body: input.body
  };

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderSkillMarkdown(meta), 'utf8');

  let id: number;
  if (existing) {
    db.prepare(
      'UPDATE skills SET name = ?, description = ?, tags = ?, tools = ?, body = ?,' +
      ' auto = ?, enabled = ?, source = ?, source_version = ?, signed = ?, updated_at = ? WHERE id = ?'
    ).run(
      meta.name, meta.description, meta.tags.join('|'), meta.tools.join('|'), meta.body,
      meta.auto ? 1 : 0, meta.enabled ? 1 : 0,
      meta.source ?? '', meta.sourceVersion ?? '', meta.signed === undefined ? 0 : (meta.signed ? 1 : 0),
      now, existing.id
    );
    id = existing.id;
  } else {
    const info = db.prepare(
      'INSERT INTO skills(path, name, description, tags, tools, body, auto, enabled,' +
      ' source, source_version, signed, hit_count, created_at, updated_at)' +
      ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      relPath, meta.name, meta.description, meta.tags.join('|'), meta.tools.join('|'), meta.body,
      meta.auto ? 1 : 0, meta.enabled ? 1 : 0,
      meta.source ?? '', meta.sourceVersion ?? '', meta.signed === undefined ? 0 : (meta.signed ? 1 : 0),
      0, now, now
    );
    id = Number(info.lastInsertRowid);
  }

  const saved = getSkill(db, id)!;
  indexSkill(db, saved);
  return saved;
}

/** 删除技能:文件与索引一起删 */
export function deleteSkill(db: DatabaseSync, dir: string, id: number): boolean {
  const s = getSkill(db, id);
  if (!s) return false;
  try { rmSync(join(dir, s.path), { force: true }); } catch { /* 忽略 */ }
  db.prepare('DELETE FROM skills_fts WHERE rowid = ?').run(id);
  db.prepare('DELETE FROM skills WHERE id = ?').run(id);
  return true;
}

/** 启用 / 禁用(禁用不参与注入,也不参与查重) */
export function setSkillEnabled(
  db: DatabaseSync,
  id: number,
  enabled: boolean,
  skillsDir?: string
): boolean {
  const s = getSkill(db, id);
  if (!s) return false;
  db.prepare('UPDATE skills SET enabled = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, Date.now(), id);

  // 文件是唯一真源(规格 §3.5.2):禁用也要写回 SKILL.md,
  // 否则下一次 syncSkillsFromDisk 会拿文件里的旧值把禁用撤销,技能自动复活
  if (skillsDir) {
    try {
      const file = join(skillsDir, s.path);
      if (existsSync(file)) {
        const text = readFileSync(file, 'utf8');
        const line = 'enabled: ' + (enabled ? 'true' : 'false');
        const next = /^enabled:\s*(true|false)\s*$/m.test(text)
          ? text.replace(/^enabled:\s*(true|false)\s*$/m, line)
          : text.replace(/^(---\r?\n)/, '$1' + line + '\n');
        if (next !== text) writeFileSync(file, next, 'utf8');
      }
    } catch {
      // 写不回文件也不影响数据库里的状态
    }
  }
  return true;
}

/** 记录一次命中(面板上显示命中次数) */
export function recordSkillHit(db: DatabaseSync, id: number): void {
  db.prepare('UPDATE skills SET hit_count = hit_count + 1 WHERE id = ?').run(id);
}

export interface SkillHit extends Skill {
  score: number;
  percent: number;
}

/** 按关键词检索技能(只返回启用的) */
export function searchSkills(db: DatabaseSync, query: string, limit = 5): SkillHit[] {
  const expr = buildMatchQuery(query);
  if (!expr) return [];
  const rows = db.prepare(
    'SELECT s.*, bm25(skills_fts) AS score FROM skills_fts' +
    ' JOIN skills s ON s.id = skills_fts.rowid' +
    ' WHERE skills_fts MATCH ? AND s.enabled = 1 ORDER BY score LIMIT ?'
  ).all(expr, limit) as unknown as Array<SkillRow & { score: number }>;

  let maxAbs = 0;
  for (const r of rows) maxAbs = Math.max(maxAbs, Math.abs(r.score));

  return rows.map((r) => ({
    ...toSkill(r),
    score: r.score,
    percent: maxAbs > 0 ? Math.round((Math.abs(r.score) / maxAbs) * 100) : 0
  }));
}

/**
 * 把磁盘上的 SKILL.md 同步进索引。
 * 用户手工改过文件后,重启或下次查询都会反映到索引里。
 */
export function syncSkillsFromDisk(db: DatabaseSync, dir: string): Skill[] {
  let entries: Array<{ name: string; isDirectory(): boolean }> = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return listSkills(db);
  }

  const seen = new Set<number>();

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const rel = e.name + '/SKILL.md';
    const file = join(dir, rel);
    if (!existsSync(file)) continue;

    let parsed: SkillFile;
    try {
      parsed = parseSkillMarkdown(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed.name) continue;

    const now = Date.now();
    const row = db.prepare('SELECT * FROM skills WHERE path = ?').get(rel) as SkillRow | undefined;
    let id: number;

    if (row) {
      id = row.id;
      db.prepare(
        'UPDATE skills SET name = ?, description = ?, tags = ?, tools = ?, body = ?,' +
        ' auto = ?, enabled = ?, source = ?, source_version = ?, signed = ?, updated_at = ? WHERE id = ?'
      ).run(
        parsed.name, parsed.description, parsed.tags.join('|'), parsed.tools.join('|'),
        parsed.body, parsed.auto ? 1 : 0, parsed.enabled ? 1 : 0,
        parsed.source ?? '', parsed.sourceVersion ?? '',
        parsed.signed === undefined ? 0 : (parsed.signed ? 1 : 0),
        now, id
      );
    } else {
      const info = db.prepare(
        'INSERT INTO skills(path, name, description, tags, tools, body, auto, enabled,' +
        ' source, source_version, signed, hit_count, created_at, updated_at)' +
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(
        rel, parsed.name, parsed.description, parsed.tags.join('|'), parsed.tools.join('|'),
        parsed.body, parsed.auto ? 1 : 0, parsed.enabled ? 1 : 0,
        parsed.source ?? '', parsed.sourceVersion ?? '',
        parsed.signed === undefined ? 0 : (parsed.signed ? 1 : 0),
        0, now, now
      );
      id = Number(info.lastInsertRowid);
    }

    seen.add(id);
    const saved = getSkill(db, id);
    if (saved) indexSkill(db, saved);
  }

  // 文件被删掉的技能,从索引里清掉
  for (const s of listSkills(db)) {
    if (!seen.has(s.id) && !existsSync(join(dir, s.path))) {
      db.prepare('DELETE FROM skills_fts WHERE rowid = ?').run(s.id);
      db.prepare('DELETE FROM skills WHERE id = ?').run(s.id);
    }
  }

  return listSkills(db);
}
