import { useState } from 'react';
import { ApiError, api, saveToken } from '../api.js';

/**
 * 令牌门:没有平台管理令牌就进不去。
 *
 * 连不上平台时把原因原样说出来(比如「未配置 YUEYA_PLATFORM_TOKEN」),
 * 并给一个重试按钮 —— 不能停在一句「连接失败」让人猜。
 */
export function Gate(props: { onConnected: () => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async (): Promise<void> => {
    const value = token.trim();
    if (value === '') {
      setError('先填平台管理令牌(YUEYA_PLATFORM_TOKEN)');
      return;
    }
    setBusy(true);
    setError(null);
    saveToken(value);
    try {
      await api.health();
      props.onConnected();
    } catch (err) {
      saveToken('');
      const message = err instanceof ApiError ? err.message : String(err);
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate">
      <div className="gate-card">
        <div className="gate-kicker">月牙桥边 · 模型集成平台</div>
        <h1 className="gate-title">连上平台</h1>
        <p className="gate-hint">
          管理端点需要平台管理令牌(环境变量 <code>YUEYA_PLATFORM_TOKEN</code>)。
          令牌只存在本机浏览器里,发出去的请求带 <code>Authorization: Bearer</code>。
        </p>
        <input
          className="minput gate-input"
          type="password"
          autoComplete="off"
          placeholder="平台管理令牌"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void connect();
          }}
        />
        <div className="gate-actions">
          <button type="button" className="btn primary" onClick={() => void connect()} disabled={busy}>
            {busy ? '连接中…' : '连接平台'}
          </button>
          {error ? (
            <button type="button" className="btn ghost" onClick={() => void connect()} disabled={busy}>
              重试
            </button>
          ) : null}
        </div>
        {error ? <div className="gate-error">{error}</div> : null}
      </div>
    </div>
  );
}
