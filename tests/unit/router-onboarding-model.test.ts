import { describe, expect, it } from 'vitest';
import {
  routerModeLabel,
  ROUTER_DEFAULT_SETTINGS
} from '../../packages/ui/src/components/settingsModel.js';

describe('首启向导的模型来源文案', () => {
  it('自带 Key', () => {
    expect(routerModeLabel('ownKey')).toBe('自带 API Key');
  });
  it('月牙调度', () => {
    expect(routerModeLabel('router')).toBe('月牙调度');
  });
  it('未知模式原样回显,不编造', () => {
    expect(routerModeLabel('zzz')).toBe('zzz');
  });
});

describe('月牙调度写进设置的默认模型', () => {
  it('provider 是 yueya', () => {
    expect(ROUTER_DEFAULT_SETTINGS.defaultProvider).toBe('yueya');
  });

  it('模型 id 带前缀 —— 裸名会被服务端 400 拒掉', () => {
    expect(ROUTER_DEFAULT_SETTINGS.defaultModel).toBe('yueya/auto');
    expect(ROUTER_DEFAULT_SETTINGS.defaultModel.startsWith('yueya/')).toBe(true);
  });
});
