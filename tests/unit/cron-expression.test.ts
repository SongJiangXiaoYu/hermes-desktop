import { describe, expect, it } from 'vitest';
import { parseCron, nextRunAfter, describeCron } from '@hermes/core/cron/expression';

describe('cron 表达式', () => {
  it('解析通配符', () => {
    const spec = parseCron('* * * * *');
    expect(spec.minute.length).toBe(60);
    expect(spec.hour.length).toBe(24);
  });

  it('解析具体值、区间与列表', () => {
    const spec = parseCron('0 9 * * 1-5');
    expect(spec.minute).toEqual([0]);
    expect(spec.hour).toEqual([9]);
    expect(spec.dayOfWeek).toEqual([1, 2, 3, 4, 5]);
  });

  it('解析步进', () => {
    const spec = parseCron('*/15 * * * *');
    expect(spec.minute).toEqual([0, 15, 30, 45]);
  });

  it('非法表达式抛错', () => {
    expect(() => parseCron('60 * * * *')).toThrow();
    expect(() => parseCron('* * *')).toThrow();
    expect(() => parseCron('abc * * * *')).toThrow();
  });

  it('算出下一次触发时间', () => {
    const spec = parseCron('0 9 * * *');
    const from = new Date('2026-11-17T08:30:00');
    const next = nextRunAfter(spec, from);
    expect(next.getHours()).toBe(9);
    expect(next.getMinutes()).toBe(0);
    expect(next.getDate()).toBe(17);
  });

  it('当天时间已过则顺延到次日', () => {
    const spec = parseCron('0 9 * * *');
    const next = nextRunAfter(spec, new Date('2026-11-17T10:30:00'));
    expect(next.getDate()).toBe(18);
    expect(next.getHours()).toBe(9);
  });

  it('工作日 9 点的下一次触发会跳过周末', () => {
    const spec = parseCron('0 9 * * 1-5');
    // 2026-11-21 是周六
    const next = nextRunAfter(spec, new Date('2026-11-20T10:00:00'));
    expect(next.getDay()).toBe(1);
    expect(next.getHours()).toBe(9);
  });

  it('描述文本可读', () => {
    expect(describeCron('0 9 * * 1-5')).toContain('09:00');
  });
});
