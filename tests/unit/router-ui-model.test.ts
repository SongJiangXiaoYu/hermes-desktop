import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@hermes/shared';
import {
  DECISION_FALLBACK_NOT_SENT,
  DECISION_FALLBACK_REASONS
} from '@hermes/router-core';
import {
  routerBalanceLabel,
  routerCostLabel,
  routerDecisionConfidenceLabel,
  routerDecisionFallbackCostHint,
  routerDecisionFallbackLabel,
  routerDecisionLabel,
  routerDecisionLatencyLabel,
  routerDecisionPreferredLabel,
  routerDifficultyLabel,
  routerProviderLabel,
  routerUsageCostLabel,
  routerUsageErrorLabel,
  routerUsageFromEvent,
  routerUsageStatusLabel
} from '../../packages/ui/src/components/settingsModel.js';

describe('调度界面文案', () => {
  it('未定价就写未定价,不写 0 元', () => {
    expect(routerCostLabel(0, false)).toBe('未定价');
  });

  it('已定价的小额保留 6 位', () => {
    expect(routerCostLabel(0.0012, true)).toBe('$0.001200');
  });

  it('已定价的大额保留 4 位', () => {
    expect(routerCostLabel(1.23456, true)).toBe('$1.2346');
  });

  it('零成本显示 0', () => {
    expect(routerCostLabel(0, true)).toBe('$0.0000');
  });

  it('金额算坏了就说未定价,不写 $NaN', () => {
    // NaN 走到 toFixed 会变成 '$NaN' —— 那不是金额
    expect(routerCostLabel(Number.NaN, true)).toBe('未定价');
  });

  it('余额未定价时写未定价,不写 0 USD', () => {
    expect(routerBalanceLabel(0, false)).toBe('未定价');
    expect(routerBalanceLabel(5, false)).toBe('未定价');
  });

  it('余额已定价时写美元金额', () => {
    expect(routerBalanceLabel(5, true)).toBe('5 USD');
  });

  it('余额标志缺失按未定价处理(老版本调度服务)', () => {
    // 不知道就说不知道 —— 不能把 0 当成钱。
    expect(routerBalanceLabel(0, undefined)).toBe('未定价');
  });

  it('provider 展示名', () => {
    expect(routerProviderLabel('yueya')).toBe('月牙调度');
    expect(routerProviderLabel('minimax')).toBe('MiniMax');
  });
});

/**
 * 降级原因的清单**从 router-core 直接取**,不在这里抄一份。
 *
 * 抄的那份必然漂移:加一个原因忘了改这份清单,下面的用例就少查一个,
 * 而界面显示成裸标签 —— 那正是这条用例要拦的事。
 */
const FALLBACK_REASONS = DECISION_FALLBACK_REASONS;

/** 主动没发的那一跳:没有 token、没有钱。 */
const NOT_SENT_REASONS = DECISION_FALLBACK_NOT_SENT;

describe('决策结论的界面文案', () => {
  it('AI 判的显示成「AI 判 + 难度」', () => {
    expect(routerDecisionLabel('ai', 'hard')).toBe('AI 判 偏难');
    expect(routerDecisionLabel('ai', 'easy')).toBe('AI 判 简单');
    expect(routerDecisionLabel('ai', 'normal')).toBe('AI 判 中等');
  });

  it('规则兜底要写明不是 AI 判的', () => {
    expect(routerDecisionLabel('rule_fallback', 'normal')).toBe('规则兜底(中等)');
    // 兜底不能看起来像一次正常的 AI 判断
    expect(routerDecisionLabel('rule_fallback', 'normal')).not.toContain('AI 判');
  });

  it('钉住的模型显示成「指定模型」,不能落进「规则兜底」那一支', () => {
    // 钉住 = 客户端点名要这个模型,这一跳压根没有决策跳,难度也没判过。
    expect(routerDecisionLabel('pinned', '')).toBe('指定模型(未识别)');
    expect(routerDecisionLabel('pinned', 'normal')).toBe('指定模型(中等)');
    // **别让 pinned 落进「规则兜底」那一支** —— 那是在说假话:
    // 这次压根不是规则选的,是客户端自己点的名。
    expect(routerDecisionLabel('pinned', '')).not.toContain('规则兜底');
    expect(routerDecisionLabel('pinned', '')).not.toContain('AI 判');
  });

  it('难度不是三种合法值时写「未识别」,不猜成「中等」', () => {
    // 服务端只写 easy/normal/hard,但界面不能把读不懂的值猜成「中等」——
    // 猜出来的难度看起来跟真的一样,那是拿猜的数据冒充结论。
    expect(routerDecisionLabel('ai', '')).toBe('AI 判 未识别');
    expect(routerDecisionLabel('ai', 'weird')).toBe('AI 判 未识别');
    expect(routerDecisionLabel('rule_fallback', '')).toBe('规则兜底(未识别)');
    expect(routerDecisionLabel('ai', 'weird')).not.toContain('中等');
    expect(routerDecisionLabel('rule_fallback', 'weird')).not.toContain('中等');
  });

  it('三种合法难度照旧', () => {
    expect(routerDifficultyLabel('easy')).toBe('简单');
    expect(routerDifficultyLabel('normal')).toBe('中等');
    expect(routerDifficultyLabel('hard')).toBe('偏难');
    expect(routerDifficultyLabel('')).toBe('未识别');
  });

  it('降级原因有中文说法', () => {
    expect(routerDecisionFallbackLabel('ai_timeout')).toBe('决策超时');
    expect(routerDecisionFallbackLabel('ai_violated_pool')).toBe('AI 点名了不在候选池里的模型');
  });

  it('十四个降级原因都有中文说法(整轮降级 12 个 + 分工被丢 2 个)', () => {
    for (const reason of FALLBACK_REASONS) {
      const label = routerDecisionFallbackLabel(reason);
      expect(label.length).toBeGreaterThan(0);
      // 漏一个就会回落到 default(把裸标签原样吐出来)—— 那不是中文说法
      expect(label).not.toBe(reason);
    }
  });

  it('降级原因分两类:主动没发 vs 发了但没拿到可用结论', () => {
    for (const reason of NOT_SENT_REASONS) {
      expect(routerDecisionFallbackCostHint(reason)).toContain('没有发出去');
    }
    for (const reason of FALLBACK_REASONS) {
      if ((NOT_SENT_REASONS as readonly string[]).includes(reason)) continue;
      expect(routerDecisionFallbackCostHint(reason)).toContain('已经发出去了');
    }
  });

  it('不认识的降级原因不猜那一跳有没有花钱', () => {
    expect(routerDecisionFallbackCostHint('some_future_reason')).toBe('');
  });

  it('把握值合法才按百分比显示', () => {
    expect(routerDecisionConfidenceLabel('ai', '', 0.9)).toBe('把握:90%');
    expect(routerDecisionConfidenceLabel('ai', '', 0)).toBe('把握:0%');
    expect(routerDecisionConfidenceLabel('ai', '', 1)).toBe('把握:100%');
  });

  it('把握值非法时写「非法」,不许夹逼成看着正常的百分比', () => {
    // 服务端先看池子、后看把握:池子被否决时把握值压根没被查过,
    // 非法值(5)原样记进账本。夹逼成 100% 会让用户读成「AI 有 100% 把握」。
    const label = routerDecisionConfidenceLabel('rule_fallback', 'ai_violated_pool', 5);
    expect(label).toContain('非法');
    expect(label).not.toContain('100%');
    expect(label).not.toContain('500%');
    // 结论没被采纳这件事也要说清楚
    expect(label).toContain('未采纳');
  });

  it('AI 判的把握值非法时也不许显示成百分比', () => {
    const label = routerDecisionConfidenceLabel('ai', '', 5);
    expect(label).toContain('非法');
    expect(label).not.toContain('100%');
  });

  it('把握值非法时,连「置信度不合法」那个降级原因也不显示百分比', () => {
    const label = routerDecisionConfidenceLabel('rule_fallback', 'ai_invalid_confidence', 5);
    expect(label).not.toContain('500%');
    expect(label).not.toContain('100%');
    expect(label).toContain('未采纳');
  });

  it('缺把握值(读不到)就不显示这一项,不拿 0 冒充', () => {
    // null = 记录里没有这个字段。补零值会把「读不到」伪装成「AI 一点把握都没有」。
    expect(routerDecisionConfidenceLabel('ai', '', null)).toBe('');
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_violated_pool', null)).toBe('');
  });

  it('兜底时那个把握是「AI 给的、没被采纳的把握」', () => {
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_tier_mismatch', 0.8))
      .toBe('AI 给的把握:80%(未采纳)');
  });

  it('AI 压根没给出可用结论时不显示把握', () => {
    // 那时的 0 是「没有结论」,不是「AI 没把握」—— 不拿它冒充结论
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_unparseable', 0)).toBe('');
    expect(routerDecisionConfidenceLabel('rule_fallback', 'no_upstream_key', 0)).toBe('');
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_timeout', 0)).toBe('');
  });

  it('AI 没给过把握值时,不许显示成「AI 给过 0%」', () => {
    // ai_invalid_confidence 这条路径:AI 的把握值没过 [0,1] 的校验。
    // AI 给 0 是合法的、走不到这条路径 —— 账本里记着的 0 必定是服务端补的占位,
    // AI 压根没给过把握值。显示成「AI 给的把握:0%」等于替 AI 说话。
    const label = routerDecisionConfidenceLabel('rule_fallback', 'ai_invalid_confidence', 0);
    expect(label).not.toContain('0%');
    expect(label).not.toContain('把握:0');
    expect(label).toContain('没给过把握值');
    expect(label).toContain('未采纳');
  });

  it('兜底路径上记成 0 的把握值不显示:分不清是 AI 给的还是服务端补的', () => {
    // 池子被否决 / 难度不合法 / 档位不符这几条路径上,服务端记的是 AI 原样给的数
    // (缺了就补 0)。补出来的 0 与 AI 真的给的 0 分不清 —— 宁可少说,也不说错。
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_violated_pool', 0)).toBe('');
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_invalid_difficulty', 0)).toBe('');
    expect(routerDecisionConfidenceLabel('rule_fallback', 'ai_tier_mismatch', 0)).toBe('');
    expect(routerDecisionConfidenceLabel('rule_fallback', 'model_not_found', 0)).toBe('');
  });
});

describe('「AI 原本想用 vs 实际用了」', () => {
  it('在同一个 id 体系里比:模型 id 对模型 id', () => {
    expect(routerDecisionPreferredLabel({
      preferred: 'minimax-m31-flash',
      usedModelId: 'minimax-m3',
      kind: 'usage',
      source: 'rule_fallback'
    })).toBe('AI 原本想用:minimax-m31-flash(实际用了 minimax-m3)');
  });

  it('AI 点名的就是实际用的那个:不说差异', () => {
    expect(routerDecisionPreferredLabel({
      preferred: 'minimax-m31-flash',
      usedModelId: 'minimax-m31-flash',
      kind: 'usage',
      source: 'ai'
    })).toBe('');
  });

  it('拿不到实际用的模型 id:不猜「实际用了谁」', () => {
    expect(routerDecisionPreferredLabel({
      preferred: 'minimax-m31-flash',
      usedModelId: '',
      kind: 'usage',
      source: 'rule_fallback'
    })).toBe('AI 原本想用:minimax-m31-flash');
  });

  it('决策行上没有「实际用了」这回事', () => {
    // 决策行记的是决策模型自己,执行用的模型记在执行行上
    expect(routerDecisionPreferredLabel({
      preferred: 'minimax-m31-flash',
      usedModelId: 'minimax-m31-flash',
      kind: 'decision',
      source: 'ai'
    })).toBe('AI 原本想用:minimax-m31-flash');
  });
});

describe('router_usage 事件 → 调度回执', () => {
  it('七个决策字段一起带过去', () => {
    const ev: CoreEvent = {
      kind: 'router_usage',
      sessionId: 's-1',
      requestId: 'req-1',
      provider: 'yueya',
      model: 'MiniMax-M3.1-Flash',
      tier: 'flagship',
      costUsd: 0.000005,
      priced: true,
      usageEstimated: false,
      difficulty: 'hard',
      decisionSource: 'ai',
      decisionModel: 'minimax-m31-flash',
      decisionPreferred: 'minimax-m3',
      decisionReason: '要改一整套协议',
      decisionConfidence: 0.8,
      decisionLatencyMs: 1200,
      // 分工(JSON 字符串;没有分工就是 '[]')
      decisionWorkers: '[]',
      // 分工被丢弃的原因(没有丢弃就是空串)
      decisionWorkersReason: '',
      // 参数被丢弃的原因(没有丢弃就是空串)
      decisionParamsReason: ''
    };
    const receipt = routerUsageFromEvent(ev);
    expect(receipt?.decisionSource).toBe('ai');
    expect(receipt?.difficulty).toBe('hard');
    expect(receipt?.decisionModel).toBe('minimax-m31-flash');
    expect(receipt?.decisionPreferred).toBe('minimax-m3');
    expect(receipt?.decisionReason).toBe('要改一整套协议');
    expect(receipt?.decisionConfidence).toBe(0.8);
    expect(receipt?.decisionLatencyMs).toBe(1200);
  });

  it('不是调度回执的事件返回 null', () => {
    const ev: CoreEvent = { kind: 'core.ready', version: '0.1.2' };
    expect(routerUsageFromEvent(ev)).toBeNull();
  });
});

/**
 * 账本一行的状态:失败的那一跳不能被渲染成一次「免费的调用」。
 */
describe('流水行的状态标签', () => {
  it('成功行写「正常」', () => {
    expect(routerUsageStatusLabel('ok', '')).toBe('正常');
  });

  it('失败行写「失败」并带上原因', () => {
    expect(routerUsageStatusLabel('error', '上游中途断流: fetch failed'))
      .toBe('失败:上游中途断流: fetch failed');
  });

  it('失败但没有原因时也要写「失败」', () => {
    // 只写一个「失败」也比什么都不写强 —— 失败不能被咽下去
    expect(routerUsageStatusLabel('error', '')).toBe('失败');
  });

  it('不认识的 status 写「状态未知」,不猜成「正常」', () => {
    expect(routerUsageStatusLabel('weird', '')).toBe('状态未知');
    expect(routerUsageStatusLabel('', '')).toBe('状态未知');
    expect(routerUsageStatusLabel('weird', '')).not.toContain('正常');
  });

  it('失败原因太长就截断,但不能整条丢掉', () => {
    const long = 'x'.repeat(500);
    const label = routerUsageErrorLabel(long);
    expect(label.length).toBeLessThan(long.length);
    expect(label.startsWith('xxx')).toBe(true);
  });

  it('空原因就是空串', () => {
    expect(routerUsageErrorLabel('')).toBe('');
    expect(routerUsageErrorLabel('   ')).toBe('');
  });
});

/**
 * 失败行的金额:**不能显示成 $0.0000** —— 那读着像免费。
 */
describe('流水行的金额标签', () => {
  it('成功行照旧走原来的口径', () => {
    expect(routerUsageCostLabel('ok', 0.000011, true)).toBe('$0.000011');
    expect(routerUsageCostLabel('ok', 0, false)).toBe('未定价');
  });

  it('失败行不显示 $0.0000,改说「未计费」', () => {
    expect(routerUsageCostLabel('error', 0, true)).toBe('未计费');
    expect(routerUsageCostLabel('error', 0, true)).not.toContain('$0.0000');
  });

  it('失败但账本里记到了钱:照实写金额,不说「未计费」', () => {
    // 上游回了内容但没法解析 —— 那一跳真的花了钱,说「未计费」是撒谎
    expect(routerUsageCostLabel('error', 0.000004, true)).toBe('已计费 $0.000004');
  });

  it('失败且金额算坏了:也不写 $NaN', () => {
    const label = routerUsageCostLabel('error', Number.NaN, true);
    expect(label).not.toContain('NaN');
    expect(label).toBe('未计费');
  });

  it('不计入账的那一跳(托管模式下的路由开销)写「不计入账单」', () => {
    // 不能显示成 $0.0000 —— 那读着像免费。
    const label = routerUsageCostLabel('ok', 0.000043, true, { billed: false });
    expect(label).toBe('不计入账单');
    expect(label).not.toContain('$0.0000');
  });

  it('计入账的那一跳照旧显示金额', () => {
    expect(routerUsageCostLabel('ok', 0.000043, true, { billed: true })).toBe('$0.000043');
  });
});

/**
 * 状态栏里的决策耗时:那一跳压根没发过时不显示耗时。
 */
describe('状态栏里的决策耗时', () => {
  it('那一跳没发过:写「未发起决策」', () => {
    // 那个耗时是算规则兜底花的,不是「判了一次」花的
    expect(routerDecisionLatencyLabel('', 0)).toBe('未发起决策');
    expect(routerDecisionLatencyLabel('', 3)).toBe('未发起决策');
  });

  it('那一跳发过:照旧显示耗时', () => {
    expect(routerDecisionLatencyLabel('minimax-m31-flash', 1200)).toBe('决策 1.2s');
    expect(routerDecisionLatencyLabel('minimax-m31-flash', 30)).toBe('决策 0.0s');
  });

  it('耗时不是有限数:不显示 0', () => {
    expect(routerDecisionLatencyLabel('minimax-m31-flash', Number.NaN)).toBe('决策耗时未知');
  });
});
