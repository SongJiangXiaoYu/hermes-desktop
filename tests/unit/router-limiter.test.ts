import { describe, expect, it, beforeEach } from 'vitest';
import { openRouterDb } from '../../apps/router/src/db.js';
import {
  RATE_LIMIT_RETRY_AFTER_SEC,
  acquireProviderSlot,
  activeProviderSlots,
  resetProviderSlots
} from '../../apps/router/src/limiter.js';
import { refreshPolicies } from '../../apps/router/src/policy.js';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 接入网关的限流闸 —— 单测。
 *
 * 钉住三件事:
 *  1. 上限 0(默认)= 不限 —— 与平台上线前逐字节一致;
 *  2. 超过上限就拿不到名额(不是排队、不是悄悄放行);
 *  3. 释放是幂等的 —— 同一次请求走多条出口也不会把名额多放掉。
 */
describe('供应商并发限流闸', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = openRouterDb(':memory:');
    resetProviderSlots();
  });

  const setLimit = (provider: string, max: number): void => {
    db.prepare(
      'INSERT INTO platform_provider(provider, max_concurrency, updated_at) VALUES(?,?,?)' +
        ' ON CONFLICT(provider) DO UPDATE SET max_concurrency = excluded.max_concurrency'
    ).run(provider, max, Date.now());
    // 策略有 2 秒 TTL 缓存:强制重读,别让测试去 sleep 等缓存过期。
    refreshPolicies(db);
  };

  it('默认(上限 0)= 不限:连着拿十个名额都行', () => {
    const slots = [];
    for (let i = 0; i < 10; i++) {
      const s = acquireProviderSlot('minimax', db);
      expect(s.ok).toBe(true);
      slots.push(s);
    }
    expect(activeProviderSlots('minimax')).toBe(10);
    slots.forEach((s) => s.release());
    expect(activeProviderSlots('minimax')).toBe(0);
  });

  it('超过上限就拿不到名额', () => {
    setLimit('minimax', 2);
    const a = acquireProviderSlot('minimax', db);
    const b = acquireProviderSlot('minimax', db);
    const c = acquireProviderSlot('minimax', db);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(c.ok).toBe(false);
    if (!c.ok) {
      expect(c.limit).toBe(2);
      expect(c.active).toBe(2);
      expect(c.retryAfterSec).toBe(RATE_LIMIT_RETRY_AFTER_SEC);
    }
  });

  it('释放之后名额又能拿到', () => {
    setLimit('minimax', 1);
    const a = acquireProviderSlot('minimax', db);
    expect(a.ok).toBe(true);
    expect(acquireProviderSlot('minimax', db).ok).toBe(false);
    a.release();
    expect(activeProviderSlots('minimax')).toBe(0);
    expect(acquireProviderSlot('minimax', db).ok).toBe(true);
  });

  it('释放是幂等的:调两次不会多放一个名额', () => {
    setLimit('minimax', 1);
    const a = acquireProviderSlot('minimax', db);
    const b = acquireProviderSlot('minimax', db);
    expect(b.ok).toBe(false);
    a.release();
    a.release();
    a.release();
    // 多放了就等于限流失效 —— 上限 1 时并发必须是 1。
    expect(activeProviderSlots('minimax')).toBe(0);
    expect(acquireProviderSlot('minimax', db).ok).toBe(true);
    expect(acquireProviderSlot('minimax', db).ok).toBe(false);
  });

  it('各家供应商各算各的(不是全局一个池子)', () => {
    setLimit('minimax', 1);
    setLimit('deepseek', 1);
    expect(acquireProviderSlot('minimax', db).ok).toBe(true);
    expect(acquireProviderSlot('minimax', db).ok).toBe(false);
    expect(acquireProviderSlot('deepseek', db).ok).toBe(true);
  });
});
