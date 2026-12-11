import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StatusBar } from '@hermes/ui/components/StatusBar';

describe('状态栏的调度回执', () => {
  it('有回执时显示本次模型与成本', () => {
    const html = renderToStaticMarkup(
      <StatusBar
        connected={true}
        routerUsage={{
          provider: 'minimax',
          model: 'MiniMax-M3.1-Flash',
          costUsd: 0,
          priced: false,
          difficulty: 'normal',
          decisionSource: 'rule_fallback',
          decisionLatencyMs: 30,
          // 那一跳压根没发出去(没有上游密钥)→ 决策模型是空串
          decisionModel: ''
        }}
      />
    );
    expect(html).toContain('MiniMax-M3.1-Flash');
    // 没核对过的价要说「未定价」,不能显示成 0 元
    expect(html).toContain('未定价');
    expect(html).not.toContain('$0.0000');
  });

  it('没有回执就整格不显示,也不写占位的模型名', () => {
    const html = renderToStaticMarkup(<StatusBar connected={true} />);
    expect(html).not.toContain('未定价');
    expect(html).not.toContain('未知模型');
  });

  it('有决策字段时,状态栏一行讲清这次是 AI 判的还是规则兜底的', () => {
    const html = renderToStaticMarkup(
      <StatusBar
        connected={true}
        routerUsage={{
          provider: 'yueya',
          model: 'MiniMax-M3',
          costUsd: 0.000005,
          priced: true,
          difficulty: 'hard',
          decisionSource: 'ai',
          decisionLatencyMs: 1200,
          decisionModel: 'minimax-m31-flash'
        }}
      />
    );
    expect(html).toContain('AI 判 偏难');
    expect(html).toContain('决策');
    // 用了哪个模型、决策花了多久,一行说完
    expect(html).toContain('MiniMax-M3');
    expect(html).toContain('1.2s');
  });

  it('规则兜底要写明不是 AI 判的', () => {
    const html = renderToStaticMarkup(
      <StatusBar
        connected={true}
        routerUsage={{
          provider: 'yueya',
          model: 'MiniMax-M3.1-Flash',
          costUsd: 0,
          priced: false,
          difficulty: 'normal',
          decisionSource: 'rule_fallback',
          decisionLatencyMs: 12,
          decisionModel: ''
        }}
      />
    );
    expect(html).toContain('规则兜底(中等)');
    // 兜底不能看起来像一次正常的 AI 判断
    expect(html).not.toContain('AI 判');
  });
});
