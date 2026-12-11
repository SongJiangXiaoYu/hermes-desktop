import { describe, expect, it } from 'vitest';
import { parseArgs, parseQuota } from '../../apps/router/src/args.js';

describe('命令行参数解析', () => {
  it('--name=value 认得', () => {
    const r = parseArgs(['--quota=1']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.args.quota).toBe('1');
  });

  it('--name value 也认得(操作者最常写的写法)', () => {
    const r = parseArgs(['--quota', '1', '--label', '本机自测']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.args.quota).toBe('1');
      expect(r.args.label).toBe('本机自测');
    }
  });

  it('认不出来的参数直接报错,不静默忽略', () => {
    const r = parseArgs(['--quota', '1', '--totally-bogus', 'x']);
    expect(r.ok).toBe(false);
  });

  it('缺取值报错', () => {
    expect(parseArgs(['--quota']).ok).toBe(false);
  });

  it('额度必须是非负数字', () => {
    expect(parseQuota(undefined).ok).toBe(true);
    expect(parseQuota('0').ok).toBe(true);
    expect(parseQuota('abc').ok).toBe(false);
    expect(parseQuota('-1').ok).toBe(false);
    expect(parseQuota('').ok).toBe(false);
  });
});
