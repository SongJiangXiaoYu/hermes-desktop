import { useEffect, useMemo, useRef, useState } from 'react';
import { IconChevron, IconPlus, IconSearch } from './Icons.js';

/** 会话项操作菜单 */
const MORE_ICON = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" />
  </svg>
);

export interface SessionRow {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

export function SessionList(props: {
  sessions: SessionRow[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  /** 外部触发(顶栏搜索按钮)聚焦搜索框时 +1 */
  searchPing?: number;
  /** 会话列表折叠状态与切换(自己控制,不跟功能区导航联动) */
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** 重命名 / 删除会话 */
  onRename?: (id: string, title: string) => void;
  onDelete?: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);

  // 点空白处关闭菜单
  useEffect(() => {
    if (!menuFor) return;
    const close = (): void => setMenuFor(null);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menuFor]);

  const commitRename = (): void => {
    if (!editing) return;
    const title = editing.title.trim();
    if (title) props.onRename?.(editing.id, title);
    setEditing(null);
  };

  useEffect(() => {
    if (props.searchPing && props.searchPing > 0) inputRef.current?.focus();
  }, [props.searchPing]);

  const filtered = useMemo(() => {
    const key = q.trim().toLowerCase();
    if (!key) return props.sessions;
    return props.sessions.filter((s) => s.title.toLowerCase().includes(key));
  }, [props.sessions, q]);

  const groups = groupByDate(filtered);

  if (props.collapsed) {
    return (
      <div className='sessions collapsed'>
        <button className='session-expand' onClick={props.onToggleCollapse} title='展开会话记录' aria-label='展开会话记录'>
          <IconChevron size={13} />
          <span>会话记录</span>
        </button>
      </div>
    );
  }

  return (
    <div className='sessions'>
      <button className='newbtn' onClick={props.onCreate}>
        <IconPlus size={15} />
        <span>新会话</span>
      </button>
      <button className='session-fold' onClick={props.onToggleCollapse} title='折叠会话记录' aria-label='折叠会话记录'>
        <IconChevron size={12} />
        <span>会话记录</span>
      </button>
      <div className='search'>
        <IconSearch size={14} />
        <input
          ref={inputRef}
          value={q}
          placeholder='搜索会话'
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') { setQ(''); (e.target as HTMLInputElement).blur(); } }}
        />
        {q ? <button className='search-clear' onClick={() => setQ('')} aria-label='清空搜索'>×</button> : null}
      </div>
      <div className='slist'>
        {filtered.length === 0 ? (
          <div className='sempty'>
            {q ? '没有匹配的会话。' : '还没有会话。'}<br />{q ? '换个关键词试试。' : '点击上方「新会话」开始。'}
          </div>
        ) : (
          groups.map((g) => (
            <div key={g.label}>
              <div className='sgrp'>{g.label}</div>
              {g.items.map((s) => (
                <div
                  key={s.id}
                  className={'sitem' + (s.id === props.activeId ? ' on' : '')}
                  onClick={() => { if (!editing) props.onSelect(s.id); }}
                  title={s.title}
                >
                  {editing?.id === s.id ? (
                    <input
                      className='sedit'
                      autoFocus
                      value={editing.title}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setEditing({ id: s.id, title: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') setEditing(null);
                      }}
                    />
                  ) : (
                    <>
                      <span className='tx'>{s.title}</span>
                      <span className='cnt'>{s.messageCount}</span>
                      <button
                        className='smore'
                        title='会话操作'
                        aria-label='会话操作'
                        onClick={(e) => { e.stopPropagation(); setMenuFor((m) => (m === s.id ? null : s.id)); }}
                      >
                        {MORE_ICON}
                      </button>
                      {menuFor === s.id ? (
                        <div className='smenu' onClick={(e) => e.stopPropagation()}>
                          <button onClick={() => { setEditing({ id: s.id, title: s.title }); setMenuFor(null); }}>重命名</button>
                          <button
                            className='danger'
                            onClick={() => {
                              setMenuFor(null);
                              if (window.confirm(`确定删除会话「${s.title}」吗？此操作不可撤销。`)) props.onDelete?.(s.id);
                            }}
                          >
                            删除
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function groupByDate(sessions: SessionRow[]): Array<{ label: string; items: SessionRow[] }> {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const todayStart = start.getTime();
  const yesterdayStart = todayStart - 86_400_000;

  const today: SessionRow[] = [];
  const yesterday: SessionRow[] = [];
  const older: SessionRow[] = [];
  for (const s of sessions) {
    if (s.updatedAt >= todayStart) today.push(s);
    else if (s.updatedAt >= yesterdayStart) yesterday.push(s);
    else older.push(s);
  }

  const out: Array<{ label: string; items: SessionRow[] }> = [];
  if (today.length) out.push({ label: '今天', items: today });
  if (yesterday.length) out.push({ label: '昨天', items: yesterday });
  if (older.length) out.push({ label: '更早', items: older });
  return out;
}
