import { useState } from 'react';

export interface McpServerRow {
  id: string;
  label: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface McpStatusRow {
  id: string;
  label: string;
  enabled: boolean;
  ok: boolean;
  error?: string;
  tools: string[];
}

const EMPTY: McpServerRow = {
  id: '',
  label: '',
  transport: 'stdio',
  command: '',
  args: [],
  env: {}
};

/** 环境变量文本(每行 KEY=VALUE)↔ 对象 */
function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

function envToText(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {}).map(([k, v]) => k + '=' + v).join('\n');
}

/**
 * MCP server 管理(规格 `4.6 工具组)。
 *
 * 保存后由 Core 热重载:旧连接断开、旧工具摘掉、重新连接、重新注册。
 * 连不上的 server 如实显示错误原因,不装作连上了。
 */
export function McpServers(props: {
  servers: McpServerRow[];
  status: McpStatusRow[];
  onSave: (servers: McpServerRow[]) => void;
  onDelete: (id: string) => void;
  busy?: boolean;
}) {
  const [editing, setEditing] = useState<McpServerRow | null>(null);
  const [adding, setAdding] = useState(false);
  const [envText, setEnvText] = useState('');
  const [argsText, setArgsText] = useState('');

  const statusOf = (id: string): McpStatusRow | undefined =>
    props.status.find((s) => s.id === id);

  const startEdit = (s: McpServerRow) => {
    setEditing(s);
    setAdding(false);
    setEnvText(envToText(s.env));
    setArgsText((s.args ?? []).join(' '));
  };

  const startAdd = () => {
    setEditing({ ...EMPTY });
    setAdding(true);
    setEnvText('');
    setArgsText('');
  };

  const commit = () => {
    if (!editing) return;
    const id = editing.id.trim();
    if (!id) return;
    const next: McpServerRow = {
      ...editing,
      id,
      label: editing.label.trim() || id,
      args: argsText.split(/\s+/).filter(Boolean),
      env: parseEnv(envText)
    };
    const others = props.servers.filter((s) => s.id !== id);
    props.onSave([...others, next]);
    setEditing(null);
    setAdding(false);
  };

  const toggle = (s: McpServerRow) => {
    props.onSave(props.servers.map((x) =>
      x.id === s.id ? { ...x, enabled: x.enabled === false } : x
    ));
  };

  return (
    <div className='mcp-block mt8'>
      <div className='flabel'>MCP server</div>
      <div className='phint'>
        外部工具服务器。保存后立刻重连 —— 连不上的会直接写明原因。
      </div>

      {props.servers.length === 0 ? (
        <div className='phint'>还没有配置 MCP server。</div>
      ) : (
        <div className='vlist'>
          {props.servers.map((s) => {
            const st = statusOf(s.id);
            return (
              <div className='mcp-row' key={s.id}>
                <div className='mcp-head'>
                  <span className='mcp-name'>{s.label || s.id}</span>
                  <span className='skbadge'>{s.transport}</span>
                  {s.enabled === false ? (
                    <span className='skbadge off'>已停用</span>
                  ) : st?.ok ? (
                    <span className='skbadge ok'>已连接</span>
                  ) : (
                    <span className='skbadge off' title={st?.error ?? ''}>
                      {st?.error ? '连接失败' : '未连接'}
                    </span>
                  )}
                </div>
                <div className='mcp-cmd'>
                  {s.transport === 'http'
                    ? (s.url || '(未填地址)')
                    : ([s.command || '(未填命令)'].concat(s.args ?? []).join(' '))}
                </div>
                {st?.error && st.error !== '已停用' ? (
                  <div className='mcp-err'>{st.error}</div>
                ) : null}
                {st?.tools?.length ? (
                  <div className='phint'>提供 {st.tools.length} 个工具:{st.tools.join('、')}</div>
                ) : null}
                <div className='mcp-foot'>
                  <button className='skbtn' onClick={() => startEdit(s)}>编辑</button>
                  <button className='skbtn' onClick={() => toggle(s)}>
                    {s.enabled === false ? '启用' : '停用'}
                  </button>
                  <button className='skbtn danger' onClick={() => props.onDelete(s.id)}>删除</button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(adding || editing) ? (
        <section className='mcard mt8'>
          <h4>{adding ? '添加 MCP server' : '编辑 MCP server'}</h4>
          <input
            className='minput full'
            placeholder='唯一 id(英文/数字)'
            value={editing?.id ?? ''}
            disabled={!adding}
            onChange={(e) => setEditing({ ...(editing ?? EMPTY), id: e.target.value })}
          />
          <input
            className='minput full mt'
            placeholder='显示名(留空用 id)'
            value={editing?.label ?? ''}
            onChange={(e) => setEditing({ ...(editing ?? EMPTY), label: e.target.value })}
          />
          <select
            className='msel full mt'
            value={editing?.transport ?? 'stdio'}
            onChange={(e) => setEditing({
              ...(editing ?? EMPTY),
              transport: e.target.value as 'stdio' | 'http'
            })}
          >
            <option value='stdio'>stdio(本地命令)</option>
            <option value='http'>http(JSON-RPC 地址)</option>
          </select>
          {editing?.transport === 'http' ? (
            <input
              className='minput full mt'
              placeholder='http://127.0.0.1:3000/mcp'
              value={editing?.url ?? ''}
              onChange={(e) => setEditing({ ...(editing ?? EMPTY), url: e.target.value })}
            />
          ) : (
            <>
              <input
                className='minput full mt'
                placeholder='命令(比如 npx)'
                value={editing?.command ?? ''}
                onChange={(e) => setEditing({ ...(editing ?? EMPTY), command: e.target.value })}
              />
              <input
                className='minput full mt'
                placeholder='参数(空格分隔,比如 -y @some/mcp-server)'
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
              />
            </>
          )}
          <textarea
            className='mtextarea mt'
            rows={2}
            placeholder={'环境变量(每行 KEY=VALUE)'}
            value={envText}
            onChange={(e) => setEnvText(e.target.value)}
          />
          <div className='mfoot'>
            <div className='sp' />
            <button className='skbtn' onClick={() => { setEditing(null); setAdding(false); }}>取消</button>
            <button className='skbtn' disabled={props.busy || !(editing?.id ?? '').trim()} onClick={commit}>
              {props.busy ? '保存中…' : '保存并重连'}
            </button>
          </div>
        </section>
      ) : null}

      {!adding && !editing ? (
        <div className='mfoot mt8'>
          <div className='sp' />
          <button className='skbtn' onClick={startAdd}>添加 MCP server</button>
        </div>
      ) : null}
    </div>
  );
}