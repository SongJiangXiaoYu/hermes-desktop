import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * /v1/usage 行字段清单的注释漂移守卫。
 *
 * 调度服务给流水行加了字段,Core 转发它的那段说明必须跟着列出来 ——
 * 漏了列,下一个人照着注释读就会以为那个字段不存在。
 *
 * 守卫盯的是**字段枚举那一段**,不是整段说明:
 * 说明里解释 modelId 的那几句话也会提到「modelId」,
 * 只看「附近文本里有没有这个词」的话,「只把枚举行改回去」这种改动照样绿。
 * 所以这里把枚举段(「行内字段名一个不改(...)」括号里那一串)抠出来,
 * 只看它列了哪些字段 —— 枚举行一改,这里立刻红。
 */
describe('/v1/usage 行字段清单的说明', () => {
  it('流水行字段清单里要列 modelId', () => {
    const file = fileURLToPath(
      new URL('../../packages/core/src/server/http.ts', import.meta.url)
    );
    const text = readFileSync(file, 'utf8');
    const at = text.indexOf('/v1/usage');
    expect(at).toBeGreaterThan(-1);
    // 枚举段:说明里「行内字段名一个不改( ... )」括号中的那一串。
    const listed = /行内字段名一个不改\(([^)]*)\)/.exec(text.slice(at, at + 1200));
    expect(
      listed,
      '说明里没找到字段枚举段:那句「行内字段名一个不改(...)」改了写法?'
    ).not.toBeNull();
    const fields = (listed?.[1] ?? '')
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(fields).toContain('modelId');
    // 界面分「决策行/执行行」与渲染决策详情靠的这两个字段,也得列出来。
    expect(fields).toContain('kind');
    expect(fields).toContain('decision');
  });
});
