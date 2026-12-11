/**
 * 调度元数据的字段契约。
 *
 * 这条护栏管的是「字段名只有一处真源」:
 * 协议里改个名或加个字段,服务端会跟着改(satisfies RouterMeta),
 * 客户端却可能读不到 —— 两边都编译通过,界面却把已定价的调用显示成「未定价」。
 *
 * 所以客户端读的字段名集合必须等于 RouterMeta 的键集合:
 * 漂移要在这条测试上变红,而不只是等上线才发现。
 */
import { describe, expect, it } from 'vitest';
import { ROUTER_META_KEYS } from '@hermes/router-core';
import { YUEYA_META_KEYS } from '@hermes/core/providers/yueya';

describe('调度元数据字段契约', () => {
  it('客户端读的字段名集合 == RouterMeta 的键集合', () => {
    expect([...YUEYA_META_KEYS].sort()).toEqual([...ROUTER_META_KEYS].sort());
  });

  it('RouterMeta 里那些决定「界面显示什么」的字段都在', () => {
    // 防「两边一起改名,上面那条照样绿」:这几个字段是显示口径的关键。
    for (const key of ['request_id', 'cost_usd', 'priced', 'usage_estimated']) {
      expect(ROUTER_META_KEYS).toContain(key);
    }
  });

  it('决策字段一个都不能少', () => {
    // 决策结果必须完整:判了什么难度、结论从哪来、AI 点名了谁、为什么、把握多大、多久、
    // 这一次的批量分工,以及分工有没有被丢弃。
    // 少一个,客户端读 Meta 就整条作废 —— 那次调用在界面上就没了。
    for (const key of [
      'difficulty', 'decision_source', 'decision_model', 'decision_preferred',
      'decision_reason', 'decision_confidence', 'decision_latency_ms',
      'decision_workers', 'decision_workers_reason', 'decision_params_reason'
    ]) {
      expect(ROUTER_META_KEYS).toContain(key);
    }
  });
});
