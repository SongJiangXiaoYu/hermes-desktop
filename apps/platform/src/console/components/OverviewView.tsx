import { useCallback, useState } from 'react';
import type { PlatformOverview } from '@hermes/platform-core';
import { api, type MetricsPayload } from '../api.js';
import { count, pct, usd } from '../format.js';
import { useAsync } from './useAsync.js';
import { ChainRibbon } from './ChainRibbon.js';
import { GroupedBars } from './charts.js';
import { makeNotice, type Notice } from './Notice.js';

export function OverviewView(props: { onNotice: (n: Notice) => void; onNavigate: (view: 'monitor') => void }) {
  const [metrics, setMetrics] = useState<MetricsPayload | null>(null);
  const load = useCallback(async () => {
    const [ov, mt] = await Promise.all([api.overview(), api.metrics(0)]);
    setMetrics(mt);
    return ov;
  }, []);
  const { data, error, loading, reload } = useAsync<PlatformOverview>(load, []);

  if (loading && !data) return <div className="state-note">正在读取平台数据…</div>;
  if (error && !data) {
    return (
      <div className="state-note error">
        <p>读不到平台数据:{error}</p>
        <button type="button" className="btn ghost" onClick={() => void reload()}>
          重试
        </button>
      </div>
    );
  }
  if (!data) return null;

  const series = metrics?.series ?? [];
  const labels = series.map((p) => p.day.slice(5));

  return (
    <div className="view">
      <ChainRibbon
        nodes={[
          {
            label: '上游厂商',
            value: count(data.providers.total),
            sub: '有密钥 ' + count(data.providers.keyed) + ' · 冷却 ' + count(data.providers.cooling)
          },
          {
            label: '模型池',
            value: count(data.models.total),
            sub: '上架 ' + count(data.models.listed) + ' · 下架 ' + count(data.models.hidden)
          },
          {
            label: '账户',
            value: count(data.accounts.total),
            sub: '活跃 ' + count(data.accounts.active) + ' · 停用 ' + count(data.accounts.suspended)
          },
          {
            label: '金额(应收)',
            value: usd(data.money.billedUsd),
            sub: '成本 ' + usd(data.money.costUsd) + ' · 毛利 ' + usd(data.money.marginUsd),
            accent: true
          }
        ]}
      />

      <div className="grid-2">
        <section className="panel">
          <header className="panel-head">
            <h2>钱的两套口径</h2>
            <span className="panel-note">应收 = 计给用户 · 成本 = 上游实收</span>
          </header>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-label">应收</span>
              <span className="stat-value mono">{usd(data.money.billedUsd)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">成本</span>
              <span className="stat-value mono">{usd(data.money.costUsd)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">毛利</span>
              <span className={'stat-value mono ' + (data.money.marginUsd < 0 ? 'neg' : 'pos')}>
                {usd(data.money.marginUsd)}
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">毛利率</span>
              <span className="stat-value mono">{pct(data.money.marginRate)}</span>
            </div>
          </div>
          <GroupedBars
            labels={labels}
            series={[
              { label: '应收', color: 'var(--accent)', points: series.map((p) => p.billedUsd) },
              { label: '成本', color: 'var(--text-3)', points: series.map((p) => p.costUsd) },
              { label: '毛利', color: 'var(--ok)', points: series.map((p) => p.marginUsd) }
            ]}
            format={(v) => usd(v)}
            emptyText="这段时间还没有流水"
          />
          {(metrics?.totals.unpricedRequests ?? 0) > 0 ? (
            <p className="plain-line">
              其中 {count(metrics?.totals.unpricedRequests)} 次流量没核对过官网单价,未计入成本、应收与毛利 ——
              那部分不是「免费」,是「没按价算」。
            </p>
          ) : null}
          <button
            type="button"
            className="btn ghost"
            onClick={() => props.onNavigate('monitor')}
          >
            打开监控看板
          </button>
        </section>

        <section className="panel">
          <header className="panel-head">
            <h2>流量与额度</h2>
            <span className="panel-note">口径与调度服务一致</span>
          </header>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-label">请求</span>
              <span className="stat-value mono">{count(data.traffic.requests)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">决策</span>
              <span className="stat-value mono">{count(data.traffic.decisions)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">执行</span>
              <span className="stat-value mono">{count(data.traffic.executions)}</span>
            </div>
            <div className="stat">
              <span className="stat-label">错误率</span>
              <span className={'stat-value mono ' + (data.traffic.errorRate > 0.05 ? 'neg' : '')}>
                {pct(data.traffic.errorRate)}
              </span>
            </div>
            <div className="stat">
              <span className="stat-label">降级率</span>
              <span className="stat-value mono">{pct(data.traffic.degradeRate)}</span>
            </div>
          </div>
          <div className="quota">
            <div className="quota-head">
              <span>账户额度</span>
              <span className="mono">
                {usd(data.accounts.usedUsd)} / {usd(data.accounts.quotaUsd)}
              </span>
            </div>
            <div className="quota-bar">
              <div
                className="quota-fill"
                style={{
                  width:
                    data.accounts.quotaUsd > 0
                      ? Math.min(100, (data.accounts.usedUsd / data.accounts.quotaUsd) * 100).toFixed(2) + '%'
                      : '0%'
                }}
              />
            </div>
            <div className="quota-foot">
              <span>剩余 {usd(data.accounts.remainingUsd)}</span>
              <span>
                账户 {count(data.accounts.total)} 个(活跃 {count(data.accounts.active)})
              </span>
            </div>
          </div>
        </section>
      </div>

      <section className="panel">
        <header className="panel-head">
          <h2>今天这一屏</h2>
          <span className="panel-note">数据来自同一份账本</span>
        </header>
        <div className="plain-grid">
          <div>
            <span className="stat-label">模型</span>
            <p className="plain-line">
              共 {count(data.models.total)} 个,{count(data.models.listed)} 个上架,{count(data.models.hidden)} 个下架。
            </p>
          </div>
          <div>
            <span className="stat-label">供应商</span>
            <p className="plain-line">
              共 {count(data.providers.total)} 家,{count(data.providers.keyed)} 家配了密钥
              {data.providers.cooling > 0 ? ',' + count(data.providers.cooling) + ' 家正在冷却' : ''}。
            </p>
          </div>
          <div>
            <span className="stat-label">口径</span>
            <p className="plain-line">
              成本取 requests.cost_usd,应收取 ledger.amount_usd,毛利 = 应收 − 成本。
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn ghost"
          onClick={() =>
            props.onNotice(
              makeNotice('已刷新总览', 'ok', { label: '打开模型池', onClick: () => props.onNavigate('monitor') })
            )
          }
        >
          刷新
        </button>
      </section>
    </div>
  );
}
