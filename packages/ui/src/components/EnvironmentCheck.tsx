import { useCallback, useEffect, useState } from 'react';
import { IconOk, IconWarn } from './Icons.js';
import type { EnvironmentReport } from './settingsModel.js';

/**
 * 真实环境检测：数据全部来自 Core 的 /api/system/environment。
 * 不用“已就绪”的假状态糊弄用户；缺什么就显示安装建议。
 */
export function EnvironmentCheck(props: { compact?: boolean }) {
  const [report, setReport] = useState<EnvironmentReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await window.hermes?.requestDirect('/api/system/environment');
      const body = res as { ok?: boolean; data?: EnvironmentReport; error?: string };
      if (!body?.ok || !body.data) {
        setError(body?.error ?? '环境检测失败，请确认 Core 已启动');
        return;
      }
      setReport(body.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  return (
    <div className={'envcheck' + (props.compact ? ' compact' : '')}>
      <div className='envhead'>
        <div>
          <div className='envtitle'>运行环境</div>
          <div className='envsub'>
            {report
              ? `${report.summary.available}/${report.summary.total} 项可用 · 内置运行时 ${report.runtime.version}`
              : '检查这台电脑是否具备常用工具'}
          </div>
        </div>
        <button className='skbtn' disabled={loading} onClick={() => { void refresh(); }}>
          {loading ? '检测中…' : '重新检测'}
        </button>
      </div>

      {error ? <div className='env-error'><IconWarn size={14} />{error}</div> : null}
      {!report && loading ? <div className='empty'>正在检测本机环境，最多需要几秒…</div> : null}

      {report ? (
        <div className='envgrid'>
          {report.tools.map((tool) => (
            <div className={'envitem ' + (tool.available ? 'ready' : 'missing')} key={tool.id}>
              <div className='envitem-head'>
                <span className='envstatus' aria-hidden='true'>
                  {tool.available ? <IconOk size={14} /> : <IconWarn size={14} />}
                </span>
                <strong>{tool.label}</strong>
                <span className='envbadge'>{tool.available ? '可用' : '未安装'}</span>
              </div>
              <div className='envused'>{tool.usedBy}</div>
              <div className='envdetail'>
                {tool.available
                  ? `版本 ${tool.version ?? '已检测到'}${tool.source ? ` · ${tool.source}` : ''}`
                  : tool.hint}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {report ? (
        <div className='envnote'>
          应用本身使用内置 Node.js 运行时，不要求你另外安装。上面这些工具只影响对应的扩展能力，缺失不会阻止基本对话。
        </div>
      ) : null}
    </div>
  );
}
