import { useCallback, useEffect, useState } from 'react';
import { IconCode, IconFolder, IconMemory } from './Icons.js';

export interface ToolActivity {
  callId?: string;
  name: string;
  duration?: string;
  state: 'ok' | 'run' | 'ask' | 'err';
}

interface FsEntry {
  name: string;
  type: 'file' | 'dir';
  path: string;
}

/**
 * 文件树节点:点目录会真正去 Core 拉它的子项展开/收起,而不是假装刷新根目录。
 * 缓存按 path 存,展开过的目录下次点开不用再请求。
 */
function FileNode(props: {
  entry: FsEntry;
  depth: number;
  expanded: Set<string>;
  childrenMap: Map<string, FsEntry[]>;
  loading: Set<string>;
  onToggle: (entry: FsEntry) => void;
}) {
  const indent = { paddingLeft: 12 + props.depth * 12 };
  if (props.entry.type === 'dir') {
    const isOpen = props.expanded.has(props.entry.path);
    const kids = props.childrenMap.get(props.entry.path);
    const isLoading = props.loading.has(props.entry.path);
    return (
      <div>
        <div
          className='tree-dir'
          style={indent}
          onClick={() => props.onToggle(props.entry)}
          role='button'
          tabIndex={0}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onToggle(props.entry); } }}
        >
          <span className='tree-caret' aria-hidden='true'>{isOpen ? '▾' : '▸'}</span>
          <IconFolder size={11} /> <span className='hit'>{props.entry.name}/</span>
          {isLoading ? <span className='tree-loading'>…</span> : null}
        </div>
        {isOpen && kids && kids.length > 0 ? (
          kids.map((c) => (
            <FileNode
              key={c.path}
              entry={c}
              depth={props.depth + 1}
              expanded={props.expanded}
              childrenMap={props.childrenMap}
              loading={props.loading}
              onToggle={props.onToggle}
            />
          ))
        ) : null}
        {isOpen && kids && kids.length === 0 && !isLoading ? (
          <div style={{ ...indent, paddingLeft: 12 + (props.depth + 1) * 12, color: 'var(--text-3)' }}>(空目录)</div>
        ) : null}
      </div>
    );
  }
  return <div style={indent} className='tree-file'>{props.entry.name}</div>;
}

export function Inspector(props: {
  tools: ToolActivity[];
  memoryHits: Array<{ text: string; score: number }>;
  collapsed?: boolean;
}) {
  const [root, setRoot] = useState<FsEntry[]>([]);
  const [childrenMap, setChildrenMap] = useState<Map<string, FsEntry[]>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [treeError, setTreeError] = useState('');

  const loadDir = useCallback(async (path: string): Promise<FsEntry[]> => {
    const res = await window.hermes?.requestDirect('/api/fs/list?path=' + encodeURIComponent(path));
    const body = res as { ok?: boolean; data?: { entries?: FsEntry[] }; error?: string } | null;
    if (body?.ok && Array.isArray(body.data?.entries)) return body.data!.entries!.slice(0, 80);
    throw new Error(body?.error ?? '目录读不了');
  }, []);

  const loadRoot = useCallback(async () => {
    try {
      const entries = await loadDir('');
      setRoot(entries);
      setTreeError('');
    } catch (e) {
      setRoot([]);
      setTreeError(e instanceof Error ? e.message : '加载失败');
    }
  }, [loadDir]);

  const toggle = useCallback(async (entry: FsEntry) => {
    if (entry.type !== 'dir') return;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(entry.path)) next.delete(entry.path);
      else next.add(entry.path);
      return next;
    });
    if (!childrenMap.has(entry.path) && !loading.has(entry.path)) {
      setLoading((prev) => new Set(prev).add(entry.path));
      try {
        const kids = await loadDir(entry.path);
        setChildrenMap((prev) => new Map(prev).set(entry.path, kids));
      } catch (e) {
        setChildrenMap((prev) => new Map(prev).set(entry.path, []));
        setTreeError(e instanceof Error ? e.message : '加载失败');
      } finally {
        setLoading((prev) => { const n = new Set(prev); n.delete(entry.path); return n; });
      }
    }
  }, [childrenMap, loading, loadDir]);

  useEffect(() => { void loadRoot(); }, [loadRoot]);

  return (
    <aside className={'inspector' + (props.collapsed ? ' collapsed' : '')}>
      <div className='ihead'><IconCode size={14} />本轮活动</div>
      <div className='ibody'>
        <section className='icard'>
          <h4>工具活动<span className='n'>{props.tools.length}</span></h4>
          {props.tools.length === 0 ? (
            <div className='empty'>本轮尚无工具调用</div>
          ) : (
            props.tools.map((t, i) => (
              <div className='kv' key={t.callId ?? i}>
                <span>{t.name}</span>
                <b
                  className={
                    t.state === 'err' ? 'tool-err' :
                    t.state === 'ok' ? 'tool-ok' : ''
                  }
                >
                  {t.state === 'run' ? '运行中' :
                   t.state === 'ask' ? '待确认' :
                   t.state === 'err' ? '失败' : '成功'}
                </b>
              </div>
            ))
          )}
        </section>

        <section className='icard'>
          <h4><IconFolder size={13} />文件树</h4>
          <div className='tree'>
            <div className='tree-root'>▾ 工作区</div>
            {treeError ? (
              <div className='empty'>{treeError}</div>
            ) : root.length === 0 ? (
              <div className='empty'>工作区为空</div>
            ) : (
              root.map((e) => (
                <FileNode
                  key={e.path}
                  entry={e}
                  depth={0}
                  expanded={expanded}
                  childrenMap={childrenMap}
                  loading={loading}
                  onToggle={toggle}
                />
              ))
            )}
          </div>
        </section>

        <section className='icard'>
          <h4><IconMemory size={13} />记忆命中<span className='n'>{props.memoryHits.length}</span></h4>
          {props.memoryHits.length === 0 ? (
            <div className='empty'>暂无命中</div>
          ) : (
            props.memoryHits.map((h, i) => (
              <div className='kv' key={i}>
                <span>{h.text}</span>
                <b>{Math.round(h.score)}%</b>
              </div>
            ))
          )}
        </section>
      </div>
    </aside>
  );
}
