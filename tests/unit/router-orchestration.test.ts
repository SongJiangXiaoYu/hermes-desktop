import { describe, expect, it } from 'vitest';
import {
  LONG_TASK_CHARS,
  MAX_WORKERS,
  parseWorkers,
  readWorkers,
  shouldVerify
} from '@hermes/router-core';

/**
 * 编排契约的单测 —— 纯函数,零 IO。
 *
 * 这一层是后面三处(路由器、客户端、界面)的共同地基:
 * 类型、数量上限、校验口径、降级原因一旦定死,就别处再各定一份。
 */
describe('分工校验', () => {
  it('没有分工是合法的(简单任务就只有总指挥)', () => {
    expect(parseWorkers(undefined, ['fast-a'])).toEqual({ ok: true, workers: [] });
    expect(parseWorkers(null, ['fast-a'])).toEqual({ ok: true, workers: [] });
  });

  it('合法分工原样通过', () => {
    const r = parseWorkers([{ job: '查资料', model: 'fast-a', reason: '量大但不难' }], ['fast-a']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.workers).toEqual([{ job: '查资料', model: 'fast-a', reason: '量大但不难' }]);
  });

  it('reason 可以缺省', () => {
    const r = parseWorkers([{ job: '写代码', model: 'fast-a' }], ['fast-a']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.workers[0]!.reason).toBe('');
  });

  it('不是数组 → ai_invalid_workers', () => {
    expect(parseWorkers('两个分工', ['fast-a'])).toEqual({ ok: false, reason: 'ai_invalid_workers' });
  });

  it('点名了批量档之外的模型 → ai_invalid_workers', () => {
    expect(parseWorkers([{ job: '查资料', model: 'flagship-x' }], ['fast-a']))
      .toEqual({ ok: false, reason: 'ai_invalid_workers' });
  });

  it('job 是空串 → ai_invalid_workers', () => {
    expect(parseWorkers([{ job: '  ', model: 'fast-a' }], ['fast-a']))
      .toEqual({ ok: false, reason: 'ai_invalid_workers' });
  });

  it('超过上限 → ai_too_many_workers', () => {
    const many = Array.from({ length: MAX_WORKERS + 1 }, (_, i) => ({ job: '活' + i, model: 'fast-a' }));
    expect(parseWorkers(many, ['fast-a'])).toEqual({ ok: false, reason: 'ai_too_many_workers' });
  });

  it('正好到上限不算超', () => {
    const many = Array.from({ length: MAX_WORKERS }, (_, i) => ({ job: '活' + i, model: 'fast-a' }));
    const r = parseWorkers(many, ['fast-a']);
    expect(r.ok).toBe(true);
  });
});

describe('宽松读分工(客户端读元数据时用)', () => {
  it('从 JSON 字符串里读出分工', () => {
    expect(readWorkers('[{"job":"查资料","model":"fast-a"}]'))
      .toEqual([{ job: '查资料', model: 'fast-a', reason: '' }]);
  });

  it('坏条目跳过,不崩', () => {
    expect(readWorkers('[{"job":"","model":"fast-a"},{"job":"x","model":"y"}]'))
      .toEqual([{ job: 'x', model: 'y', reason: '' }]);
  });

  it('不是 JSON 就当没有', () => {
    expect(readWorkers('乱七八糟')).toEqual([]);
    expect(readWorkers(undefined)).toEqual([]);
  });
});

describe('验收门控', () => {
  it('难任务一律验', () => {
    expect(shouldVerify({ difficulty: 'hard', taskChars: 10 })).toBe(true);
  });
  it('普通任务也验(它不是简单任务)', () => {
    expect(shouldVerify({ difficulty: 'normal', taskChars: 10 })).toBe(true);
  });
  it('简单且短的问答不验(省那次调用)', () => {
    expect(shouldVerify({ difficulty: 'easy', taskChars: 10 })).toBe(false);
  });
  it('简单但很长也验(长任务)', () => {
    expect(shouldVerify({ difficulty: 'easy', taskChars: LONG_TASK_CHARS })).toBe(true);
  });
});
