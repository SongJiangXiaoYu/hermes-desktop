/**
 * 钉住模型的纯函数。
 *
 * 钉住 = 客户端点名要哪个模型,这一跳就发哪个(yueya/model/<模型 id>)。
 *
 * 这一层是纯函数(不读文件、不发请求):客户端与服务端共用同一份解析口径 ——
 * 两边各写一遍,改了一边另一边就会静默失配。
 */
import { describe, expect, it } from 'vitest';
import {
  parsePinnedModel,
  PINNED_MODEL_PREFIX,
  roleForTier
} from '@hermes/router-core';

describe('钉住的模型名解析', () => {
  it('认得出钉住形式,给出模型表里的 id', () => {
    expect(parsePinnedModel('yueya/model/minimax-m31-flash')).toBe('minimax-m31-flash');
  });

  it('角色名不是钉住形式', () => {
    expect(parsePinnedModel('yueya/auto')).toBeNull();
  });

  it('前缀后面没有 id → 不是合法形式', () => {
    expect(parsePinnedModel('yueya/model/')).toBeNull();
  });

  it('钉住形式只能带一个 id(不含斜杠)', () => {
    expect(parsePinnedModel('yueya/model/a/b')).toBeNull();
  });

  it('前缀只有一个真源:改前缀就改这一处', () => {
    expect(PINNED_MODEL_PREFIX).toBe('yueya/model/');
    expect(parsePinnedModel(PINNED_MODEL_PREFIX + 'kimi-k3')).toBe('kimi-k3');
  });

  it('不是 yueya 前缀的一律不认', () => {
    expect(parsePinnedModel('minimax-m31-flash')).toBeNull();
    expect(parsePinnedModel('')).toBeNull();
  });
});

describe('档位 → 角色(钉住那一跳在账本里记什么角色)', () => {
  it('快档 → 批量', () => {
    expect(roleForTier('fast')).toBe('batch');
  });

  it('批量档 → 批量', () => {
    expect(roleForTier('batch')).toBe('batch');
  });

  it('验收档 → 验收', () => {
    expect(roleForTier('judge')).toBe('judge');
  });

  it('中档 → 总指挥', () => {
    expect(roleForTier('balanced')).toBe('commander');
  });

  it('旗舰档 → 总指挥', () => {
    expect(roleForTier('flagship')).toBe('commander');
  });
});
