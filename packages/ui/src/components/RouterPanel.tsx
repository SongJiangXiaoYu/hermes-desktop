import { useCallback, useEffect, useState } from 'react';
import {
  routerBalanceLabel,
  routerDecisionConfidenceLabel,
  routerDecisionFallbackCostHint,
  routerDecisionFallbackLabel,
  routerDecisionLabel,
  routerDecisionPreferredLabel,
  routerRoleLabel,
  routerUsageCostLabel,
  routerUsageStatusLabel
} from './settingsModel.js';

export interface RouterUsageRow {
  id: string;
  role: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** 单价没核对过时是 false —— 界面要显示「未定价」,不能显示 $0.00 */
  priced: boolean;
  /**
   * 单价的口径说明(可选)。
   *
   * 有些厂商的价不是一个数(比如按空闲/高峰时段分档),表里只能记一档。
   * 金额是按那一档算的 —— 不写出来,读的人会以为那就是厂商的实收。
   */
  priceNote?: string;
  usageEstimated: boolean;
  /**
   * 这一行的状态:'ok' / 'error'。
   *
   * 失败不是「0 元」—— 每一行都要把它渲染出来,否则一次失败的调用
   * 会被读成一次成功的免费调用。
   */
  status: string;
  /**
   * 失败原因(摘要);空串 = 这一行没有失败原因。
   *
   * 服务端已经在 /v1/usage 里带出来了 —— 界面这一侧没有第二份口径。
   */
  error: string;
  /** 'decision' = 决策那一跳; 'usage' = 执行那一跳 */
  kind: string;
  /** 执行行指向它依据的那次决策行;决策行是空串 */
  parentRequestId: string;
  /** 决策元数据 JSON 字符串(账本里存的那份,原样带出来) */
  decision: string;
  /** 这一行实际用的模型的 id;模型表里查不到就是空串 */
  modelId: string;
  /**
   * 命中缓存的输入 token 数;没这个字段 = 老账本或上游没报。
   *
   * 界面上要显示它:命中缓存的输入按缓存价算(不是标准输入价),
   * 用户看得到「这 8000 个 token 是命中缓存的」才知道钱为什么少。
   */
  cacheReadTokens?: number;
  /**
   * 这次用的服务档:'priority' = 优先服务(按标准价的 1.5 倍计费)。
   *
   * 空串或 'standard' = 标准服务。
   */
  priorityTier?: string;
}

/** 一条决策记录在界面上的解读结果。 */
export interface DecisionView {
  difficulty: string;
  decisionSource: string;
  /** AI 点名的首选模型(id) */
  decisionPreferred: string;
  decisionReason: string;
  /**
   * AI 给的把握**原值**;null = 记录里没有这个字段(读不到)。
   *
   * 保留原值 —— 可能是非法的(比如 5),合法性由展示层判断。
   * 不在解析层夹逼:夹逼会把「非法」伪装成「100%」。
   */
  decisionConfidence: number | null;
  /**
   * 这次没有再调模型 —— 结论是复用缓存里的上一次判断。
   *
   * 有它才说得清「为什么这一行没有决策模型、没有 token、却有一条结论」。
   */
  decisionCached: boolean;
  /**
   * 决策那一跳的耗时;null = 记录里没有这个字段(读不到)。
   *
   * 缺就是缺,不补 0 —— 补零值会把「读不到」伪装成「真的是 0ms」。
   */
  decisionLatencyMs: number | null;
  fallbackReason: string;
}

/**
 * 解析决策元数据;解析不了就当没有 —— 不拿猜的数据冒充结论。
 *
 * 只做解析,不做判断:「这是不是 AI 判的」「把握怎么显示」都在 settingsModel.ts 里。
 */
export function parseDecision(raw: string): DecisionView | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (typeof o['difficulty'] !== 'string') return null;
    return {
      difficulty: o['difficulty'],
      decisionSource: typeof o['source'] === 'string' ? o['source'] : '',
      decisionPreferred: typeof o['preferredModel'] === 'string' ? o['preferredModel'] : '',
      decisionReason: typeof o['reason'] === 'string' ? o['reason'] : '',
      // 缺哪个字段就是 null(读不到),不补 0:补零值会把「读不到」伪装成「真的是 0」。
      decisionConfidence: typeof o['confidence'] === 'number' ? o['confidence'] : null,
      // 缺这个字段 = 老账本里没有这一条,当 false(不是「未知的 true」)。
      decisionCached: o['cached'] === true,
      decisionLatencyMs: typeof o['latencyMs'] === 'number' ? o['latencyMs'] : null,
      fallbackReason: typeof o['fallbackReason'] === 'string' ? o['fallbackReason'] : ''
    };
  } catch {
    return null;
  }
}

/** 详情里的一项:文字 + 是不是用醒目的警告样式。 */
export interface DecisionDetailItem {
  text: string;
  /** true = 降级原因那种要醒目的样式 */
  warn?: boolean;
}

/**
 * 决策详情(展开态)要显示的那几项。
 *
 * 读不到的字段**整项不出现**:
 *   - 缺把握 → 不写「把握」—— 不拿 0 冒充「AI 没把握」
 *   - 缺耗时 → 不写「决策耗时」—— 不拿 0ms 冒充
 * 难度、来源、理由还在,照旧显示:缺一个字段不该把整条记录丢掉。
 *
 * 「哪一项要不要显示」的判断只在这里一处 —— 组件照着这份清单渲染,
 * 免得两处各判一次、判出不一样的结果。
 */
export function routerDecisionDetailItems(args: {
  /** 解析出来的那份决策记录 */
  view: DecisionView;
  /** 这一行实际用的模型 id(空串 = 不知道) */
  usedModelId: string;
  /** 这一行是决策行还是执行行 */
  kind: string;
}): DecisionDetailItem[] {
  const view = args.view;
  const items: DecisionDetailItem[] = [];
  // 复用来的结论要写出来:用户看到「AI 判 X」时要知道这一跳有没有真的调模型。
  if (view.decisionCached) {
    items.push({ text: '复用上一次的判断(这一跳没有再调模型)' });
  }
  items.push({ text: '理由:' + (view.decisionReason || '(未给出理由)') });
  const conf = routerDecisionConfidenceLabel(
    view.decisionSource,
    view.fallbackReason,
    view.decisionConfidence
  );
  if (conf) items.push({ text: conf });
  if (view.decisionLatencyMs !== null) {
    items.push({ text: '决策耗时:' + view.decisionLatencyMs + 'ms' });
  }
  if (view.decisionSource === 'rule_fallback' && view.fallbackReason) {
    const hint = routerDecisionFallbackCostHint(view.fallbackReason);
    items.push({
      text: '降级原因:' + routerDecisionFallbackLabel(view.fallbackReason) + (hint ? '(' + hint + ')' : ''),
      warn: true
    });
  }
  const preferred = routerDecisionPreferredLabel({
    preferred: view.decisionPreferred,
    usedModelId: args.usedModelId,
    kind: args.kind,
    source: view.decisionSource
  });
  if (preferred) items.push({ text: preferred });
  return items;
}

export interface RouterStatus {
  configured: boolean;
  baseUrl: string;
  reachable?: boolean;
  error?: string;
  /** 余额区的 priced:账本里只要有没核对过单价的模型,三个数就都是「未定价」 */
  balance?: { quota_usd: number; used_usd: number; remaining_usd: number; priced?: boolean } | null;
  /**
   * 计费模式:'local'(用户自己的 key)/ 'hosted'(运营方出上游钱)。
   *
   * 托管模式下,「路由开销」那一行不计入用户的账 —— 界面上要写出来,
   * 不能让人以为那一行免费。
   */
  billingMode?: string;
  usage?: { requests: RouterUsageRow[] } | null;
}

export function RouterPanel(props: {
  onStatus: () => Promise<RouterStatus | null>;
  /** 打开首启向导(凭据入口在那里,设置页不罗列凭据) */
  onOpenWizard: () => void | Promise<void>;
  /** 已知的状态:先把它绘出去,再刷新 —— 免得每次打开都先闪一下「还没配置」 */
  initial?: RouterStatus | null;
}) {
  const [status, setStatus] = useState<RouterStatus | null>(props.initial ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** 「还没加载」和「加载失败」是两回事 —— 没有这个标志,失败时会一直显示「正在读取…」 */
  const [loaded, setLoaded] = useState(false);
  /** 打不开向导的原因(Core 挂了之类) */
  const [wizardError, setWizardError] = useState('');
  /** 展开了哪几行 —— 详情点开才看,列表本身保持一屏能看完 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggle = (id: string): void => {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // 依赖 onStatus 而不是 props:props 每次渲染都是新对象,
  // 拿它当依赖会让 reload 每次都变,effect 跟着一直重跑 —— 变成不停刷接口。
  const onStatus = props.onStatus;
  const reload = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      setStatus(await onStatus());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
      setBusy(false);
    }
  }, [onStatus]);

  useEffect(() => { void reload(); }, [reload]);

  const openWizard = async (): Promise<void> => {
    setWizardError('');
    try {
      await props.onOpenWizard();
    } catch (err) {
      // 按钮不能死在无声里:Core 真挂了就把原因写出来
      setWizardError(err instanceof Error ? err.message : String(err));
    }
  };

  // 加载失败要先说清楚 —— 别停在「正在读取…」上装成还在加载。
  if (error) {
    return (
      <section className='mcard'>
        <h4>月牙调度</h4>
        <p className='perr'>{error}</p>
        <div className='mfoot'>
          <div className='sp' />
          <button className='skbtn' disabled={busy} onClick={() => { void reload(); }}>
            {busy ? '刷新中…' : '重试'}
          </button>
        </div>
      </section>
    );
  }

  // 真的还没加载完(不是失败)才说「正在读取」。
  if (!loaded && !status) {
    return (
      <section className='mcard'>
        <h4>月牙调度</h4>
        <p className='phint'>正在读取调度状态…</p>
      </section>
    );
  }

  if (!status || !status.configured) {
    return (
      <section className='mcard'>
        <h4>月牙调度</h4>
        <p className='phint'>还没配置调度令牌。令牌要在首启向导的「模型授权」那一步填 —— 把「模型来源」切到「月牙调度」再粘贴。</p>
        {wizardError ? <p className='perr'>{wizardError}</p> : null}
        <div className='mfoot'>
          <div className='sp' />
          <button className='skbtn' onClick={() => { void openWizard(); }}>重新打开首启向导</button>
        </div>
      </section>
    );
  }

  const balance = status.balance;
  const rows = status.usage?.requests ?? [];

  return (
    <section className='mcard'>
      <h4><span className='router-head'>月牙调度
        {status.reachable === true
          ? <span className='router-status ok'>已连接</span>
          : status.reachable === false
            ? <span className='router-status bad'>连不上</span>
            : <span className='router-status'>状态未知</span>}
      </span></h4>
      <div className='kv'><span>调度地址</span><b className='mono-path'>{status.baseUrl}</b></div>
      {balance ? (
        <>
          <div className='kv'><span>额度</span><b>{routerBalanceLabel(balance.quota_usd, balance.priced)}</b></div>
          <div className='kv'><span>已用</span><b>{routerBalanceLabel(balance.used_usd, balance.priced)}</b></div>
          <div className='kv'><span>剩余</span><b>{routerBalanceLabel(balance.remaining_usd, balance.priced)}</b></div>
        </>
      ) : null}
      {error ? <p className='perr'>{error}</p> : null}
      {status.error ? <p className='perr'>{status.error}</p> : null}
      <h4 style={{ marginTop: 16 }}>最近调用</h4>
      {rows.length === 0 ? (
        <p className='phint'>还没有调用记录。</p>
      ) : (
        <div className='mlist'>
          {rows.slice(0, 10).map((r) => {
            const dec = parseDecision(r.decision);
            const open = expanded[r.id] === true;
            // 展开态显示哪几项由 routerDecisionDetailItems 一处说了算:
            // 读不到的字段整项不出现(不补零值),非法值写「非法」不夹逼。
            const detail = dec
              ? routerDecisionDetailItems({ view: dec, usedModelId: r.modelId, kind: r.kind })
              : [];
            return (
              <div className='mitem' key={r.id}>
                <div className='mbody' onClick={() => toggle(r.id)} style={{ cursor: 'pointer' }}>
                  <span className='mtag'>{open ? '▾' : '▸'}</span>
                  {r.kind === 'decision' ? '决策 · ' + r.model : r.model}
                </div>
                <div className='mmeta'>
                  <span className='mkind'>
                    {r.kind === 'decision'
                      ? '决策'
                      : r.kind === 'verification'
                        ? '验收'
                        : routerRoleLabel(r.role)}
                  </span>
                  <span className='mtag'>{r.inputTokens + r.outputTokens} tokens</span>
                  {/* 命中缓存的输入要看得见:它按缓存价算,不是标准输入价 */}
                  {r.cacheReadTokens ? (
                    <span className='mtag'>其中 {r.cacheReadTokens} 命中缓存</span>
                  ) : null}
                  {/* 优先服务按标准价的 1.5 倍计费 —— 这一行用的什么档要写出来 */}
                  {r.priorityTier === 'priority' ? <span className='mtag'>优先服务</span> : null}
                  {/* 失败的那一跳不能被渲染成一次「免费的调用」:金额说「未计费」,状态说「失败」 */}
                  <span className='mscore'>
                    {routerUsageCostLabel(r.status, r.costUsd, r.priced, {
                      // 托管模式下,路由开销由服务方承担 —— 不计入用户的账。
                      billed: !(r.kind === 'decision' && status.billingMode === 'hosted')
                    })}
                  </span>
                  {r.usageEstimated ? <span className='mtag'>用量为估算</span> : null}
                  {/* 单价不是唯一一档时(比如按空闲/高峰时段分档),要写出来 ——*/}
                  {/* 金额是按这个口径算的,不是厂商的实收。*/}
                  {r.priceNote ? <span className='mtag'>{r.priceNote}</span> : null}
                  {dec ? <span className='mtag'>{routerDecisionLabel(dec.decisionSource, dec.difficulty)}</span> : null}
                  {/* 每一行都要看得见状态与失败原因 —— 失败不能被咽下去 */}
                  <span className={r.status === 'error' ? 'mwarn-hint' : 'mtag'}>
                    {routerUsageStatusLabel(r.status, r.error)}
                  </span>
                </div>
                {open && dec ? (
                  <div className='mmeta'>
                    {detail.map((it) => (
                      it.warn
                        ? <span className='mwarn-hint' key={it.text}>{it.text}</span>
                        : <span className='mtag' key={it.text}>{it.text}</span>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <div className='mfoot'>
        <span className='mwarn-hint'>决策费与执行费都按官网价目计;只有还没核对过官网价的模型才显示「未定价」</span>
        <div className='sp' />
        <button className='skbtn' disabled={busy} onClick={() => { void reload(); }}>
          {busy ? '刷新中…' : '刷新'}
        </button>
      </div>
    </section>
  );
}
