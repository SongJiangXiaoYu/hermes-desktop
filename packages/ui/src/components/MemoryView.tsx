import { useEffect, useState } from 'react';
import { IconMemory, IconOk, IconSearch, IconSpark, IconWarn } from './Icons.js';
import { SelectPicker } from './SelectPicker.js';

export interface MemoryFactRow {
  id: number;
  body: string;
  kind: string;
  tags: string;
  source: string;
  createdAt: number;
  score: number;
  /** 归一化百分制 0~100 */
  percent: number;
}

export interface NoteRow {
  kind: 'MEMORY' | 'USER';
  content: string;
  truncated: boolean;
  omittedLines: number;
}

const KIND_LABEL: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  project: '项目',
  person: '人物'
};

export function MemoryView(props: {
  facts: MemoryFactRow[];
  notes: NoteRow[];
  /** 技能数(进化概览) */
  skillCount?: number;
  onSearch: (query: string) => void;
  onAdd: (body: string, kind: string) => void;
  onDelete: (id: number) => void;
  onSaveNote: (kind: 'MEMORY' | 'USER', content: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState('');
  const [kind, setKind] = useState('fact');
  const [tab, setTab] = useState<'MEMORY' | 'USER'>('MEMORY');
  const [noteDraft, setNoteDraft] = useState('');
  const searching = query.trim().length > 0;
  const [saved, setSaved] = useState(false);

  const note = props.notes.find((n) => n.kind === tab);

  // 只在切换 tab 时载入内容。
  // 之前依赖 note?.content,服务端内容一更新就把用户正在写的草稿冲掉。
  useEffect(() => {
    setNoteDraft(note?.content ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const add = () => {
    const body = draft.trim();
    if (!body) return;
    props.onAdd(body, kind);
    setDraft('');
  };

  const saveNote = () => {
    props.onSaveNote(tab, noteDraft);
    setSaved(true);
    setTimeout(() => setSaved(false), 1600);
  };

  return (
    <div className='view memory'>
      <div className='vhead'>
        <div className='vtitle'>记忆</div>
        <div className='vsub'>
          跨会话记住你的偏好、事实与项目上下文。冲突时优先级:长期笔记 &gt; 语义记忆 &gt; 情景记忆。
        </div>
      </div>

      {/* 自进化概览:全部来自真实数据,不造假 */}
      {(() => {
        const autoCount = props.facts.filter((f) =>
          f.source === 'auto' || String(f.tags ?? '').includes('auto-memory')
        ).length;
        const prefs = props.facts.filter((f) => f.kind === 'preference').length;
        const total = props.facts.length + (props.skillCount ?? 0);
        const level = total >= 30 ? '成熟' : total >= 12 ? '成长' : total >= 4 ? '初识' : '新生';
        return (
          <section className='mcard evo-card'>
            <h4><IconSpark size={14} /> 进化状态</h4>
            <div className='evo-grid'>
              <div className='evo-level'><span>当前阶段</span><b>{level}</b></div>
              <div><span>长期记忆</span><b>{props.facts.length}</b></div>
              <div><span>自动沉淀</span><b>{autoCount}</b></div>
              <div><span>用户偏好</span><b>{prefs}</b></div>
              <div><span>可复用技能</span><b>{props.skillCount ?? 0}</b></div>
            </div>
            <div className='phint'>
              每次成功对话后，Agent 会用辅助模型从你的话里提炼偏好与项目事实（去重后记住），
              多步任务会自动沉淀成技能。用得越久，越懂你。这些全部来自本机真实数据。
            </div>
          </section>
        );
      })()}

      <div className='mrow'>
        <div className='search wide'>
          <IconSearch size={14} />
          <input
            value={query}
            placeholder='搜索记忆…'
            onChange={(e) => { setQuery(e.target.value); props.onSearch(e.target.value); }}
          />
        </div>
        <input
          className='minput'
          value={draft}
          placeholder='记下一条事实…'
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') add(); }}
        />
        <SelectPicker
          value={kind}
          onChange={setKind}
          options={[
            { value: 'fact', label: '事实' },
            { value: 'preference', label: '偏好' },
            { value: 'project', label: '项目' },
            { value: 'person', label: '人物' }
          ]}
        />
        <button className='mbtn' onClick={add}>记下</button>
      </div>

      <section className='mcard'>
        <h4><IconMemory size={13} />语义记忆<span className='n'>{props.facts.length}</span></h4>
        {props.facts.length === 0 ? (
          <div className='empty'>还没有语义记忆。Agent 调 remember 工具或你在这里手动记下,之后都能检索到。</div>
        ) : (
          <div className='mlist'>
            {props.facts.map((f) => (
              <div className='mitem' key={f.id}>
                <div className='mbody'>{f.body}</div>
                <div className='mmeta'>
                  <span className='mkind'>{KIND_LABEL[f.kind] ?? f.kind}</span>
                  {f.tags ? <span className='mtag'>{f.tags}</span> : null}
                  {searching ? (
                    <span className='mscore'>
                      <span className='mbar'><i style={{ width: f.percent + '%' }} /></span>
                      {f.percent}%
                    </span>
                  ) : null}
                  <button className='mdel' onClick={() => props.onDelete(f.id)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className='mcard'>
        <h4>长期笔记</h4>
        <div className='mtabs'>
          <button className={'mtab' + (tab === 'MEMORY' ? ' on' : '')} onClick={() => setTab('MEMORY')}>
            MEMORY.md
          </button>
          <button className={'mtab' + (tab === 'USER' ? ' on' : '')} onClick={() => setTab('USER')}>
            USER.md
          </button>
        </div>
        <textarea
          className='mtextarea'
          value={noteDraft}
          spellCheck={false}
          placeholder={tab === 'MEMORY'
            ? '项目层面的长期事实,例如:这个产品的数据目录固定在 %LOCALAPPDATA%\\HermesCore'
            : '关于用户与偏好的长期笔记,例如:偏好明亮通透的浅色系,排斥厚重深色'}
          onChange={(e) => setNoteDraft(e.target.value)}
        />
        <div className='mfoot'>
          {note?.truncated ? (
            <span className='mwarn'>
              <IconWarn size={12} />注入时已截断:{note.omittedLines} 行
            </span>
          ) : null}
          <div className='sp' />
          <button className='mbtn' onClick={saveNote}>
            {saved ? <><IconOk size={12} />已保存</> : '保存'}
          </button>
        </div>
      </section>
    </div>
  );
}
