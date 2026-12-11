/**
 * 决策补上「参数填充」与「编排模式(单/并行/串行)」的纯函数测试。
 *
 * 盯住三件最容易出错的事:
 *   ① 参数越界 → **丢掉那一项并记原因**,绝不带着越界的值往下走
 *      (与「分工不合规只丢分工」同一个口径);
 *   ② 参数**只填调用方没给的** —— 客户端的显式意图优先;
 *   ③ 编排模式与串行依赖:depends_on 只能指向同一个编排里**已存在**的那一步。
 *
 * 这些函数在 router-core 里(零 IO),所以能直接单测 ——
 * 决策层最容易出的错就是「AI 说什么都信」,校验必须处处可测。
 */
import { describe, expect, it } from 'vitest';
import {
  DECISION_PARAM_REASONS,
  fillParams,
  parseParams,
  parseWorkers,
  resolveMode
} from '@hermes/router-core';
import {
  DECISION_PROMPT,
  DECISION_PROMPT_VERSION
} from '../../apps/router/src/decision-prompt.js';

describe('参数填充:越界的丢掉并记原因', () => {
  it('合规的参数原样留下', () => {
    const r = parseParams({ temperature: 0.3, max_tokens: 512, effort: 'high' });
    expect(r.params).toEqual({ temperature: 0.3, maxTokens: 512, effort: 'high' });
    expect(r.reason).toBe('');
  });

  it('temperature 越界 → 丢掉那一项并记原因', () => {
    const r = parseParams({ temperature: 2.5 });
    expect(r.params.temperature).toBeUndefined();
    expect(r.reason).toBe('temperature_out_of_range');
  });

  it('temperature 不是数 → 丢掉那一项并记原因', () => {
    const r = parseParams({ temperature: 'hot' });
    expect(r.params.temperature).toBeUndefined();
    expect(r.reason).toBe('temperature_invalid');
  });

  it('max_tokens 不是正整数 → 丢掉那一项并记原因', () => {
    for (const bad of [0, -1, 1.5, '512']) {
      const r = parseParams({ max_tokens: bad });
      expect(r.params.maxTokens).toBeUndefined();
      expect(r.reason).toBe('max_tokens_invalid');
    }
  });

  it('effort 不在枚举里 → 丢掉那一项并记原因', () => {
    const r = parseParams({ effort: 'ultra' });
    expect(r.params.effort).toBeUndefined();
    expect(r.reason).toBe('effort_invalid');
  });

  it('好几项都越界 → 原因都在,但越界的值一个都不留', () => {
    const r = parseParams({ temperature: 9, max_tokens: 0, effort: 'nope' });
    // 越界的值**绝不许**留在 params 里(它们会被发到上游)。
    expect(r.params).toEqual({});
    expect(r.reason.split(';')).toEqual([
      'temperature_out_of_range',
      'max_tokens_invalid',
      'effort_invalid'
    ]);
    // 记下来的原因都出自那一份清单(别处再抄一份就会漂)
    for (const code of r.reason.split(';')) {
      expect(DECISION_PARAM_REASONS).toContain(code);
    }
  });

  it('没给 params 就是没填(不是「参数写坏了」)', () => {
    expect(parseParams(undefined)).toEqual({ params: {}, reason: '' });
    expect(parseParams(null)).toEqual({ params: {}, reason: '' });
  });

  it('params 本身不是对象 → 整份丢掉并记原因', () => {
    const bad = parseParams('nope');
    expect(bad.params).toEqual({});
    expect(bad.reason).toBe('params_invalid');
  });
});

describe('参数只填调用方没给的', () => {
  it('调用方没给 → 决策填的用上', () => {
    const patch = fillParams({}, { temperature: 0.2, maxTokens: 256, effort: 'low' });
    expect(patch).toEqual({ temperature: 0.2, max_tokens: 256, reasoning_effort: 'low' });
  });

  it('调用方显式给了 → 以调用方为准,决策不改', () => {
    const patch = fillParams(
      { temperature: 0, max_tokens: 100, reasoning_effort: 'high' },
      { temperature: 0.9, maxTokens: 999, effort: 'low' }
    );
    expect(patch).toEqual({});
  });

  it('null 算「没给」(与请求校验器同一口径)', () => {
    const patch = fillParams({ temperature: null }, { temperature: 0.4 });
    expect(patch).toEqual({ temperature: 0.4 });
  });

  it('决策没填任何参数 → 一个字段都不动', () => {
    expect(fillParams({}, {})).toEqual({});
  });
});

describe('编排模式', () => {
  it('没有分工 → single(有分工才谈得上并行/串行)', () => {
    expect(resolveMode('parallel', false)).toBe('single');
    expect(resolveMode('serial', false)).toBe('single');
  });

  it('有分工且 AI 说 serial → serial', () => {
    expect(resolveMode('serial', true)).toBe('serial');
  });

  it('有分工 → parallel(AI 说 single 或说不清都按并行:以分工为准)', () => {
    expect(resolveMode('parallel', true)).toBe('parallel');
    expect(resolveMode('single', true)).toBe('parallel');
    expect(resolveMode(undefined, true)).toBe('parallel');
    expect(resolveMode('乱写', true)).toBe('parallel');
  });
});

describe('串行依赖(depends_on)', () => {
  const POOL = ['fast-a', 'fast-b'];

  it('串行:每一步指向上游那一步,顺序有意义', () => {
    const r = parseWorkers(
      [
        { job: '第一步', model: 'fast-a' },
        { job: '第二步', model: 'fast-b', depends_on: '第一步' }
      ],
      POOL,
      'serial'
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.workers.map((w) => w.job)).toEqual(['第一步', '第二步']);
    expect(r.workers[1]?.dependsOn).toBe('第一步');
  });

  it('指向不存在的 job → 那一条非法,整份分工作废', () => {
    const r = parseWorkers(
      [
        { job: '第一步', model: 'fast-a' },
        { job: '第二步', model: 'fast-b', depends_on: '不存在的活' }
      ],
      POOL,
      'serial'
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('ai_invalid_workers');
  });

  it('串行里指到后面那一步也不行(顺序不能倒着来)', () => {
    const r = parseWorkers(
      [
        { job: '第一步', model: 'fast-a', depends_on: '第二步' },
        { job: '第二步', model: 'fast-b' }
      ],
      POOL,
      'serial'
    );
    expect(r.ok).toBe(false);
  });

  it('并行也认 depends_on(它是合法的依赖,只是不影响并行)', () => {
    const r = parseWorkers(
      [
        { job: '第一步', model: 'fast-a' },
        { job: '第二步', model: 'fast-b', depends_on: '第一步' }
      ],
      POOL,
      'parallel'
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.workers[1]?.dependsOn).toBe('第一步');
  });

  it('内部形状的 dependsOn 也认(缓存与元数据行走的是这一份)', () => {
    const r = parseWorkers(
      [
        { job: '第一步', model: 'fast-a' },
        { job: '第二步', model: 'fast-b', dependsOn: '第一步' }
      ],
      POOL,
      'serial'
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.workers[1]?.dependsOn).toBe('第一步');
  });
});

describe('提示词与解析器对得上', () => {
  it('提示词版本是 v5(正文变了就升版)', () => {
    expect(DECISION_PROMPT_VERSION).toBe('decision-prompt/v5');
  });

  it('提示词里要的字段名,解析器都认', () => {
    // 提示词与解析器必须用同一套字段名:提示词改一个字母,这里就该红。
    expect(DECISION_PROMPT).toContain('"mode"');
    expect(DECISION_PROMPT).toContain('"params"');
    expect(DECISION_PROMPT).toContain('"depends_on"');
  });

  it('提示词不许长回去(它每一字符都是钱)', () => {
    expect(DECISION_PROMPT.length).toBeLessThanOrEqual(520);
  });
});
