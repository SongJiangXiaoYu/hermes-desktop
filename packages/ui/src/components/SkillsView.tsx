import { useEffect, useState } from 'react';
import { IconOk, IconSkill, IconSearch, IconWarn } from './Icons.js';

export interface SkillRow {
  id: number;
  name: string;
  description: string;
  tags: string[];
  tools: string[];
  body: string;
  auto: boolean;
  enabled: boolean;
  hitCount: number;
  path: string;
  createdAt: number;
  updatedAt: number;
  score?: number;
  percent?: number;
  /** 来源:market = 从技能市场导入 */
  source?: 'market' | 'local';
  /** 市场里的版本号 */
  sourceVersion?: string;
  /** 该来源的签名是否有效 */
  signed?: boolean;
}

/** 市场里的一个技能 */
export interface MarketSkillRow {
  id: string;
  name: string;
  description: string;
  version: string;
  sha256: string;
  /** 能不能导入(索引签名或作者签名至少有一个有效) */
  trusted: boolean;
  /** 信任依据:索引签名有效 / 作者签名有效 / 未签名 */
  trust: string;
  imported: boolean;
}

export interface MarketState {
  /** 市场区块是否展开 */
  open: boolean;
  busy: boolean;
  error: string;
  publisher?: string;
  indexSignature?: { verified: boolean; reason: string };
  skills: MarketSkillRow[];
}

export function SkillsView(props: {
  skills: SkillRow[];
  onSearch: (query: string) => void;
  onSave: (skill: { id?: number; name: string; description: string; body: string; enabled: boolean }) => void;
  onDelete: (id: number) => void;
  /** 技能市场状态(M9.1) */
  market?: MarketState;
  onOpenMarket?: () => void;
  onImportMarket?: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState({ name: '', description: '', body: '' });
  const [creating, setCreating] = useState(false);
  /** 草稿是不是被用户改过(改过就别被服务端内容覆盖) */
  const [dirty, setDirty] = useState(false);

  // 取成局部常量:props.market 是可选属性,放进 map 的闭包里会丢收窄
  const market = props.market;

  // 只在"开始编辑/切换编辑对象"时载入草稿。
  // 之前依赖 props.skills,列表一刷新(搜索、自动生成技能)就把正在写的正文冲掉。
  useEffect(() => {
    if (editing === null) return;
    const s = props.skills.find((x) => x.id === editing);
    if (s) setDraft({ name: s.name, description: s.description, body: s.body });
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const startCreate = () => {
    setCreating(true);
    setEditing(null);
    setDraft({ name: '', description: '', body: '' });
  };

  const save = () => {
    if (!draft.name.trim()) return;
    // enabled 要带上原值:写死 true 会把"已禁用"的技能悄悄重新启用
    const current = props.skills.find((x) => x.id === editing);
    props.onSave({
      id: editing ?? undefined,
      name: draft.name.trim(),
      description: draft.description,
      body: draft.body,
      enabled: current?.enabled ?? true
    });
    setEditing(null);
    setCreating(false);
  };

  return (
    <div className='view memory'>
      <div className='vhead'>
        <div className='vtitle'>技能</div>
        <div className='vsub'>
          技能是踩过坑之后沉淀下来的可复用做法。成功的多步任务会自动生成技能,以后遇到同类任务按相关度注入,直接照做。
        </div>
      </div>

      <div className='mrow'>
        <div className='search wide'>
          <IconSearch size={14} />
          <input
            value={query}
            placeholder='搜索技能…'
            onChange={(e) => { setQuery(e.target.value); props.onSearch(e.target.value); }}
          />
        </div>
        <button className='mbtn' onClick={startCreate}>新建技能</button>
        {props.onOpenMarket ? (
          <button className='mbtn ghost' onClick={() => props.onOpenMarket?.()}>
            从市场导入
          </button>
        ) : null}
      </div>

      {market?.open ? (
        <section className='mcard mkt'>
          <div className='devnote'>
            <span className='devtag'>正在开发中~</span>
            <span>
              市场服务端(发布 / 托管 / 评论)还没做。现在只有导入端:签名索引 + 本地导入。
            </span>
          </div>
          <div className='skhead'>
            <div className='skname'>技能市场</div>
            {market.publisher ? (
              <span className='skbadge auto'>{market.publisher}</span>
            ) : null}
            {market.indexSignature ? (
              <span className={'skbadge ' + (market.indexSignature.verified ? 'ok' : 'off')}>
                索引签名{market.indexSignature.verified ? '有效' : '未验证'}
              </span>
            ) : null}
          </div>

          {market.error ? (
            <div className='sigline bad'>{market.error}</div>
          ) : null}

          {market.skills.length === 0 && !market.error ? (
            <div className='phint'>市场里没有可导入的技能。</div>
          ) : (
            <div className='mkt-list'>
              {market.skills.map((m) => (
                <div className='mkt-item' key={m.id}>
                  <div className='skhead'>
                    <div className='skname'>{m.name}</div>
                    <span className={'skbadge ' + (m.trusted ? 'ok' : 'off')}>{m.trust}</span>
                    {m.imported ? <span className='skbadge auto'>已导入</span> : null}
                  </div>
                  {m.description ? <div className='skdesc'>{m.description}</div> : null}
                  <div className='mkt-foot'>
                    <span className='skpath'>{m.version ? 'v' + m.version : ''}</span>
                    <div className='sp' />
                    <button
                      className='skbtn'
                      disabled={market.busy || !m.trusted || m.imported}
                      title={m.trusted ? '' : '没有可验证的签名,不能导入'}
                      onClick={() => props.onImportMarket?.(m.id)}
                    >
                      {m.imported ? '已导入' : market.busy ? '导入中…' : '导入'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className='phint mt8'>
            导入的技能默认是禁用的 —— 技能正文会进模型上下文,先读一遍再启用。
          </div>
        </section>
      ) : null}

      {creating ? (
        <section className='mcard'>
          <h4><IconSkill size={13} />新建技能</h4>
          <input
            className='minput full'
            value={draft.name}
            placeholder='技能名称'
            onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
          />
          <input
            className='minput full mt'
            value={draft.description}
            placeholder='一句话说明:什么场景下该用它'
            onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
          />
          <textarea
            className='mtextarea mt'
            value={draft.body}
            placeholder='可执行步骤…'
            onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
          />
          <div className='mfoot'>
            <div className='sp' />
            <button className='mbtn ghost' onClick={() => setCreating(false)}>取消</button>
            <button className='mbtn' onClick={save}>保存</button>
          </div>
        </section>
      ) : null}

      {props.skills.length === 0 ? (
        <div className='vempty'>还没有技能。完成一次多步任务后,系统会自动把做法沉淀成技能。</div>
      ) : (
        <div className='mlist'>
          {props.skills.map((s) => (
            <section className={'mcard skill' + (s.enabled ? '' : ' off')} key={s.id}>
              <div className='skhead'>
                <div className='skname'>{s.name}</div>
                {s.auto ? <span className='skbadge auto'>自动生成</span> : null}
                {s.source === 'market' ? <span className='skbadge market'>来自市场</span> : null}
                {s.enabled ? null : <span className='skbadge off'>已禁用</span>}
                <span className='skhit'>命中 {s.hitCount} 次</span>
              </div>

              {s.description ? <div className='skdesc'>{s.description}</div> : null}

              <div className='sktags'>
                {s.tools.map((t) => <span className='sktag tool' key={'t' + t}>{t}</span>)}
                {s.tags.filter((t) => !t.startsWith('tools:')).map((t) => (
                  <span className='sktag' key={'g' + t}>{t}</span>
                ))}
                {query.trim() && s.percent !== undefined ? (
                  <span className='skscore'>相关度 {s.percent}%</span>
                ) : null}
              </div>

              {editing === s.id ? (
                <>
                  <input
                    className='minput full mt'
                    value={draft.name}
                    onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  />
                  <input
                    className='minput full mt'
                    value={draft.description}
                    onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                  />
                  <textarea
                    className='mtextarea mt'
                    value={draft.body}
                    onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
                  />
                  <div className='mfoot'>
                    <div className='sp' />
                    <button className='mbtn ghost' onClick={() => setEditing(null)}>取消</button>
                    <button className='mbtn' onClick={save}><IconOk size={12} />保存</button>
                  </div>
                </>
              ) : (
                <>
                  <pre className='skbody'>{s.body}</pre>
                  <div className='skfoot'>
                    <button
                      className='skbtn'
                      onClick={() => props.onSave({ id: s.id, name: s.name, description: s.description, body: s.body, enabled: !s.enabled })}
                    >
                      {s.enabled ? '禁用' : '启用'}
                    </button>
                    <button className='skbtn' onClick={() => { setCreating(false); setEditing(s.id); }}>编辑</button>
                    <button className='skbtn danger' onClick={() => props.onDelete(s.id)}>删除</button>
                    <div className='sp' />
                    <span className='skpath'>{s.path}</span>
                  </div>
                </>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
