import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StatusBar } from '@hermes/ui/components/StatusBar';
import { RouterPanel, parseDecision, routerDecisionDetailItems } from '@hermes/ui/components/RouterPanel';
import { routerUsageFromEvent } from '@hermes/ui/components/settingsModel';
import type { CoreEvent } from '@hermes/shared';

/**
 * 调度回执到状态栏的接线。
 *
 * Task 11 把 router_usage 事件发上了总线,也给 StatusBar 加了 routerUsage 属性,
 * 但 App.tsx 没把两者连起来 —— 这里补的就是那一截。
 */
describe('调度回执接到状态栏', () => {
  it('router_usage 事件转成状态栏要显示的那份回执', () => {
    const ev: CoreEvent = {
      kind: 'router_usage',
      sessionId: 's-1',
      requestId: 'req-1',
      provider: 'yueya',
      model: 'yueya/auto',
      tier: 'commander',
      costUsd: 0,
      priced: false,
      usageEstimated: true,
      // 决策那七个字段是必填的 —— 少一个编译就不过(事件类型是必填的)
      difficulty: 'easy',
      decisionSource: 'ai',
      decisionModel: 'minimax-m31-flash',
      decisionPreferred: 'minimax-m31-flash',
      decisionReason: '任务简单',
      decisionConfidence: 0.9,
      decisionLatencyMs: 120,
      // 分工(JSON 字符串;没有分工就是 '[]')
      decisionWorkers: '[]',
      // 分工被丢弃的原因(没有丢弃就是空串)
      decisionWorkersReason: '',
      // 参数被丢弃的原因(没有丢弃就是空串)
      decisionParamsReason: ''
    };
    const receipt = routerUsageFromEvent(ev);
    expect(receipt).not.toBeNull();
    expect(receipt?.model).toBe('yueya/auto');
    expect(receipt?.priced).toBe(false);

    // 状态栏拿到就会把模型与成本写出来
    const html = renderToStaticMarkup(
      <StatusBar connected={true} routerUsage={receipt ?? undefined} />
    );
    expect(html).toContain('yueya/auto');
    // 价没核对过 —— 必须写「未定价」,不能写成 0 元
    expect(html).toContain('未定价');
    expect(html).not.toContain('$0.0000');
    expect(html).not.toContain('未知模型');
  });

  it('没有回执就没有回执 —— 不编造占位值', () => {
    const ev: CoreEvent = { kind: 'core.ready', version: '0.1.2' };
    expect(routerUsageFromEvent(ev)).toBeNull();

    const html = renderToStaticMarkup(<StatusBar connected={true} />);
    expect(html).not.toContain('未定价');
    expect(html).not.toContain('未知模型');
  });
});

describe('调度面板的状态与成本', () => {
  it('还没加载完说「正在读取」,不会说「还没配置令牌」', () => {
    // 加载失败时面板会走「错误 + 重试」分支;
    // 而不是停在「正在读取…」上装成还在加载。
    const html = renderToStaticMarkup(
      <RouterPanel onStatus={async () => null} onOpenWizard={() => {}} />
    );
    expect(html).toContain('正在读取调度状态');
    expect(html).not.toContain('还没配置调度令牌');
  });

  it('流水行未定价时写「未定价」,不写 0 元', () => {
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          usage: {
            requests: [{
              id: 'r-1',
              role: 'commander',
              provider: 'yueya',
              model: 'yueya/auto',
              inputTokens: 100,
              outputTokens: 50,
              costUsd: 0,
              priced: false,
              usageEstimated: true,
              status: 'ok',
              error: '',
              kind: 'usage',
              parentRequestId: 'r-0',
              decision: '',
              modelId: ''
            }]
          }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    expect(html).toContain('yueya/auto');
    expect(html).toContain('未定价');
    expect(html).not.toContain('$0.0000');
  });

  it('余额区未定价时写「未定价」,不写 0 USD', () => {
    // 余额的三个数是账本金额的和。账本里只要有没核对过单价的模型,
    // 这个和就少算了 —— 那时显示「已用 0 USD」会被读成「没花钱」。
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          balance: { quota_usd: 5, used_usd: 0, remaining_usd: 5, priced: false }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    expect(html).toContain('未定价');
    expect(html).not.toContain('0 USD');
    expect(html).not.toContain('5 USD');
  });

  it('余额区已定价时照常写美元金额', () => {
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          balance: { quota_usd: 5, used_usd: 0.000005, remaining_usd: 4.999995, priced: true }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    expect(html).toContain('0.000005 USD');
    expect(html).toContain('5 USD');
  });

  it('流水行带上决策后,面板写出这次是 AI 判的还是规则兜底的', () => {
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          usage: {
            requests: [{
              id: 'r-1',
              role: 'commander',
              provider: 'minimax',
              model: 'MiniMax-M3',
              inputTokens: 12,
              outputTokens: 6,
              costUsd: 0.000005,
              priced: true,
              usageEstimated: false,
              status: 'ok',
              error: '',
              kind: 'usage',
              parentRequestId: 'r-0',
              decision: JSON.stringify({
                difficulty: 'hard',
                source: 'ai',
                preferredModel: 'minimax-m3',
                reason: '要改一整套协议',
                confidence: 0.8,
                promptVersion: 'v1',
                fallbackReason: '',
                latencyMs: 1200
              }),
              modelId: 'minimax-m3'
            }]
          }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    expect(html).toContain('AI 判 偏难');
    expect(html).toContain('MiniMax-M3');
  });

  it('规则兜底的行要写明不是 AI 判的', () => {
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          usage: {
            requests: [{
              id: 'r-1',
              role: 'commander',
              provider: 'minimax',
              model: 'MiniMax-M3.1-Flash',
              inputTokens: 12,
              outputTokens: 6,
              costUsd: 0.000005,
              priced: true,
              usageEstimated: false,
              status: 'ok',
              error: '',
              kind: 'usage',
              parentRequestId: 'r-0',
              decision: JSON.stringify({
                difficulty: 'normal',
                source: 'rule_fallback',
                preferredModel: '',
                reason: '',
                confidence: 0,
                promptVersion: 'v1',
                fallbackReason: 'no_upstream_key',
                latencyMs: 3
              }),
              modelId: 'minimax-m31-flash'
            }]
          }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    expect(html).toContain('规则兜底(中等)');
    expect(html).not.toContain('AI 判');
  });

  it('决策那一跳与执行那一跳分列,不合并成一行', () => {
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          usage: {
            requests: [
              {
                id: 'r-0',
                role: 'commander',
                provider: 'minimax',
                model: 'MiniMax-M3.1-Flash',
                inputTokens: 8,
                outputTokens: 4,
                costUsd: 0.000004,
                priced: true,
                usageEstimated: false,
                status: 'ok',
                error: '',
                kind: 'decision',
                parentRequestId: '',
                decision: JSON.stringify({
                  difficulty: 'easy',
                  source: 'ai',
                  preferredModel: 'minimax-m31-flash',
                  reason: '任务简单',
                  confidence: 0.9,
                  promptVersion: 'v1',
                  fallbackReason: '',
                  latencyMs: 120
                }),
                modelId: 'minimax-m31-flash'
              },
              {
                id: 'r-1',
                role: 'commander',
                provider: 'minimax',
                model: 'MiniMax-M3.1-Flash',
                inputTokens: 12,
                outputTokens: 6,
                costUsd: 0.000005,
                priced: true,
                usageEstimated: false,
                status: 'ok',
                error: '',
                kind: 'usage',
                parentRequestId: 'r-0',
                decision: JSON.stringify({
                  difficulty: 'easy',
                  source: 'ai',
                  preferredModel: 'minimax-m31-flash',
                  reason: '任务简单',
                  confidence: 0.9,
                  promptVersion: 'v1',
                  fallbackReason: '',
                  latencyMs: 120
                }),
                modelId: 'minimax-m31-flash'
              }
            ]
          }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    // 两行都在:决策那一跳自己一行,执行那一跳自己一行
    expect(html).toContain('决策 · MiniMax-M3.1-Flash');
    expect(html).toContain('$0.000004');
    expect(html).toContain('$0.000005');
  });
});

describe('决策元数据的解析', () => {
  it('解析不了就当没有,不补零值冒充结论', () => {
    expect(parseDecision('')).toBeNull();
    expect(parseDecision('not json')).toBeNull();
    // 缺 difficulty 的不算决策记录
    expect(parseDecision('{"source":"ai"}')).toBeNull();
  });

  it('字段按账本里存的那份 camelCase 取', () => {
    const view = parseDecision(JSON.stringify({
      difficulty: 'easy',
      source: 'ai',
      preferredModel: 'minimax-m31-flash',
      reason: '任务简单',
      confidence: 0.9,
      promptVersion: 'v1',
      fallbackReason: '',
      latencyMs: 120
    }));
    expect(view?.difficulty).toBe('easy');
    expect(view?.decisionSource).toBe('ai');
    expect(view?.decisionPreferred).toBe('minimax-m31-flash');
    expect(view?.decisionReason).toBe('任务简单');
    expect(view?.decisionConfidence).toBe(0.9);
    expect(view?.decisionLatencyMs).toBe(120);
    expect(view?.fallbackReason).toBe('');
  });

  it('缺把握与耗时:记成「读不到」,不补零值', () => {
    const view = parseDecision(JSON.stringify({
      difficulty: 'easy',
      source: 'ai',
      preferredModel: 'minimax-m31-flash',
      reason: '任务简单'
      // 故意不给 confidence 与 latencyMs
    }));
    // 缺一个字段不该把整条记录丢掉 —— 难度、来源、理由还在
    expect(view).not.toBeNull();
    expect(view?.difficulty).toBe('easy');
    expect(view?.decisionReason).toBe('任务简单');
    // 但补零值会把「读不到」伪装成「真的是 0」—— 必须是 null
    expect(view?.decisionConfidence).toBeNull();
    expect(view?.decisionLatencyMs).toBeNull();
  });
});

describe('决策详情里读不到与不合法的字段', () => {
  it('缺把握与耗时:那两项整项不出现,理由照旧显示', () => {
    const view = parseDecision(JSON.stringify({
      difficulty: 'easy',
      source: 'ai',
      preferredModel: 'minimax-m31-flash',
      reason: '任务简单'
    }));
    const texts = routerDecisionDetailItems({
      view: view!,
      usedModelId: 'minimax-m31-flash',
      kind: 'usage'
    }).map((i: { text: string }) => i.text);
    // 理由还在
    expect(texts).toContain('理由:任务简单');
    // 读不到的那两项不出现 —— 更不能拿 0 冒充
    expect(texts.some((t: string) => t.includes('把握'))).toBe(false);
    expect(texts.some((t: string) => t.includes('决策耗时'))).toBe(false);
    expect(texts.some((t: string) => t.includes('0%'))).toBe(false);
    expect(texts.some((t: string) => t.includes('0ms'))).toBe(false);
  });

  it('耗时真的是 0 时照旧显示 0ms —— 那是真值,不是补的', () => {
    const view = parseDecision(JSON.stringify({
      difficulty: 'easy',
      source: 'ai',
      confidence: 0.8,
      latencyMs: 0
    }));
    const texts = routerDecisionDetailItems({
      view: view!,
      usedModelId: '',
      kind: 'usage'
    }).map((i: { text: string }) => i.text);
    expect(texts).toContain('决策耗时:0ms');
  });

  it('把握值非法:写「非法」,不写 100%', () => {
    // AI 点了候选池外的模型(5) + 给了非法把握值(5):
    // 服务端先看池子、后看把握,把握值压根没被查过,原样记进了账本。
    const view = parseDecision(JSON.stringify({
      difficulty: 'normal',
      source: 'rule_fallback',
      preferredModel: 'not-in-pool',
      reason: '要点名池子外的模型',
      confidence: 5,
      fallbackReason: 'ai_violated_pool',
      latencyMs: 120
    }));
    const texts = routerDecisionDetailItems({
      view: view!,
      usedModelId: 'minimax-m3',
      kind: 'usage'
    }).map((i: { text: string }) => i.text);
    const all = texts.join(' | ');
    expect(all).toContain('非法');
    // 绝不能显示成「AI 有 100% 把握」
    expect(all).not.toContain('100%');
    expect(all).not.toContain('500%');
  });

  it('记录里的难度不合法时显示「未识别」,不猜成「中等」', () => {
    const html = renderToStaticMarkup(
      <RouterPanel
        initial={{
          configured: true,
          baseUrl: 'http://127.0.0.1:8787',
          reachable: true,
          usage: {
            requests: [{
              id: 'r-1',
              role: 'commander',
              provider: 'minimax',
              model: 'MiniMax-M3',
              inputTokens: 12,
              outputTokens: 6,
              costUsd: 0.000005,
              priced: true,
              usageEstimated: false,
              status: 'ok',
              error: '',
              kind: 'usage',
              parentRequestId: 'r-0',
              decision: JSON.stringify({
                difficulty: 'weird',
                source: 'ai',
                preferredModel: 'minimax-m3',
                reason: '要改一整套协议',
                confidence: 0.8,
                fallbackReason: '',
                latencyMs: 1200
              }),
              modelId: 'minimax-m3'
            }]
          }
        }}
        onStatus={async () => null}
        onOpenWizard={() => {}}
      />
    );
    expect(html).toContain('AI 判 未识别');
    expect(html).not.toContain('中等');
  });
});

/**
 * 失败的那一跳不能被渲染成一次「免费的调用」。
 *
 * 上游中途断流、上游非 2xx、决策那一跳超时但已发出 —— 这些都会在账本里
 * 留下一行 status=error。界面只显示 kind/tokens/cost/决策标签时,
 * 用户看到的是一行「0 tokens / $0.0000 / 已定价 / AI 判 简单」——
 * 读起来像一次成功的免费调用。这就是「不静默吞错」那条底线的缺口。
 */
describe('流水行的状态与失败原因', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 'r-1',
    role: 'commander',
    provider: 'minimax',
    model: 'MiniMax-M3',
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    priced: true,
    usageEstimated: false,
    status: 'ok',
    error: '',
    kind: 'usage',
    parentRequestId: 'r-0',
    decision: '',
    modelId: 'minimax-m3',
    ...over
  });

  const render = (requests: unknown[]) => renderToStaticMarkup(
    <RouterPanel
      initial={{
        configured: true,
        baseUrl: 'http://127.0.0.1:8787',
        reachable: true,
        usage: { requests: requests as never }
      }}
      onStatus={async () => null}
      onOpenWizard={() => {}}
    />
  );

  it('失败行要显眼:写「失败」和原因', () => {
    const html = render([row({
      status: 'error',
      error: '上游中途断流: fetch failed'
    })]);
    expect(html).toContain('失败');
    // 原因要看得见,不能只写一个「失败」
    expect(html).toContain('上游中途断流');
  });

  it('失败行的金额不显示成 $0.0000(那读着像免费)', () => {
    const html = render([row({
      status: 'error',
      error: '上游中途断流: fetch failed'
    })]);
    expect(html).not.toContain('$0.0000');
    // 改成能表达「这次没成功、没计费」的说法
    expect(html).toContain('未计费');
  });

  it('失败但账本里记到了钱:照实写金额,不说「未计费」', () => {
    const html = render([row({
      status: 'error',
      error: '决策输出无法解析',
      inputTokens: 8,
      outputTokens: 4,
      costUsd: 0.000004
    })]);
    expect(html).not.toContain('未计费');
    expect(html).toContain('已计费');
    expect(html).toContain('$0.000004');
  });

  it('成功行照旧:金额正常,并写明「正常」', () => {
    const html = render([row({
      inputTokens: 12,
      outputTokens: 6,
      costUsd: 0.000011
    })]);
    expect(html).toContain('$0.000011');
    expect(html).toContain('正常');
    expect(html).not.toContain('失败');
  });

  it('不认识的 status 写「状态未知」,不猜成「正常」', () => {
    const html = render([row({ status: 'weird' })]);
    expect(html).toContain('状态未知');
    expect(html).not.toContain('正常');
  });
});

/**
 * 那一跳压根没发出去时,账本里那个耗时是算规则兜底花的。
 * 显示成「决策 0.0s」读着像「判了一次、用了 0 秒」。
 */
describe('状态栏里那一跳没发过时的耗时', () => {
  it('没发过就写「未发起决策」,不写「决策 0.0s」', () => {
    const html = renderToStaticMarkup(
      <StatusBar
        connected={true}
        routerUsage={{
          provider: 'yueya',
          model: 'MiniMax-M3.1-Flash',
          costUsd: 0.000005,
          priced: true,
          difficulty: 'normal',
          decisionSource: 'rule_fallback',
          decisionLatencyMs: 0,
          // 那一跳压根没发出去 → 决策模型是空串
          decisionModel: ''
        }}
      />
    );
    expect(html).toContain('未发起决策');
    expect(html).not.toContain('决策 0.0s');
  });

  it('发过了就照旧显示耗时', () => {
    const html = renderToStaticMarkup(
      <StatusBar
        connected={true}
        routerUsage={{
          provider: 'yueya',
          model: 'MiniMax-M3',
          costUsd: 0.000011,
          priced: true,
          difficulty: 'normal',
          decisionSource: 'ai',
          decisionLatencyMs: 1200,
          decisionModel: 'minimax-m31-flash'
        }}
      />
    );
    expect(html).toContain('决策 1.2s');
    expect(html).not.toContain('未发起决策');
  });
});

/**
 * 钉住那一跳的难度。
 *
 * 钉住形式那一跳**自己没判过难度**(元数据行里是空串)——
 * 但这一轮的难度调度服务**判过**(在编排响应里)。
 * 界面上不许让「未识别」挂在明明判过难度的界面上。
 */
describe('钉住那一跳的难度显示', () => {
  const pinnedUsage = {
    provider: 'yueya',
    model: 'glm-5.3-flash',
    costUsd: 0.0004,
    priced: true,
    // 钉住那一跳压根没判过难度 → 它自己的难度是空串
    difficulty: '',
    decisionSource: 'pinned',
    decisionLatencyMs: 0,
    decisionModel: ''
  };

  it('这一轮有编排难度 → 写「指定模型(偏难)」,不写「未识别」', () => {
    const html = renderToStaticMarkup(
      <StatusBar
        connected={true}
        routerUsage={pinnedUsage}
        orchestration={{
          sessionId: 's-1',
          known: true,
          needed: true,
          difficulty: 'hard',
          commander: 'glm-5.3-flash',
          workers: [],
          reason: '任务可以拆开做',
          source: 'ai',
          workersReason: '',
          fallbackReason: '',
          paramsReason: '',
          decisionCostUsd: 0,
          decisionPriced: false,
          decisionCostUnknown: false,
          decisionUsageEstimated: false
        }}
      />
    );
    expect(html).toContain('指定模型(偏难)');
    expect(html).not.toContain('未识别');
  });

  it('没有编排(这一轮压根没人判过难度)→ 如实写「未识别」', () => {
    const html = renderToStaticMarkup(
      <StatusBar connected={true} routerUsage={pinnedUsage} />
    );
    expect(html).toContain('未识别');
  });
});
