import { describe, expect, it } from 'vitest';
import { applyMention, detectMention } from '@hermes/ui/components/mention';

describe('@ 引用解析', () => {
  it('光标前有 @ 就命中', () => {
    const hit = detectMention('看看 @src/mai', 12);
    expect(hit).not.toBeNull();
    expect(hit!.query).toBe('src/mai');
    expect(hit!.start).toBe(3);
  });

  it('没有 @ 就不命中', () => {
    expect(detectMention('普通消息', 4)).toBeNull();
  });

  it('@ 后面有空格就断开(不算引用)', () => {
    expect(detectMention('前面 @ 后面的文字', 8)).toBeNull();
  });

  it('插入时把 @query 整段换掉', () => {
    const value = '看看 @src/mai';
    const hit = detectMention(value, value.length)!;
    const r = applyMention(value, hit.start, value.length, '@src/main.ts');
    expect(r.next).toBe('看看 @src/main.ts');
    expect(r.caret).toBe('看看 @src/main.ts'.length);
  });

  it('插入时保留后面的文字', () => {
    const value = '@abc 后面的话';
    const hit = detectMention(value, 4)!;
    const r = applyMention(value, hit.start, 4, '@x/y.ts');
    expect(r.next).toBe('@x/y.ts 后面的话');
  });
});