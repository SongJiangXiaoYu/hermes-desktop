import { useState } from 'react';
import { IconChevron, IconGateway, IconOk, IconShield } from './Icons.js';

export interface GatewayFieldRow {
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  required: boolean;
  hint: string;
}

export interface GatewayPlatformRow {
  id: string;
  label: string;
  desc: string;
  /** 还在开发中的部分(要用户去申请 / 需要公网地址) */
  devNote?: string;
  /** 是否支持从外面发消息进来 */
  inbound: boolean;
  /** 改完要不要重启 */
  needsRestart: boolean;
  configured: boolean;
  /** 已经填了哪些字段(只列键名) */
  filled: string[];
  fields: GatewayFieldRow[];
}

export interface GatewayConfigRow {
  remoteApproval: boolean;
  allowlist: string[];
}

export interface GatewaySessionRow {
  chatKey: string;
  sessionId: string;
  platform: string;
  chatId: string;
  updatedAt: number;
}

const draftKey = (platformId: string, fieldKey: string): string => platformId + '.' + fieldKey;

export function GatewayView(props: {
  platforms: GatewayPlatformRow[];
  config: GatewayConfigRow;
  sessions: GatewaySessionRow[];
  /** 保存某个平台的字段;clear 里的字段会被清空。返回 false 表示没存上 */
  onSavePlatform: (platformId: string, fields: Record<string, string>, clear: string[]) => Promise<boolean> | boolean;
  onRemovePlatform: (platformId: string) => void;
  onSaveConfig: (cfg: { remoteApproval: boolean; allowlist: string[] }) => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [allowText, setAllowText] = useState(props.config.allowlist.join(', '));
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // 远程审批开关的乐观值:面板每 5 秒轮询一次,直接绑服务端状态会把刚点的勾弹回
  const [approvalPending, setApprovalPending] = useState<boolean | null>(null);
  const setError = (id: string, msg: string): void =>
    setErrors((e) => ({ ...e, [id]: msg }));
  const [saved, setSaved] = useState<string | null>(null);

  const savePlatform = async (p: GatewayPlatformRow): Promise<void> => {
    // 只发非空的字段:空串代表"这一项不动",避免误清掉已存的密钥
    const fields: Record<string, string> = {};
    for (const f of p.fields) {
      const v = (drafts[draftKey(p.id, f.key)] ?? '').trim();
      if (v) fields[f.key] = v;
    }
    if (!Object.keys(fields).length) return;
    setBusy(p.id);
    setError(p.id, '');
    const ok = await props.onSavePlatform(p.id, fields, []);
    setBusy(null);
    if (ok === false) {
      // 没存上:草稿要留着,否则用户输入的密钥直接丢了
      setError(p.id, '保存失败,内容已保留,请重试');
      return;
    }
    setDrafts((d) => {
      const next = { ...d };
      for (const f of p.fields) delete next[draftKey(p.id, f.key)];
      return next;
    });
    setSaved(p.id);
    setTimeout(() => setSaved((s) => (s === p.id ? null : s)), 1800);
  };

  const clearField = async (p: GatewayPlatformRow, key: string): Promise<void> => {
    await props.onSavePlatform(p.id, {}, [key]);
    setDrafts((d) => {
      const next = { ...d };
      delete next[draftKey(p.id, key)];
      return next;
    });
  };

  const removePlatform = (p: GatewayPlatformRow): void => {
    setBusy(p.id);
    props.onRemovePlatform(p.id);
    setBusy(null);
  };

  const saveConfig = (): void => {
    const allowlist = allowText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    props.onSaveConfig({ remoteApproval: props.config.remoteApproval, allowlist });
  };

  return (
    <div className='view memory'>
      <div className='vhead'>
        <div className='vtitle'>网关</div>
        <div className='vsub'>
          在外面也能指挥智能体:同一个 chat 始终接同一个会话,桌面端打开时接着往下聊。
        </div>

        <div className='devnote'>
          <span className='devtag'>正在开发中~</span>
          <span>
            平台插件位还没做 —— 现在接一个新平台要改代码(网关里这 7 个是写死的)。
          </span>
        </div>
      </div>

      {props.platforms.length === 0 ? (
        <div className='vempty'>网关平台清单还没拿到,确认 Core 已启动。</div>
      ) : (
        props.platforms.map((p) => {
          const isOpen = open[p.id] ?? false;
          return (
            <section className='mcard' key={p.id}>
              <h4>
                <IconGateway size={13} />
                <span>{p.label}</span>
                <span className={'skbadge ' + (p.configured ? 'ok' : 'off')}>
                  {p.configured ? '已配置' : '未配置'}
                </span>
                {!p.inbound ? <span className='skbadge off'>仅发送</span> : null}
                <button
                  className={'gwfold' + (isOpen ? ' open' : '')}
                  onClick={() => setOpen((o) => ({ ...o, [p.id]: !isOpen }))}
                >
                  <IconChevron size={12} />
                  {isOpen ? '收起' : '配置'}
                </button>
              </h4>

              <div className='phint'>{p.desc}</div>

              {p.devNote ? (
                <div className='devnote'>
                  <span className='devtag'>正在开发中~</span>
                  <span>{p.devNote.replace(/^正在开发中~ —— /, '')}</span>
                </div>
              ) : null}

              {isOpen ? (
                <div className='gwrow'>
                  {p.fields.map((f) => {
                    const dk = draftKey(p.id, f.key);
                    const isFilled = p.filled.includes(f.key);
                    return (
                      <div className='gwfield' key={f.key}>
                        <div className='flabel'>
                          <span>{f.label}</span>
                          {f.required ? <span className='req'>必填</span> : null}
                          {isFilled ? (
                            <>
                              <span className='filled'>已填</span>
                              <button
                                className='clr'
                                title={'清掉' + f.label}
                                onClick={() => clearField(p, f.key)}
                              >
                                清除
                              </button>
                            </>
                          ) : null}
                        </div>
                        <input
                          className='minput full'
                          type={f.secret ? 'password' : 'text'}
                          autoComplete='off'
                          spellCheck={false}
                          value={drafts[dk] ?? ''}
                          placeholder={isFilled ? '已保存,留空表示不改动' : (f.placeholder || f.label)}
                          onChange={(e) => setDrafts((d) => ({ ...d, [dk]: e.target.value }))}
                        />
                        {f.hint ? <div className='fhint'>{f.hint}</div> : null}
                      </div>
                    );
                  })}

                  {errors[p.id] ? (
                    <div className='perr'>{errors[p.id]}</div>
                  ) : null}
                  <div className='mfoot'>
                    <span className='mwarn-hint'>
                      {p.needsRestart ? '改完要重启应用才生效' : '密钥用 DPAPI 加密存本机,不走环境变量'}
                    </span>
                    <div className='sp' />
                    {saved === p.id ? (
                      <span className='gwok'><IconOk size={12} />已保存</span>
                    ) : null}
                    {p.configured ? (
                      <button
                        className='skbtn danger'
                        disabled={busy === p.id}
                        onClick={() => removePlatform(p)}
                      >
                        移除通道
                      </button>
                    ) : null}
                    <button
                      className='mbtn'
                      disabled={busy === p.id}
                      onClick={() => savePlatform(p)}
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : null}
            </section>
          );
        })
      )}

      <section className='mcard'>
        <h4><IconShield size={13} />远程审批</h4>
        <div className='gwline'>
          <label className='gwcheck'>
            <input
              type='checkbox'
              checked={approvalPending ?? props.config.remoteApproval}
              onChange={(e) => {
                const next = e.target.checked;
                setApprovalPending(next);
                props.onSaveConfig({
                  remoteApproval: next,
                  allowlist: props.config.allowlist
                });
              }}
            />
            <span>允许在网关侧批准 ask 档操作</span>
          </label>
        </div>
        <div className='phint'>
          默认关闭。危险操作任何情况下都要在桌面端逐次确认,网关侧不提供批准入口。
        </div>
        <input
          className='minput full mt'
          value={allowText}
          placeholder='允许批准的平台用户 id,逗号分隔'
          onChange={(e) => setAllowText(e.target.value)}
        />
        <div className='mfoot'>
          <span className='mwarn-hint'>只有名单内的 user id 的批准有效</span>
          <div className='sp' />
          <button className='mbtn' onClick={saveConfig}>保存</button>
        </div>
      </section>

      <section className='mcard'>
        <h4>已映射会话<span className='n'>{props.sessions.length}</span></h4>
        {props.sessions.length === 0 ? (
          <div className='empty'>还没有网关会话。收到第一条消息后会自动建一个。</div>
        ) : (
          props.sessions.map((s) => (
            <div className='kv' key={s.chatKey}>
              <span>{s.platform} · {s.chatId}</span>
              <b>{s.sessionId.slice(0, 8)}</b>
            </div>
          ))
        )}
      </section>
    </div>
  );
}
