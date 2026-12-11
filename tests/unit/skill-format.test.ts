import { describe, expect, it } from 'vitest';
import { parseSkillMarkdown, renderSkillMarkdown, slug } from '@hermes/core/skills/format';

describe('技能格式:来源字段', () => {
  it('解析出来源字段', () => {
    const s = parseSkillMarkdown([
      '---',
      'name: 抽取 PDF',
      'description: 抽文本',
      'source: market',
      'sourceVersion: 1.2.0',
      'signed: true',
      '---',
      '',
      '正文'
    ].join('\n'));
    expect(s.source).toBe('market');
    expect(s.sourceVersion).toBe('1.2.0');
    expect(s.signed).toBe(true);
  });

  it('渲染后来源字段还在(往返不丢)', () => {
    const text = [
      '---', 'name: A', 'description: d',
      'source: market', 'sourceVersion: 1.0.0', 'signed: true',
      '---', '', '正文'
    ].join('\n');
    const again = parseSkillMarkdown(renderSkillMarkdown(parseSkillMarkdown(text)));
    expect(again.source).toBe('market');
    expect(again.sourceVersion).toBe('1.0.0');
    expect(again.signed).toBe(true);
  });

  it('普通技能不写来源字段', () => {
    const s = parseSkillMarkdown('---\nname: A\n---\n\n正文');
    expect(renderSkillMarkdown(s)).not.toContain('source:');
  });

  it('slug 规则:中文保留,非法字符变横线', () => {
    expect(slug('读配置')).toBe('读配置');
    expect(slug('a b/c')).toBe('a-b-c');
  });
});
