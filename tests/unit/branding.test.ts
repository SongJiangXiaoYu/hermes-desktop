import { describe, expect, it } from 'vitest';
import { APP_NAME, APP_NAME_EN, APP_VERSION } from '@hermes/shared';

describe('品牌常量', () => {
  it('显示名为「月牙桥边 Agent」', () => {
    expect(APP_NAME).toBe('月牙桥边 Agent');
  });

  it('英文名可用', () => {
    expect(APP_NAME_EN).toBe('Yueya Qiaobian Agent');
  });

  it('版本号非空', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
