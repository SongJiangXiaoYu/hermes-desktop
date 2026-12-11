import { useEffect, useRef, useState } from 'react';
import { api, type MetricsPayload } from '../api.js';
import { count, ms, pct, usd } from '../format.js';
import { useAsync } from './useAsync.js';
import { Picker } from './Picker.js';
import { BarChart, GroupedBars, LineChart } from './charts.js';
import { makeNotice, type Notice } from './Notice.js';

/**
 * 监控看板。
 *
 * 「开始监控 / 结束监控」成对出现 —— 有开始就有结束。
 * 结束后**实时面板清空**(不留着上一轮的旧画面让人以为还在跑)。
 */

const WINDOWS = [
  { value: '24', label: '最近 24 小时' },
  { value: '168', label: '最近 7 天' },
  { value: '336', label: '最近 14 天' },
  { value: '0', label: '全部' }
];

export function MonitorView(props: { onNotice: (n: Notice) => void }) {
  const [windowHours, setWindowHours] = useState('168');
  const [monitoring, setMonitoring] = useState(false);
  const [live, setLive] = useState<MetricsPayload | null>(null);
  const [lastTick, setLastTick] = useState<number>(0);
  const timer = useRef<number | null>(null);

  const load = () => api.metrics(Number(windowHours) || 0);
  const { data, error, loading, reload } = useAsync<MetricsPayload>(load, [windowHours]);

  // 监控开:每 10 秒刷新一次实时面板。
  useEffect(() => {
    if (!monitoring) return;
    const tick = async (): Promise<void> => {
      try {
        const m = await api.metrics(Number(windowHours) || 0);
        setLive(m);
        setLastTick(Date.now());
      } catch {
        setLive(null);
      }
    };
    void tick();
    timer.current = window.setInterval(() => void tick(), 10_000);
    return () => {
      if (timer.current !== null) window.clearInterval(timer.current);
      timer.current = null;
    };
  }, [monitoring, windowHours]);

  const stop = (): void => {
    setMonitoring(false);
    // 结束监控 → 实时面板清空(不留旧画面)。
    setLive(null);
    setLastTick(0);
    props.onNotice(makeNotice('监控已结束,实时面板已清空', 'ok', { label: '重新开始', onClick: () => setMonitoring(true) }));
  };

  const series = data?.series ?? [];
  const labels = series.map((p) => p.day.slice(5));
  // 没核对过官网单价的流量:它们的成本是 0 —— 那 0 的意思是「不按价算」,
  // 不是「免费」。不标出来,看板上的「成本 $0.00」会被读成白嫖。
  const unpriced = data?.totals.unpricedRequests ?? 0;

  if (loading && !data) return <div className="state-note">正在读取监控数据…</div>;
  if (error && !data) {
    return (
      <div className="state-note error">
        <p>读不到监控数据:{error}</p>
        <button type="button" className="btn ghost" onClick={() => void reload()}>
          重试
        </button>
      </div>
    );
  }

  return (
    <div className="view">
      <section className="panel">
        <header className="panel-head">
          <h2>监控看板</h2>
          <div className="filters">
            <Picker
              options={WINDOWS}
              value={windowHours}
              onChange={(v) => {
                setWindowHours(v);
                setLive(null);
              }}
              compact
            />
            {monitoring ? (
              <button type="button" className="btn danger" onClick={stop}>
                结束监控
              </button>
            ) : (
              <button type="button" className="btn primary" onClick={() => setMonitoring(true)}>
                开始监控
              </button>
            )}
            <button type="button" className="btn ghost" onClick={() => void reload()}>
              刷新
            </button>
          </div>
        </header>

        {monitoring ? (
          <div className="live-strip">
            <span className="live-dot" />
            <span>实时监控中 · 每 10 秒刷新一次</span>
            <span className="mono">{lastTick ? new Date(lastTick).toLocaleTimeString() : '—'}</span>
          </div>
        ) : (
          <div className="live-strip idle">
            <span>监控未开始 —— 当前显示的是最近一次读取的结果。</span>
          </div>
        )}

        <div className="stat-row">
          <div className="stat">
            <span className="stat-label">请求</span>
            <span className="stat-value mono">{count(data?.totals.requests)}</span>
          </div>
          <div className="stat">
            <span className="stat-label">错误率</span>
            <span className={'stat-value mono ' + ((data?.totals.errorRate ?? 0) > 0.05 ? 'neg' : '')}>
              {pct(data?.totals.errorRate)}
            </span>
          </div>
          <div className="stat">
            <span className="stat-label">降级率</span>
            <span className="stat-value mono">{pct(data?.decision.degradeRate)}</span>
          </div>
          <div className="stat">
            <span className="stat-label">延迟 p50</span>
            <span className="stat-value mono">{ms(data?.execution.latencyMs.p50)}</span>
          </div>
          <div className="stat">
            <span className="stat-label">延迟 p95</span>
            <span className="stat-value mono">{ms(data?.execution.latencyMs.p95)}</span>
          </div>
          <div className="stat">
            <span className="stat-label">未定价流量</span>
            <span className={'stat-value mono ' + (unpriced > 0 ? 'warn' : '')}>
              {count(unpriced)}
            </span>
          </div>
        </div>
        {unpriced > 0 ? (
          <p className="plain-line">
            其中 {count(unpriced)} 次流量没核对过官网单价,未计入成本、应收与毛利 ——
            那部分不是「免费」,是「没按价算」。
          </p>
        ) : null}
      </section>

      <div className="grid-2">
        <section className="panel">
          <header className="panel-head">
            <h2>用量趋势</h2>
            <span className="panel-note">每天的请求数</span>
          </header>
          <BarChart
            points={series.map((p) => ({ label: p.day.slice(5), value: p.requests }))}
            emptyText="这个窗口里还没有请求"
          />
        </section>

        <section className="panel">
          <header className="panel-head">
            <h2>错误率与降级率</h2>
            <span className="panel-note">按天</span>
          </header>
          <LineChart
            labels={labels}
            series={[
              { label: '错误率', color: 'var(--danger)', points: series.map((p) => p.errorRate) },
              { label: '降级率', color: 'var(--warn, #E0A83B)', points: series.map((p) => p.degradeRate) }
            ]}
            format={(v) => pct(v)}
            emptyText="这个窗口里没有数据"
          />
        </section>

        <section className="panel">
          <header className="panel-head">
            <h2>延迟分位</h2>
            <span className="panel-note">p50 / p95</span>
          </header>
          <LineChart
            labels={labels}
            series={[
              { label: 'p50', color: 'var(--accent)', points: series.map((p) => p.p50) },
              { label: 'p95', color: 'var(--text-2)', points: series.map((p) => p.p95) }
            ]}
            format={(v) => ms(v)}
            emptyText="这个窗口里没有数据"
          />
        </section>

        <section className="panel">
          <header className="panel-head">
            <h2>应收 vs 成本 vs 毛利</h2>
            <span className="panel-note">
              按天
              {unpriced > 0 ? ' · ' + count(unpriced) + ' 次未定价流量未计金额' : ''}
            </span>
          </header>
          <GroupedBars
            labels={labels}
            series={[
              { label: '应收', color: 'var(--accent)', points: series.map((p) => p.billedUsd) },
              { label: '成本', color: 'var(--text-3)', points: series.map((p) => p.costUsd) },
              { label: '毛利', color: 'var(--ok)', points: series.map((p) => p.marginUsd) }
            ]}
            format={(v) => usd(v)}
            emptyText="这个窗口里没有流水"
          />
        </section>
      </div>

      {monitoring && live ? (
        <section className="panel">
          <header className="panel-head">
            <h2>实时</h2>
            <span className="panel-note">每 10 秒刷新</span>
          </header>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-label">请求</span>
              <span className="stat-value mono">{count(live.totals.requests)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">错误</span>
              <span className="stat-value mono">{count(live.totals.errors)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">应收</span>
              <span className="stat-value mono">{usd(live.totals.billedUsd)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">成本</span>
              <span className="stat-value mono">{usd(live.totals.costUsd)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">毛利</span>
              <span className="stat-value mono">{usd(live.totals.marginUsd)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">未定价流量</span>
              <span className={'stat-value mono ' + (live.totals.unpricedRequests > 0 ? 'warn' : '')}>
                {count(live.totals.unpricedRequests)}
              </span>
            </div>
          </div>
          {live.totals.unpricedRequests > 0 ? (
            <p className="plain-line">
              其中 {count(live.totals.unpricedRequests)} 次流量没核对过官网单价,未计入成本、应收与毛利。
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
