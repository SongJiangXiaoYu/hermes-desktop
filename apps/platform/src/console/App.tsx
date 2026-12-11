import { useCallback, useEffect, useState } from 'react';
import { api, currentToken, saveToken, type HealthPayload } from './api.js';
import { Gate } from './components/Gate.js';
import { NoticeBar, makeNotice, type Notice } from './components/Notice.js';
import { OverviewView } from './components/OverviewView.js';
import { ModelsView } from './components/ModelsView.js';
import { ProvidersView } from './components/ProvidersView.js';
import { AccountsView } from './components/AccountsView.js';
import { MonitorView } from './components/MonitorView.js';
import { storedTheme, themeLabel, toggleTheme } from './theme.js';

/**
 * 平台控制台。
 *
 * 版式不走「侧栏 + 表格 + 卡片」那套通用 SaaS 骨架:
 * 这个平台的主轴是**调度链路**(上游厂商 → 模型 → 账户 → 金额),
 * 所以导航是一条横向链路带,总览用链路条开场,每个视图围绕同一条轴组织。
 */

type ViewKey = 'overview' | 'models' | 'providers' | 'accounts' | 'monitor';

const VIEWS: Array<{ key: ViewKey; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'models', label: '模型池' },
  { key: 'providers', label: 'Key 托管与熔断' },
  { key: 'accounts', label: '账户与计费' },
  { key: 'monitor', label: '监控看板' }
];

export function App() {
  const [token, setToken] = useState(currentToken());
  const [view, setView] = useState<ViewKey>('overview');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [theme, setTheme] = useState(storedTheme());

  const pollHealth = useCallback(async () => {
    try {
      setHealth(await api.health());
    } catch {
      setHealth(null);
    }
  }, []);

  useEffect(() => {
    void pollHealth();
    const timer = window.setInterval(() => void pollHealth(), 30_000);
    return () => window.clearInterval(timer);
  }, [pollHealth]);

  if (token === '') {
    return (
      <div className="app">
        <Gate
          onConnected={() => {
            setToken(currentToken());
            void pollHealth();
          }}
        />
      </div>
    );
  }

  const logout = (): void => {
    saveToken('');
    setToken('');
    setHealth(null);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">月牙桥边 · 模型集成平台</span>
        </div>
        <nav className="tabs" role="tablist">
          {VIEWS.map((v) => (
            <button
              key={v.key}
              type="button"
              role="tab"
              aria-selected={view === v.key}
              className={'tab' + (view === v.key ? ' on' : '')}
              onClick={() => setView(v.key)}
            >
              {v.label}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          <span
            className={'status-chip ' + (health?.router.connected ? 'ok' : 'warn')}
            title={health?.router.note ?? '正在探测调度服务'}
          >
            调度服务 {health ? (health.router.connected ? '连得上' : '连不上') : '探测中'}
          </span>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => setTheme(toggleTheme())}
            aria-label={'切换主题,当前' + themeLabel(theme)}
          >
            {themeLabel(theme)}
          </button>
          <button type="button" className="btn ghost sm" onClick={logout}>
            断开
          </button>
        </div>
      </header>

      <NoticeBar notice={notice} onDismiss={() => setNotice(null)} />

      <main className="content">
        {view === 'overview' ? (
          <OverviewView onNotice={setNotice} onNavigate={(v) => setView(v)} />
        ) : null}
        {view === 'models' ? <ModelsView onNotice={setNotice} /> : null}
        {view === 'providers' ? <ProvidersView onNotice={setNotice} /> : null}
        {view === 'accounts' ? <AccountsView onNotice={setNotice} /> : null}
        {view === 'monitor' ? <MonitorView onNotice={setNotice} /> : null}
      </main>

      <footer className="foot">
        <span>月牙桥边 · 模型集成平台</span>
        <span className="dot">·</span>
        <span className="mono">账本 {health?.db ?? '读取中'}</span>
        <span className="dot">·</span>
        <span className="mono">
          账户 {health?.ledger.accounts ?? '—'} · 明细 {health?.ledger.requests ?? '—'} · 流水{' '}
          {health?.ledger.ledgerRows ?? '—'}
        </span>
        <span className="dot">·</span>
        <span className="mono">版本 {health?.version ?? '—'}</span>
      </footer>
    </div>
  );
}
