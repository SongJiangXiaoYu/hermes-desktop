import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROUTER_CORE_VERSION } from '@hermes/router-core';

// 包清单也是版本号的另一半真源。版本号只改一边就会漂移,
// 而漂移会让"测试全绿"变成假象 —— 所以这里把它钉住。
const PACKAGE_JSON = resolve(__dirname, '..', '..', 'packages', 'router-core', 'package.json');

describe('router-core 包', () => {
  it('能通过 @hermes/router-core 导入', () => {
    expect(ROUTER_CORE_VERSION).toBe('0.1.2');
  });

  it('版本号与 package.json 一致,防止两边漂移', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as { version: string };
    expect(ROUTER_CORE_VERSION).toBe(pkg.version);
  });
});
