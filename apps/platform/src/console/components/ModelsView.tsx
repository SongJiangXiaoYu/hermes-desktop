import { useState } from 'react';
import type { PlatformModelView } from '@hermes/platform-core';
import { providerLabel, tierLabel } from '@hermes/platform-core';
import { api } from '../api.js';
import { usd } from '../format.js';
import { useAsync } from './useAsync.js';
import { makeNotice, type Notice } from './Notice.js';

/**
 * 模型池。
 *
 * 可编辑项就地保存(倍率 / 上架 / 灰度 / 备注),改的是 platform_policy 表。
 * 保存后提示「已下发 … 生效中」—— 调度服务侧有短 TTL 缓存,不是零延迟生效。
 */

function ModelRow(props: {
  model: PlatformModelView;
  onSaved: (m: PlatformModelView) => void;
  onNotice: (n: Notice) => void;
}) {
  const model = props.model;
  const [multiplier, setMultiplier] = useState(String(model.policy.saleMultiplier));
  const [gray, setGray] = useState(String(model.policy.grayPercent));
  const [note, setNote] = useState(model.policy.note);
  const [busy, setBusy] = useState(false);

  const save = async (patch: Record<string, unknown>, what: string): Promise<void> => {
    setBusy(true);
    try {
      const updated = await api.patchModel(model.id, patch);
      setMultiplier(String(updated.policy.saleMultiplier));
      setGray(String(updated.policy.grayPercent));
      setNote(updated.policy.note);
      props.onSaved(updated);
      props.onNotice(
        makeNotice('已下发:' + model.id + ' ' + what + '(调度服务侧有短 TTL 缓存,生效中)', 'ok', {
          label: '看这个模型的应收价',
          onClick: () => undefined
        })
      );
    } catch (err) {
      props.onNotice(
        makeNotice('保存失败:' + (err instanceof Error ? err.message : String(err)), 'error')
      );
    } finally {
      setBusy(false);
    }
  };

  const priceCell = (cost: number, sale: number): string => {
    if (!model.priced) return '未定价';
    if (cost === 0) return '免费';
    return usd(cost) + ' → ' + usd(sale);
  };

  return (
    <tr>
      <td>
        <div className="cell-main">{model.id}</div>
        <div className="cell-sub mono">{model.model}</div>
      </td>
      <td>{providerLabel(model.provider)}</td>
      <td>
        <span className="tag">{tierLabel(model.tier)}</span>
      </td>
      <td className="mono right">
        {model.priced ? (
          <>
            <div>{usd(model.costIn)} / {usd(model.costOut)}</div>
            <div className="cell-sub">{model.currency === 'CNY' ? '按 ¥ 报价' : '按 $ 报价'}</div>
          </>
        ) : (
          <span className="unpriced">未定价</span>
        )}
      </td>
      <td className="right">
        <input
          className="minput num"
          value={multiplier}
          disabled={busy}
          onChange={(e) => setMultiplier(e.target.value)}
          onBlur={() => {
            const v = Number(multiplier);
            if (!Number.isFinite(v) || v <= 0) {
              setMultiplier(String(model.policy.saleMultiplier));
              return;
            }
            if (v !== model.policy.saleMultiplier) void save({ sale_multiplier: v }, '倍率 ' + v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
          aria-label={'售价倍率 ' + model.id}
        />
      </td>
      <td className="mono right">
        {model.priced ? (
          <>
            <div>{usd(model.sale.costIn)} / {usd(model.sale.costOut)}</div>
            <div className="cell-sub">{priceCell(model.costIn, model.sale.costIn)}</div>
          </>
        ) : (
          <span className="unpriced">未定价</span>
        )}
      </td>
      <td>
        <button
          type="button"
          className={'switch' + (model.policy.listed ? ' on' : '')}
          disabled={busy}
          aria-pressed={model.policy.listed}
          aria-label={'上架开关 ' + model.id}
          onClick={() => void save({ listed: !model.policy.listed }, model.policy.listed ? '下架' : '上架')}
        >
          <i />
          <span>{model.policy.listed ? '上架' : '下架'}</span>
        </button>
      </td>
      <td className="right">
        <input
          className="minput num"
          value={gray}
          disabled={busy}
          onChange={(e) => setGray(e.target.value)}
          onBlur={() => {
            const v = Math.floor(Number(gray));
            if (!Number.isFinite(v) || v < 0 || v > 100) {
              setGray(String(model.policy.grayPercent));
              return;
            }
            if (v !== model.policy.grayPercent) void save({ gray_percent: v }, '灰度 ' + v + '%');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
          aria-label={'灰度比例 ' + model.id}
        />
      </td>
      <td>
        <input
          className="minput"
          value={note}
          disabled={busy}
          placeholder="运营备注"
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => {
            if (note !== model.policy.note) void save({ note }, '备注');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
          aria-label={'备注 ' + model.id}
        />
      </td>
      <td>
        <div className="badges">
          <span className={'badge ' + (model.live.keyed ? 'ok' : 'muted')}>
            {model.live.keyed ? '有密钥' : '无密钥'}
          </span>
          {model.live.cooling ? <span className="badge warn">冷却中</span> : null}
        </div>
      </td>
    </tr>
  );
}

export function ModelsView(props: { onNotice: (n: Notice) => void }) {
  const { data, error, loading, reload, setData } = useAsync<PlatformModelView[]>(() => api.models(), []);

  if (loading && !data) return <div className="state-note">正在读取模型池…</div>;
  if (error && !data) {
    return (
      <div className="state-note error">
        <p>读不到模型池:{error}</p>
        <button type="button" className="btn ghost" onClick={() => void reload()}>
          重试
        </button>
      </div>
    );
  }
  if (!data) return null;

  const listed = data.filter((m) => m.policy.listed).length;

  return (
    <div className="view">
      <section className="panel">
        <header className="panel-head">
          <h2>模型池</h2>
          <span className="panel-note">
            共 {data.length} 个 · 上架 {listed} 个 · 下架 {data.length - listed} 个 ·
            倍率改的是应收,成本不动
          </span>
        </header>
        <div className="table-wrap">
          <table className="ptable">
            <thead>
              <tr>
                <th>模型</th>
                <th>厂商</th>
                <th>档位</th>
                <th className="right">成本价(入/出)</th>
                <th className="right">售价倍率</th>
                <th className="right">应收价(入/出)</th>
                <th>上架</th>
                <th className="right">灰度</th>
                <th>备注</th>
                <th>运行态</th>
              </tr>
            </thead>
            <tbody>
              {data.map((model) => (
                <ModelRow
                  key={model.id}
                  model={model}
                  onSaved={(updated) => {
                    setData((rows) => (rows ?? []).map((r) => (r.id === updated.id ? updated : r)));
                  }}
                  onNotice={props.onNotice}
                />
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
