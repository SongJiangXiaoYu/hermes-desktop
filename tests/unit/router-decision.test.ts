import { describe, expect, it } from 'vitest';
import {
  classifyDifficulty,
  extractFeatures,
  tierForDifficulty,
  validateDecision,
  type DecisionCandidate
} from '@hermes/router-core';

const CANDIDATES: DecisionCandidate[] = [
  { id: 'm31-flash', provider: 'minimax', model: 'MiniMax-M3.1-Flash', tier: 'fast', ctxWindow: 1000000, supportsTools: true, desc: '' },
  { id: 'm3', provider: 'minimax', model: 'MiniMax-M3', tier: 'flagship', ctxWindow: 1000000, supportsTools: true, desc: '' }
];

describe('特征提取', () => {

  it('数出最后一条用户消息的字符数', () => {
    const f = extractFeatures([{ role: 'user', content: '你好世界' }]);
    expect(f.msgLen).toBe(4);
    expect(f.turn).toBe(1);
  });

  it('认出代码块', () => {
    const f = extractFeatures([{ role: 'user', content: '```js\nconst a = 1;\n```' }]);
    expect(f.hasCode).toBe(true);
  });

  it('认出文件路径', () => {
    const f = extractFeatures([{ role: 'user', content: '看看 src/agent/runner.ts' }]);
    expect(f.hasCode).toBe(true);
  });

  it('认出命令行', () => {
    const f = extractFeatures([{ role: 'user', content: 'npm run build' }]);
    expect(f.hasCode).toBe(true);
  });

  it('认出多步要求(序列词)', () => {
    const f = extractFeatures([{ role: 'user', content: '先做第一步，然后做第二步，接着收尾' }]);
    expect(f.multiStep).toBe(true);
  });

  it('认出多步要求(三个并列项)', () => {
    const f = extractFeatures([{ role: 'user', content: '要写代码、写测试、写文档' }]);
    expect(f.multiStep).toBe(true);
  });

  it('两个并列项不算多步', () => {
    const f = extractFeatures([{ role: 'user', content: '要写代码、写测试' }]);
    expect(f.multiStep).toBe(false);
  });

  it('一个序列词不算多步(「最后」是常见词,不能只看有没有)', () => {
    const f = extractFeatures([{ role: 'user', content: '最后的结果是什么' }]);
    expect(f.multiStep).toBe(false);
  });

  it('两个序列词就是多步', () => {
    const f = extractFeatures([{ role: 'user', content: '然后做这个，接着做那个' }]);
    expect(f.multiStep).toBe(true);
  });

  it('「最后的结果是什么」不该被判成 hard(否则会被路由到更贵的档位)', () => {
    const f = extractFeatures([{ role: 'user', content: '最后的结果是什么' }]);
    expect(f.multiStep).toBe(false);
    expect(classifyDifficulty(f)).toBe('easy');
  });

  it('估算已有上下文的 token 数(按 4 字符 1 token)', () => {
    const f = extractFeatures([
      { role: 'user', content: 'a'.repeat(400) },
      { role: 'assistant', content: 'b'.repeat(400) },
      { role: 'user', content: '现在呢' }
    ]);
    expect(f.ctxTokens).toBe(200);
  });

  it('数出工具调用次数', () => {
    const f = extractFeatures([
      { role: 'user', content: '干活' },
      { role: 'tool', content: 'ok' },
      { role: 'tool', content: 'ok' },
      { role: 'tool', content: 'ok' }
    ]);
    expect(f.toolCalls).toBe(3);
  });

  it('认出上一轮失败', () => {
    const f = extractFeatures([
      { role: 'user', content: '干活' },
      { role: 'tool', content: 'Error: ENOENT no such file' },
      { role: 'user', content: '再来' }
    ]);
    expect(f.prevFailed).toBe(true);
  });

  it('用户说「不对，重来」也算上一轮失败', () => {
    const f = extractFeatures([
      { role: 'user', content: '干活' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '不对，重来' }
    ]);
    expect(f.prevFailed).toBe(true);
  });

describe('否定反馈的判定要收窄(R1:误判一次多收一倍旗舰价)', () => {
  const prevFailed = (content: string): boolean => extractFeatures([
    { role: 'user', content: '干活' },
    { role: 'assistant', content: '好的' },
    { role: 'user', content }
  ]).prevFailed;

  it('独立成句的否定仍然认(那些是真的在否定上一轮)', () => {
    expect(prevFailed('不对，重来')).toBe(true);
    expect(prevFailed('不对')).toBe(true);
    expect(prevFailed('这不对')).toBe(true);
    expect(prevFailed('不行，换一个')).toBe(true);
    expect(prevFailed('错了')).toBe(true);
    expect(prevFailed('不能用，重写')).toBe(true);
    expect(prevFailed('好的，不对，重来')).toBe(true);
  });

  it('要求返工的措辞照旧认(没有歧义)', () => {
    expect(prevFailed('重来')).toBe(true);
    expect(prevFailed('重做一遍')).toBe(true);
    expect(prevFailed('不是这个')).toBe(true);
    expect(prevFailed('不是我要的')).toBe(true);
  });

  it('否定词只是更大短语的一部分 → 不算否定反馈', () => {
    // 这几句以前会被当成否定 → 难度上 hard → 任务被路由到旗舰档,
    // 一次多收一倍旗舰价。
    expect(prevFailed('把不对的地方改好')).toBe(false);
    expect(prevFailed('写错了文档')).toBe(false);
    expect(prevFailed('这个方案不行吗？')).toBe(false);
    expect(prevFailed('找出代码里不对的地方')).toBe(false);
  });
});
  it('用户说普通内容不算上一轮失败', () => {
    const f = extractFeatures([
      { role: 'user', content: '干活' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' }
    ]);
    expect(f.prevFailed).toBe(false);
  });

  it('载荷不是数组时给出零值而不是抛错', () => {
    const f = extractFeatures('不是数组');
    expect(f.msgLen).toBe(0);
    expect(f.turn).toBe(0);
  });
});

describe('规则兜底的难度判定', () => {

  it('含代码即 hard', () => {
    expect(classifyDifficulty({ msgLen: 10, hasCode: true, multiStep: false, ctxTokens: 0, toolCalls: 0, prevFailed: false, turn: 1 })).toBe('hard');
  });

  it('短且干净且上下文小是 easy', () => {
    expect(classifyDifficulty({ msgLen: 10, hasCode: false, multiStep: false, ctxTokens: 100, toolCalls: 0, prevFailed: false, turn: 1 })).toBe('easy');
  });

  it('其余是 normal', () => {
    expect(classifyDifficulty({ msgLen: 500, hasCode: false, multiStep: false, ctxTokens: 100, toolCalls: 0, prevFailed: false, turn: 1 })).toBe('normal');
  });

  it('上下文超 30000 是 hard', () => {
    expect(classifyDifficulty({ msgLen: 10, hasCode: false, multiStep: false, ctxTokens: 30001, toolCalls: 0, prevFailed: false, turn: 1 })).toBe('hard');
  });
});

describe('规则兜底的档位选择', () => {

  it('commander + easy 走 fast', () => {
    expect(tierForDifficulty('commander', 'easy', ['fast', 'flagship'])).toBe('fast');
  });

  it('commander + hard 走 flagship', () => {
    expect(tierForDifficulty('commander', 'hard', ['fast', 'flagship'])).toBe('flagship');
  });

  it('commander + normal 在没有 balanced 时宁可用旗舰也不退回 fast', () => {
    expect(tierForDifficulty('commander', 'normal', ['fast', 'flagship'])).toBe('flagship');
  });

  it('batch 角色固定用 fast 档,难度不影响', () => {
    expect(tierForDifficulty('batch', 'hard', ['fast'])).toBe('fast');
  });

  it('角色允许的档位一个都没有时返回 null', () => {
    expect(tierForDifficulty('commander', 'easy', [])).toBeNull();
  });
});

describe('决策结论校验', () => {

  it('合法结论通过', () => {
    const r = validateDecision({ difficulty: 'hard', preferred_model: 'm3', reason: '要改核心逻辑', confidence: 0.9 }, CANDIDATES);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.preferredModel).toBe('m3');
      expect(r.value.difficulty).toBe('hard');
    }
  });

  it('点名池外的模型 → ai_violated_pool', () => {
    const r = validateDecision({ difficulty: 'hard', preferred_model: '别人的模型', reason: 'x', confidence: 1 }, CANDIDATES);
    expect(r).toEqual({ ok: false, reason: 'ai_violated_pool' });
  });

  it('非法难度 → ai_invalid_difficulty', () => {
    const r = validateDecision({ difficulty: '很容易', preferred_model: 'm3', reason: 'x', confidence: 1 }, CANDIDATES);
    expect(r).toEqual({ ok: false, reason: 'ai_invalid_difficulty' });
  });

  it('置信度不是有限数 → ai_invalid_confidence', () => {
    const r = validateDecision({ difficulty: 'hard', preferred_model: 'm3', reason: 'x', confidence: NaN }, CANDIDATES);
    expect(r).toEqual({ ok: false, reason: 'ai_invalid_confidence' });
  });

  it('置信度超出 [0,1] → ai_invalid_confidence', () => {
    const r = validateDecision({ difficulty: 'hard', preferred_model: 'm3', reason: 'x', confidence: 1.5 }, CANDIDATES);
    expect(r).toEqual({ ok: false, reason: 'ai_invalid_confidence' });
  });

  it('不是对象 → ai_unparseable', () => {
    expect(validateDecision('一段话', CANDIDATES)).toEqual({ ok: false, reason: 'ai_unparseable' });
  });

  it('缺 preferred_model → ai_unparseable', () => {
    expect(validateDecision({ difficulty: 'hard', reason: 'x', confidence: 1 }, CANDIDATES)).toEqual({ ok: false, reason: 'ai_unparseable' });
  });

  it('档位与难度相容时通过', () => {
    const r = validateDecision({ difficulty: 'easy', preferred_model: 'm31-flash', reason: 'x', confidence: 1 }, CANDIDATES);
    expect(r.ok).toBe(true);
  });

  it('池里存在相容档位却选了别的档位 → ai_tier_mismatch', () => {
    const r = validateDecision({ difficulty: 'easy', preferred_model: 'm3', reason: 'x', confidence: 1 }, CANDIDATES);
    expect(r).toEqual({ ok: false, reason: 'ai_tier_mismatch' });
  });

  it('池里没有相容档位时不算违规', () => {
    const onlyFlagship: DecisionCandidate[] = [CANDIDATES[1]!];
    const r = validateDecision({ difficulty: 'easy', preferred_model: 'm3', reason: 'x', confidence: 1 }, onlyFlagship);
    expect(r.ok).toBe(true);
  });
});
