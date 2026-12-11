import { describe, expect, it } from 'vitest';
import { tokenizeForFts, ftsIndexText, buildMatchQuery } from '@hermes/core/memory/tokenize';

describe('中文分词器', () => {
  it('连续中文切成 bigram', () => {
    expect(tokenizeForFts('设备识别')).toEqual(['设备', '备识', '识别']);
  });

  it('单个汉字保留原字', () => {
    expect(tokenizeForFts('好')).toEqual(['好']);
  });

  it('英文数字按词保留', () => {
    expect(tokenizeForFts('core recognizer.py')).toEqual(['core', 'recognizer', 'py']);
  });

  it('中英混排各自成词', () => {
    expect(tokenizeForFts('用core排查')).toEqual(['用', 'core', '排查']);
  });

  it('标点作为分隔符', () => {
    expect(tokenizeForFts('你好,世界!')).toEqual(['你好', '世界']);
  });

  it('空字符串产出空 token', () => {
    expect(tokenizeForFts('')).toEqual([]);
  });

  it('ftsIndexText 以空格连接', () => {
    expect(ftsIndexText('设备识别')).toBe('设备 备识 识别');
  });

  it('buildMatchQuery 把中文查询转成 OR 表达式', () => {
    expect(buildMatchQuery('识别')).toBe('"识别"');
    expect(buildMatchQuery('设备识别')).toBe('"设备" OR "备识" OR "识别"');
  });

  it('空查询返回空串', () => {
    expect(buildMatchQuery('')).toBe('');
    expect(buildMatchQuery('   ')).toBe('');
  });
});