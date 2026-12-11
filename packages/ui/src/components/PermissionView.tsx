import { useState } from 'react';
import { IconOk, IconShield, IconWarn } from './Icons.js';
import {
  TIER_LABELS, type AppSettings, type ToolRow
} from './settingsModel.js';

const DISCLAIMER = `选择「始终授权」后，Agent 在需要确认的操作上会自动放行，不再逐次询问。这包括读写工作区文件、执行普通命令、访问网络等。危险命令（删除、系统级写入）仍会强制确认。

请确认你信任当前的工作目录与 Agent 的行为，并对它可能产生的后果负责。`;

export interface PermissionViewProps {
  settings: AppSettings | null;
  tools: ToolRow[];
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onToggleTool: (name: string, enabled: boolean) => Promise<void>;
  tierDescriptions: Array<{ tier: string; label: string; behavior: string }>;
}

/** 权限管理:权限级别(每次确认/始终授权)、权限范围、工具可见性与可配置项。 */
export function PermissionView(props: PermissionViewProps) {
  const s = props.settings;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [allowDraft, setAllowDraft] = useState((s?.dangerousAllowlist ?? []).join(', '));
  const [toolPending, setToolPending] = useState<Record<string, boolean>>({});
  const [disclaimerOpen, setDisclaimerOpen] = useState(false);

  const safeMode = s?.safeMode ?? true;

  const applySafeMode = async (next: boolean): Promise<void> => {
    setBusy(true);
    setMsg(null);
    try {
      await props.onSaveSettings({
        safeMode: next,
        permissionRole: next ? 'standard' : 'developer'
      });
      setMsg({ ok: true, text: next ? '已切换为「每次确认」' : '已切换为「始终授权」' });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const pickSafeMode = (next: boolean): void => {
    if (next === safeMode) return;
    // 切到「始终授权」先弹免责声明
    if (!next) {
      setDisclaimerOpen(true);
      return;
    }
    void applySafeMode(next);
  };

  const confirmDisclaimer = async (): Promise<void> => {
    setDisclaimerOpen(false);
    await applySafeMode(false);
  };

  const saveAllow = async (): Promise<void> => {
    const list = allowDraft.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    setBusy(true);
    setMsg(null);
    try {
      await props.onSaveSettings({ dangerousAllowlist: list });
      setMsg({ ok: true, text: '预授权命令已更新' });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className='view permission'>
      <div className='vhead'>
        <div className='vtitle'>权限</div>
        <div className='vsub'>选择权限级别；危险操作永远逐次确认，级别决定的是默认有多松。</div>
      </div>

      {/* 权限级别 */}
      <section className='mcard'>
        <h4>权限级别</h4>
        <div className='perm-toggle'>
          <button
            className={'perm-opt' + (safeMode ? ' on' : '')}
            onClick={() => pickSafeMode(true)}
          >
            <IconShield size={14} />
            <span>每次确认</span>
          </button>
          <button
            className={'perm-opt' + (!safeMode ? ' on' : '')}
            onClick={() => pickSafeMode(false)}
          >
            <IconShield size={14} />
            <span>始终授权</span>
          </button>
        </div>
        <div className='phint mt8'>
          「每次确认」读写文件、执行命令前都问一句；「始终授权」自动放行，但危险命令仍强制确认。切换「始终授权」会先弹免责声明。
        </div>
      </section>

      {/* 权限范围 */}
      <section className='mcard'>
        <h4>权限范围</h4>
        <div className='kv'>
          <span>当前级别</span>
          <b>{safeMode ? '每次确认' : '始终授权'}</b>
        </div>
        <div className='kv'>
          <span>工作目录</span>
          <b className='mono-path'>{s?.workspaceRoot ? s.workspaceRoot : '用户主目录'}</b>
        </div>
        <div className='phint mt8'>
          三档规则：<b>安全</b> 自动执行 · <b>需确认</b> 弹窗等待 · <b>危险</b> 确认并强警告。
        </div>
        <div className='tierlist'>
          {props.tierDescriptions.map((t) => (
            <div className='kv' key={t.tier}>
              <span className={'tierchip ' + t.tier}>{t.label}</span>
              <b>{t.behavior}</b>
            </div>
          ))}
        </div>
      </section>

      {/* 工具可见性 */}
      <section className='mcard'>
        <h4>工具可见性<span className='n'>{props.tools.length}</span></h4>
        <div className='phint'>关掉的工具不会出现在给模型的工具清单里，模型也就无从调用。</div>
        {props.tools.length === 0 ? (
          <div className='empty'>工具清单还没拿到，确认 Core 已启动。</div>
        ) : (
          <div className='mlist'>
            {props.tools.map((t) => (
              <label className='gwcheck toolrow' key={t.name}>
                <input
                  type='checkbox'
                  checked={toolPending[t.name] ?? t.enabled}
                  onChange={(e) => {
                    setToolPending((p) => ({ ...p, [t.name]: e.target.checked }));
                    void props.onToggleTool(t.name, e.target.checked);
                  }}
                />
                <span className='toolname'>{t.name}</span>
                <span className='tooltier'>{TIER_LABELS[t.tier] ?? t.tier}</span>
                <span className='tooldesc'>{t.description}</span>
              </label>
            ))}
          </div>
        )}
      </section>

      {/* 可配置项 */}
      <section className='mcard'>
        <h4>危险命令预授权</h4>
        <div className='phint'>命中这些命令仍会逐次确认，只是提前放行、少问一次；写操作都会留痕。</div>
        <input
          className='minput full'
          value={allowDraft}
          placeholder='例如 npm install, git status（逗号分隔）'
          onChange={(e) => setAllowDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { void saveAllow(); } }}
        />
        <div className='mfoot'>
          <div className='sp' />
          <button className='skbtn' disabled={busy} onClick={() => { void saveAllow(); }}>保存</button>
        </div>
      </section>

      {msg ? <div className={'sigline ' + (msg.ok ? 'ok' : 'bad')}><IconOk size={13} />{msg.text}</div> : null}
      <div className='vfoot'><IconWarn size={13} /><span>权限规则在内核层强制，界面只是把同样的规则呈现出来并允许配置。</span></div>

      {/* 免责声明弹窗 */}
      {disclaimerOpen ? (
        <div className='modal-overlay' role='dialog' aria-modal='true'>
          <div className='modal'>
            <div className='modal-title'>开启「始终授权」</div>
            <div className='modal-body'>{DISCLAIMER}</div>
            <div className='modal-actions'>
              <button className='skbtn' disabled={busy} onClick={() => setDisclaimerOpen(false)}>取消</button>
              <button className='mbtn danger' disabled={busy} onClick={() => { void confirmDisclaimer(); }}>
                {busy ? '正在切换…' : '我已知晓，确认开启'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
