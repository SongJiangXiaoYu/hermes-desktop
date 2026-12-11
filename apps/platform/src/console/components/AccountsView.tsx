import { useState } from 'react';
import type { PlatformAccountView, PlatformLedgerRow } from '@hermes/platform-core';
import { ledgerKindLabel } from '@hermes/platform-core';
import { api } from '../api.js';
import { ago, count, stamp, usd } from '../format.js';
import { useAsync } from './useAsync.js';
import { Picker } from './Picker.js';
import { makeNotice, type Notice } from './Notice.js';

/**
 * 账户与计费。
 *
 * 令牌**只显示一次**:新建与轮换之后弹一次,关掉就再也取不回来(库里只有摘要)。
 * 弹窗里给复制按钮,并把「只显示一次」写在明面上。
 */

function TokenModal(props: { token: string; accountLabel: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(props.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="modal-mask">
      <div className="modal">
        <h3>{props.accountLabel} 的令牌</h3>
        <p className="warn-line">只显示一次 —— 关掉之后无法再取回(库里只存摘要)。</p>
        <code className="token-box mono">{props.token}</code>
        <div className="row-actions">
          <button type="button" className="btn primary" onClick={() => void copy()}>
            {copied ? '已复制' : '复制令牌'}
          </button>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            我已保存,关闭
          </button>
        </div>
      </div>
    </div>
  );
}

function AccountRow(props: {
  account: PlatformAccountView;
  onChanged: () => void;
  onNotice: (n: Notice) => void;
  onToken: (token: string, label: string) => void;
}) {
  const account = props.account;
  const [quota, setQuota] = useState(String(account.quotaUsd));
  const [busy, setBusy] = useState(false);

  const saveQuota = async (): Promise<void> => {
    const v = Number(quota);
    if (!Number.isFinite(v) || v < 0) {
      setQuota(String(account.quotaUsd));
      return;
    }
    if (v === account.quotaUsd) return;
    setBusy(true);
    try {
      await api.patchAccount(account.id, { quota_usd: v });
      props.onChanged();
      props.onNotice(
        makeNotice('已调整 ' + account.label + ' 的额度为 ' + usd(v), 'ok', {
          label: '看这个账户的流水',
          onClick: () => undefined
        })
      );
    } catch (err) {
      props.onNotice(makeNotice('调整额度失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const toggleStatus = async (): Promise<void> => {
    setBusy(true);
    const next = account.status === 'active' ? 'suspended' : 'active';
    try {
      await api.patchAccount(account.id, { status: next });
      props.onChanged();
      props.onNotice(
        makeNotice(account.label + ' 已' + (next === 'active' ? '启用' : '停用'), 'ok', {
          label: '刷新账户列表',
          onClick: props.onChanged
        })
      );
    } catch (err) {
      props.onNotice(makeNotice('改状态失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await api.rotateToken(account.id);
      props.onToken(res.token, account.label);
      props.onChanged();
    } catch (err) {
      props.onNotice(makeNotice('轮换令牌失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const used = account.quotaUsd > 0 ? Math.min(100, (account.usedUsd / account.quotaUsd) * 100) : 0;

  return (
    <tr>
      <td>
        <div className="cell-main">{account.label || '(未命名)'}</div>
        <div className="cell-sub mono">{account.id}</div>
      </td>
      <td>
        <span className={'badge ' + (account.status === 'active' ? 'ok' : 'muted')}>
          {account.status === 'active' ? '正常' : '已停用'}
        </span>
      </td>
      <td className="right">
        <input
          className="minput num"
          value={quota}
          disabled={busy}
          onChange={(e) => setQuota(e.target.value)}
          onBlur={() => void saveQuota()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
          aria-label={'额度 ' + account.label}
        />
      </td>
      <td className="mono right">{usd(account.usedUsd)}</td>
      <td className="mono right">{usd(account.remainingUsd)}</td>
      <td className="right">
        <div className="quota-bar slim">
          <div className="quota-fill" style={{ width: used.toFixed(2) + '%' }} />
        </div>
      </td>
      <td className="mono right">{count(account.requests)}</td>
      <td className="mono cell-sub">
        {account.uids.length === 0 ? '—' : account.uids.slice(0, 3).join(' ') + (account.uids.length > 3 ? ' +' + (account.uids.length - 3) : '')}
      </td>
      <td className="cell-sub">{ago(account.lastRequestAt)}</td>
      <td>
        <div className="row-actions">
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void toggleStatus()}>
            {account.status === 'active' ? '停用' : '启用'}
          </button>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void rotate()}>
            轮换令牌
          </button>
        </div>
      </td>
    </tr>
  );
}

export function AccountsView(props: { onNotice: (n: Notice) => void }) {
  const accounts = useAsync<PlatformAccountView[]>(() => api.accounts(), []);
  const [label, setLabel] = useState('');
  const [quota, setQuota] = useState('50');
  const [busy, setBusy] = useState(false);
  const [tokenModal, setTokenModal] = useState<{ token: string; label: string } | null>(null);
  const [filterAccount, setFilterAccount] = useState('');
  const [filterKind, setFilterKind] = useState('');

  const ledger = useAsync<PlatformLedgerRow[]>(
    () => api.ledger({ ...(filterAccount ? { accountId: filterAccount } : {}), ...(filterKind ? { kind: filterKind } : {}), limit: 200 }),
    [filterAccount, filterKind]
  );

  const create = async (): Promise<void> => {
    const q = Number(quota);
    if (!Number.isFinite(q) || q < 0) {
      props.onNotice(makeNotice('额度必须是非负数字', 'warn'));
      return;
    }
    setBusy(true);
    try {
      const res = await api.createAccount(label.trim() || '新账户', q);
      setLabel('');
      setTokenModal({ token: res.token, label: res.account.label });
      accounts.reload();
      props.onNotice(
        makeNotice('已创建账户 ' + res.account.label + ',令牌只显示这一次', 'ok', {
          label: '看令牌',
          onClick: () => setTokenModal({ token: res.token, label: res.account.label })
        })
      );
    } catch (err) {
      props.onNotice(makeNotice('创建账户失败:' + (err instanceof Error ? err.message : String(err)), 'error'));
    } finally {
      setBusy(false);
    }
  };

  const accountOptions = [
    { value: '', label: '全部账户' },
    ...(accounts.data ?? []).map((a) => ({ value: a.id, label: a.label || a.id }))
  ];
  const kindOptions = [
    { value: '', label: '全部类型' },
    { value: 'usage', label: ledgerKindLabel('usage') },
    { value: 'decision', label: ledgerKindLabel('decision') },
    { value: 'verification', label: ledgerKindLabel('verification') }
  ];

  return (
    <div className="view">
      <section className="panel">
        <header className="panel-head">
          <h2>账户</h2>
          <span className="panel-note">额度按应收扣 · 令牌只存摘要,明文只显示一次</span>
        </header>
        <div className="create-row">
          <input
            className="minput"
            placeholder="账户标签(比如「企业版 · 星舟」)"
            value={label}
            disabled={busy}
            onChange={(e) => setLabel(e.target.value)}
            aria-label="新账户标签"
          />
          <input
            className="minput num"
            type="number"
            min={0}
            step="1"
            value={quota}
            disabled={busy}
            onChange={(e) => setQuota(e.target.value)}
            aria-label="新账户额度"
          />
          <span className="unit">美元额度</span>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void create()}>
            新建账户
          </button>
        </div>

        {accounts.loading && !accounts.data ? (
          <div className="state-note">正在读取账户…</div>
        ) : accounts.error && !accounts.data ? (
          <div className="state-note error">
            <p>读不到账户:{accounts.error}</p>
            <button type="button" className="btn ghost" onClick={() => void accounts.reload()}>
              重试
            </button>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="ptable">
              <thead>
                <tr>
                  <th>账户</th>
                  <th>状态</th>
                  <th className="right">额度(可改)</th>
                  <th className="right">已用</th>
                  <th className="right">剩余</th>
                  <th className="right">用量</th>
                  <th className="right">请求数</th>
                  <th>UID</th>
                  <th>最后调用</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(accounts.data ?? []).map((a) => (
                  <AccountRow
                    key={a.id}
                    account={a}
                    onChanged={() => void accounts.reload()}
                    onNotice={props.onNotice}
                    onToken={(token, l) => setTokenModal({ token, label: l })}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>流水</h2>
          <div className="filters">
            <Picker options={accountOptions} value={filterAccount} onChange={setFilterAccount} compact />
            <Picker options={kindOptions} value={filterKind} onChange={setFilterKind} compact />
          </div>
        </header>
        {ledger.loading && !ledger.data ? (
          <div className="state-note">正在读取流水…</div>
        ) : ledger.error && !ledger.data ? (
          <div className="state-note error">
            <p>读不到流水:{ledger.error}</p>
            <button type="button" className="btn ghost" onClick={() => void ledger.reload()}>
              重试
            </button>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="ptable">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>账户</th>
                  <th>类型</th>
                  <th className="right">应收</th>
                  <th>说明</th>
                  <th>请求</th>
                </tr>
              </thead>
              <tbody>
                {(ledger.data ?? []).map((row) => (
                  <tr key={row.id}>
                    <td className="cell-sub mono">{stamp(row.createdAt)}</td>
                    <td>{row.accountLabel || row.accountId}</td>
                    <td>
                      <span className="tag">{row.kindLabel}</span>
                    </td>
                    <td className="mono right">{usd(row.amountUsd)}</td>
                    <td className="cell-sub">{row.note || '—'}</td>
                    <td className="cell-sub mono">{row.requestId || '—'}</td>
                  </tr>
                ))}
                {(ledger.data ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty-row">
                      这个筛选条件下没有流水。
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {tokenModal ? (
        <TokenModal
          token={tokenModal.token}
          accountLabel={tokenModal.label}
          onClose={() => setTokenModal(null)}
        />
      ) : null}
    </div>
  );
}
