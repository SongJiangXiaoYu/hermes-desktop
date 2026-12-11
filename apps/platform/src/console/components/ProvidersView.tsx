import { useState } from 'react';
import type { PlatformProviderView } from '@hermes/platform-core';
import { providerLabel } from '@hermes/platform-core';
import { api } from '../api.js';
import { useAsync } from './useAsync.js';
import { makeNotice, type Notice } from './Notice.js';

interface ProbeResult {
  status: 'unknown' | 'ok' | 'fail';
  checkedAt: number;
  latencyMs: number;
  message: string;
}

function ProviderCard(props: {
  provider: PlatformProviderView;
  onNotice: (n: Notice) => void;
  onChanged: () => void;
}) {
  const provider = props.provider;
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const submitKey = async (): Promise<void> => {
    const value = key.trim();
    if (value === '') {
      props.onNotice(makeNotice('先填入上游密钥再提交', 'warn'));
      return;
    }
    setBusy(true);
    try {
      const saved = await api.setKey(provider.provider, value);
      // 明文只在这一刻存在:提交完立刻清掉输入框,界面只留掩码。
      setKey('');
      props.onChanged();
      props.onNotice(
        makeNotice('已保存 ' + providerLabel(provider.provider) + ' 的托管密钥(' + saved.masked + ')', 'ok', {
          label: '立刻探一次健康',
          onClick: () => void runProbe()
        })
      );
    } catch (err) {
      props.onNotice(makeNotice('保存密钥失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const runProbe = async (): Promise<void> => {
    setBusy(true);
    try {
      const result = await api.probeHealth(provider.provider);
      setProbe(result);
      props.onNotice(
        makeNotice(
          providerLabel(provider.provider) +
            ' 探针' +
            (result.status === 'ok' ? '通过' : '失败') +
            '(' +
            result.latencyMs +
            'ms)',
          result.status === 'ok' ? 'ok' : 'error',
          { label: '再探一次', onClick: () => void runProbe() }
        )
      );
    } catch (err) {
      props.onNotice(makeNotice('探针失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const removeKey = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await api.deleteKey(provider.provider);
      setConfirmDelete(false);
      props.onChanged();
      props.onNotice(
        makeNotice(
          res.deleted
            ? '已删除 ' + providerLabel(provider.provider) + ' 的托管密钥'
            : providerLabel(provider.provider) + ' 本来就没有托管密钥',
          res.deleted ? 'ok' : 'warn',
          { label: '看看模型池', onClick: () => undefined }
        )
      );
    } catch (err) {
      props.onNotice(makeNotice('删除失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const keyBadge =
    provider.keyStatus === 'managed'
      ? { cls: 'ok', text: '平台托管' }
      : provider.keyStatus === 'env'
        ? { cls: 'info', text: '环境变量' }
        : { cls: 'muted', text: '没有密钥' };

  return (
    <article className="panel pcard">
      <header className="panel-head">
        <h2>{providerLabel(provider.provider)}</h2>
        <div className="badges">
          <span className={'badge ' + keyBadge.cls}>{keyBadge.text}</span>
          {provider.breakers.some((b) => b.state === 'open') ? (
            <span className="badge warn">熔断冷却中</span>
          ) : null}
        </div>
      </header>

      <dl className="kv">
        <div>
          <dt>密钥</dt>
          <dd className="mono">{provider.masked || '—'}</dd>
        </div>
        <div>
          <dt>模型</dt>
          <dd className="mono">
            {provider.listedModels} / {provider.models} 上架
          </dd>
        </div>
        <div>
          <dt>并发上限</dt>
          <dd className="mono">{provider.concurrencyLimit === 0 ? '不限' : provider.concurrencyLimit}</dd>
        </div>
        <div>
          <dt>熔断</dt>
          <dd>
            {provider.breakers.length === 0 ? (
              <span className="muted">无熔断记录</span>
            ) : (
              provider.breakers.map((b) => (
                <span key={b.scope + b.provider} className={'badge ' + (b.state === 'open' ? 'warn' : 'muted')}>
                  {b.scope === 'decision' ? '决策' : '执行'} · {b.state} · 失败 {b.failures}
                </span>
              ))
            )}
          </dd>
        </div>
      </dl>

      <div className="key-form">
        <input
          className="minput"
          type="password"
          autoComplete="off"
          placeholder={'给 ' + providerLabel(provider.provider) + ' 设置新的上游密钥'}
          value={key}
          disabled={busy}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitKey();
          }}
          aria-label={providerLabel(provider.provider) + ' 密钥输入框'}
        />
        <button type="button" className="btn primary" disabled={busy} onClick={() => void submitKey()}>
          设置密钥
        </button>
      </div>
      <p className="hint">明文只在提交这一次出现 —— 提交后输入框清空,库里只存密文,界面上永远只有掩码。</p>

      <div className="row-actions">
        <button type="button" className="btn ghost" disabled={busy} onClick={() => void runProbe()}>
          健康检查
        </button>
        {provider.keyStatus === 'managed' ? (
          confirmDelete ? (
            <>
              <button type="button" className="btn danger" disabled={busy} onClick={() => void removeKey()}>
                确认删除
              </button>
              <button type="button" className="btn ghost" onClick={() => setConfirmDelete(false)}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="btn ghost danger-text" onClick={() => setConfirmDelete(true)}>
              删除托管密钥
            </button>
          )
        ) : null}
      </div>

      {probe ? (
        <div className={'probe ' + (probe.status === 'ok' ? 'ok' : 'fail')}>
          <span className="probe-title">
            {probe.status === 'ok' ? '探针通过' : '探针失败'} · {probe.latencyMs}ms
          </span>
          <span className="probe-msg">{probe.message}</span>
        </div>
      ) : (
        <div className="probe idle">还没探过 —— 点「健康检查」发一次不消耗 token 的模型列表探测。</div>
      )}
    </article>
  );
}

export function ProvidersView(props: { onNotice: (n: Notice) => void }) {
  const { data, error, loading, reload } = useAsync<PlatformProviderView[]>(() => api.providers(), []);

  if (loading && !data) return <div className="state-note">正在读取供应商…</div>;
  if (error && !data) {
    return (
      <div className="state-note error">
        <p>读不到供应商:{error}</p>
        <button type="button" className="btn ghost" onClick={() => void reload()}>
          重试
        </button>
      </div>
    );
  }
  if (!data) return null;

  const keyed = data.filter((p) => p.keyStatus !== 'none').length;

  return (
    <div className="view">
      <section className="panel">
        <header className="panel-head">
          <h2>Key 托管与熔断</h2>
          <span className="panel-note">
            共 {data.length} 家 · {keyed} 家有密钥 · 托管优先,环境变量兜底
          </span>
        </header>
      </section>
      <div className="card-grid">
        {data.map((p) => (
          <ProviderCard
            key={p.provider}
            provider={p}
            onNotice={props.onNotice}
            onChanged={() => void reload()}
          />
        ))}
      </div>
    </div>
  );
}
