import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, closeDatabase } from '@hermes/core/db/database';
import { parseSkillMarkdown, renderSkillMarkdown } from '@hermes/core/skills/format';
import { evaluateTrigger } from '@hermes/core/skills/trigger';
import {
  saveSkill, listSkills, getSkill, deleteSkill, setSkillEnabled, searchSkills, syncSkillsFromDisk
} from '@hermes/core/skills/store';

let db: DatabaseSync;
let dir: string;
let skillsDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-skill-'));
  skillsDir = join(dir, 'skills');
  db = openDatabase(join(dir, 'skill.db'));
});

afterEach(() => {
  closeDatabase(db);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

describe('SKILL.md 格式(frontmatter + 正文)', () => {
  it('解析 frontmatter 的各字段', () => {
    const text = [
      '---',
      'name: 读取项目配置',
      'description: 找到并读出项目的主配置',
      'tags: read_file, config',
      'tools: read_file, grep',
      'auto: true',
      'enabled: true',
      '---',
      '',
      '# 步骤',
      '1. 先 glob 找配置文件'
    ].join('\n');
    const s = parseSkillMarkdown(text);
    expect(s.name).toBe('读取项目配置');
    expect(s.description).toBe('找到并读出项目的主配置');
    expect(s.tags).toEqual(['read_file', 'config']);
    expect(s.tools).toEqual(['read_file', 'grep']);
    expect(s.auto).toBe(true);
    expect(s.enabled).toBe(true);
    expect(s.body).toContain('# 步骤');
  });

  it('渲染后再解析能还原(往返一致)', () => {
    const orig = {
      name: '构建产物',
      description: '打包并检查产物',
      tags: ['shell', 'build'],
      tools: ['shell'],
      auto: true,
      enabled: true,
      body: '## 步骤\n1. npm run build'
    };
    const back = parseSkillMarkdown(renderSkillMarkdown(orig));
    expect(back.name).toBe(orig.name);
    expect(back.description).toBe(orig.description);
    expect(back.tags).toEqual(orig.tags);
    expect(back.tools).toEqual(orig.tools);
    expect(back.auto).toBe(true);
    expect(back.body.trim()).toBe(orig.body.trim());
  });

  it('没有 frontmatter 也能容错解析', () => {
    const s = parseSkillMarkdown('就是一段正文');
    expect(s.body).toContain('就是一段正文');
    expect(s.name).toBe('');
  });
});

describe('技能存储与索引', () => {
  it('保存技能会落 SKILL.md 文件并进索引', () => {
    const s = saveSkill(db, skillsDir, {
      name: '读取配置',
      description: '读项目配置',
      tags: ['read_file'],
      tools: ['read_file'],
      body: '步骤 1'
    });
    expect(existsSync(join(skillsDir, s.path))).toBe(true);
    expect(listSkills(db).length).toBe(1);
    const text = readFileSync(join(skillsDir, s.path), 'utf8');
    expect(text).toContain('name: 读取配置');
  });

  it('按关键词检索技能', () => {
    saveSkill(db, skillsDir, {
      name: '读取配置文件',
      description: '找到并读取项目配置文件',
      tags: ['read_file'],
      tools: ['read_file'],
      body: '用 read_file 读 config.json'
    });
    const hits = searchSkills(db, '配置文件');
    expect(hits.length).toBe(1);
    expect(hits[0]!.name).toBe('读取配置文件');
    expect(hits[0]!.percent).toBeGreaterThan(0);
  });

  it('禁用后不参与检索,但仍在列表里', () => {
    const s = saveSkill(db, skillsDir, {
      name: '禁用测试', description: 'd', tags: [], tools: [], body: 'b'
    });
    setSkillEnabled(db, s.id, false);
    expect(getSkill(db, s.id)?.enabled).toBe(false);
    expect(listSkills(db).length).toBe(1);
    expect(searchSkills(db, '禁用测试').length).toBe(0);
  });

  it('删除技能会同时删文件与索引', () => {
    const s = saveSkill(db, skillsDir, {
      name: '待删除', description: 'd', tags: [], tools: [], body: 'b'
    });
    const file = join(skillsDir, s.path);
    expect(existsSync(file)).toBe(true);
    expect(deleteSkill(db, skillsDir, s.id)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(listSkills(db).length).toBe(0);
  });

  it('同名技能被改写更新而不是新增一条', () => {
    saveSkill(db, skillsDir, {
      name: '同名技能', description: 'v1', tags: [], tools: [], body: 'b1'
    });
    saveSkill(db, skillsDir, {
      name: '同名技能', description: 'v2', tags: [], tools: [], body: 'b2'
    });
    const all = listSkills(db);
    expect(all.length).toBe(1);
    expect(all[0]!.description).toBe('v2');
  });

  it('手工改过的 SKILL.md 会被重新同步进索引', () => {
    const s = saveSkill(db, skillsDir, {
      name: '手工技能', description: '原描述', tags: [], tools: [], body: 'b'
    });
    const file = join(skillsDir, s.path);
    writeFileSync(file, renderSkillMarkdown({
      name: '手工技能', description: '改过的描述', tags: ['x'], tools: [],
      auto: false, enabled: true, body: '改过的正文'
    }), 'utf8');
    syncSkillsFromDisk(db, skillsDir);
    const after = getSkill(db, s.id);
    expect(after?.description).toBe('改过的描述');
    expect(after?.body).toContain('改过的正文');
  });
});

describe('技能触发判定式(规格 §3.5.1)', () => {
  const base = {
    userText: '帮我把项目配置读出来',
    hadError: false,
    toolCalls: [
      { name: 'glob', args: { pattern: '**/config.json' }, ok: true },
      { name: 'read_file', args: { path: 'config.json' }, ok: true },
      { name: 'grep', args: { pattern: 'port' }, ok: true }
    ]
  };

  it('成功 + 非平凡 + 未记录 → 触发', () => {
    const r = evaluateTrigger(base, []);
    expect(r.shouldGenerate).toBe(true);
    expect(r.reasons.join()).toContain('非平凡');
  });

  it('任务失败不生成', () => {
    const r = evaluateTrigger({ ...base, hadError: true }, []);
    expect(r.shouldGenerate).toBe(false);
  });

  it('用户表达否定不生成', () => {
    for (const text of ['不对,重来', '错了', '不是这样']) {
      const r = evaluateTrigger({ ...base, userText: text }, []);
      expect(r.shouldGenerate, text).toBe(false);
    }
  });

  it('工具调用总数不足不生成', () => {
    const r = evaluateTrigger({ ...base, toolCalls: base.toolCalls.slice(0, 2) }, []);
    expect(r.shouldGenerate).toBe(false);
  });

  it('只用一种工具不算非平凡', () => {
    const r = evaluateTrigger({
      ...base,
      toolCalls: [
        { name: 'read_file', args: {}, ok: true },
        { name: 'read_file', args: {}, ok: true },
        { name: 'read_file', args: {}, ok: true }
      ]
    }, []);
    expect(r.shouldGenerate).toBe(false);
  });

  it('踩坑后成功也算非平凡', () => {
    const r = evaluateTrigger({
      ...base,
      toolCalls: [
        { name: 'read_file', args: {}, ok: false },
        { name: 'read_file', args: {}, ok: true }
      ]
    }, []);
    expect(r.shouldGenerate).toBe(true);
  });

  it('已有同工具组合的技能 → 不重复生成', () => {
    const existing = [{
      id: 1, name: '读配置', description: 'd',
      tags: ['tools:glob', 'tools:read_file'], tools: ['glob', 'read_file'],
      auto: true, enabled: true, body: 'b', path: 'p', hitCount: 0,
      createdAt: 1, updatedAt: 1
    }];
    const r = evaluateTrigger(base, existing);
    expect(r.shouldGenerate).toBe(false);
  });

  it('禁用技能不参与查重', () => {
    const existing = [{
      id: 1, name: '读配置', description: 'd',
      tags: ['tools:glob', 'tools:read_file'], tools: ['glob', 'read_file'],
      auto: true, enabled: false, body: 'b', path: 'p', hitCount: 0,
      createdAt: 1, updatedAt: 1
    }];
    const r = evaluateTrigger(base, existing);
    expect(r.shouldGenerate).toBe(true);
  });

  it('查重阈值可调:阈值调到 0 时任何相似都算已记录', () => {
    const existing = [{
      id: 1, name: '读配置', description: 'd',
      tags: [], tools: [], auto: true, enabled: true, body: '用 glob 找配置再 read_file',
      path: 'p', hitCount: 0, createdAt: 1, updatedAt: 1
    }];
    const loose = evaluateTrigger(base, existing, { skillDedupThreshold: 0 });
    expect(loose.shouldGenerate).toBe(false);
  });
});
