import { describe, expect, it } from 'vitest';
import { parseVerdict, VERIFY_TIERS } from '../../apps/router/src/verify.js';
import { tierAllowedFor } from '@hermes/router-core';

/**
 * 验收结论的解析口径。
 *
 * 这一层的核心是**不把「读不出来」当成「不合格」**:
 * 解析不了、字段不对、结论不是布尔值 —— 全都是「没验成」。
 * 猜一个「通过」出来,比不验更糟。
 */
describe('验收结论的解析', () => {
  it('正常结论:通过', () => {
    const v = parseVerdict(JSON.stringify({
      passed: true,
      issues: [],
      summary: '三条要求都满足了'
    }));
    expect(v.known).toBe(true);
    expect(v.passed).toBe(true);
    expect(v.issues).toEqual([]);
    expect(v.summary).toBe('三条要求都满足了');
    expect(v.reason).toBe('');
  });

  it('正常结论:没通过,带出每一条', () => {
    const v = parseVerdict(JSON.stringify({
      passed: false,
      issues: ['没按要求给三条方案', '漏了第 2 条的价格'],
      summary: '差两条'
    }));
    expect(v.known).toBe(true);
    expect(v.passed).toBe(false);
    expect(v.issues).toHaveLength(2);
    expect(v.issues[0]).toContain('三条方案');
  });

  it('空输出 → 没验成(不是「不合格」)', () => {
    const v = parseVerdict('');
    expect(v.known).toBe(false);
    expect(v.passed).toBe(false);
    expect(v.reason).toContain('没有给出内容');
  });

  it('不是 JSON → 没验成', () => {
    const v = parseVerdict('我觉得还行');
    expect(v.known).toBe(false);
    expect(v.reason).toContain('不是 JSON');
  });

  it('不是 JSON 对象(是数组/字符串)→ 没验成', () => {
    expect(parseVerdict('[1,2,3]').known).toBe(false);
    expect(parseVerdict('"一段话"').known).toBe(false);
  });

  it('passed 不是布尔值 → 没验成', () => {
    const v = parseVerdict(JSON.stringify({ passed: 'yes', issues: [] }));
    expect(v.known).toBe(false);
    expect(v.reason).toContain('不是布尔值');
  });

  it('issues 不是数组 → 没验成', () => {
    const v = parseVerdict(JSON.stringify({ passed: false, issues: '一条' }));
    expect(v.known).toBe(false);
    expect(v.reason).toContain('issues');
  });

  it('issues 缺省或 null → 当空数组(没有待确认项)', () => {
    expect(parseVerdict(JSON.stringify({ passed: true })).issues).toEqual([]);
    expect(parseVerdict(JSON.stringify({ passed: true, issues: null })).issues).toEqual([]);
  });

  it('issues 里的非字符串项被丢掉(不把脏数据显示给用户)', () => {
    const v = parseVerdict(JSON.stringify({
      passed: false,
      issues: ['真的一条', 42, null, '  '],
      summary: ''
    }));
    expect(v.issues).toEqual(['真的一条']);
  });

  it('summary 缺省 → 空串(不编一句结论)', () => {
    expect(parseVerdict(JSON.stringify({ passed: true })).summary).toBe('');
  });
});

describe('验收用哪一档', () => {
  it('取自验收角色允许的档位(角色→档位那张表是唯一真源)', () => {
    expect(VERIFY_TIERS).toEqual(tierAllowedFor('judge'));
    // 验收用 balanced 档:判断力要够,但拿旗舰去验收是浪费
    expect(VERIFY_TIERS).toEqual(['balanced']);
  });
});