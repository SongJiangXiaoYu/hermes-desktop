import { useRef, useState } from 'react';
import { IconOk, IconShield } from './Icons.js';
import { APP_NAME, APP_VERSION } from '@hermes/shared';
import type { AppPaths, AppSettings } from './settingsModel.js';

export interface ProfileViewProps {
  settings: AppSettings;
  paths: AppPaths | null;
  /** 真实统计:会话数 / 记忆数 / 技能数 */
  stats: { sessions: number; facts: number; skills: number };
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onPickDirectory: () => Promise<string | null>;
  onOpenDataDir?: () => void;
  onOpenSettings: () => void;
  onRerunOnboarding?: () => void;
  /** 头像 blob URL(空 = 未设置) */
  avatarUrl?: string | null;
  onUploadAvatar?: (file: File) => Promise<{ ok: boolean; error?: string }>;
  onClearAvatar?: () => Promise<void>;
  /** 本地账户状态 */
  account?: { registered: boolean; loggedIn: boolean; userName: string } | null;
  onAccount?: (action: 'register' | 'login' | 'logout', fields?: { userName?: string; password?: string }) => Promise<{ ok: boolean; error?: string }>;
}

/** 个人中心:独立的账户 / 资料 / 概览页面,与「设置」分开。 */
export function ProfileView(props: ProfileViewProps) {
  const [name, setName] = useState(props.settings.userName);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const avatarInput = useRef<HTMLInputElement>(null);
  // 账户表单
  const [regName, setRegName] = useState(props.settings.userName || props.account?.userName || '');
  const [regPass, setRegPass] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [acctBusy, setAcctBusy] = useState(false);

  const pickAvatar = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await props.onUploadAvatar?.(file);
      setMsg(r?.ok
        ? { ok: true, text: '头像已更新' }
        : { ok: false, text: r?.error ?? '上传失败' });
    } finally {
      setBusy(false);
    }
  };

  const doAccount = async (action: 'register' | 'login' | 'logout'): Promise<void> => {
    setAcctBusy(true);
    setMsg(null);
    try {
      const fields = action === 'register'
        ? { userName: regName.trim(), password: regPass }
        : action === 'login' ? { password: loginPass } : {};
      const r = await props.onAccount?.(action, fields);
      if (r?.ok) {
        setMsg({ ok: true, text: action === 'register' ? '本地账户已创建' : action === 'login' ? '登录成功' : '已退出登录' });
        setRegPass(''); setLoginPass('');
        if (action === 'register' || action === 'login') setName(regName.trim() || props.settings.userName);
      } else {
        setMsg({ ok: false, text: r?.error ?? '操作失败' });
      }
    } finally {
      setAcctBusy(false);
    }
  };

  const saveName = async (): Promise<void> => {
    setBusy(true);
    setMsg(null);
    try {
      await props.onSaveSettings({ userName: name.trim() });
      setMsg({ ok: true, text: '已保存' });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const pickDir = async (): Promise<void> => {
    const path = await props.onPickDirectory();
    if (!path) return;
    setBusy(true);
    setMsg(null);
    try {
      await props.onSaveSettings({ workspaceRoot: path });
      setMsg({ ok: true, text: '工作目录已更新' });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const displayName = (props.account?.userName || props.settings.userName).trim() || '未设置显示名';
  const initial = (displayName[0] === '未' ? '我' : displayName[0] || '我').toUpperCase();

  return (
    <div className='view profile'>
      <div className='vhead'>
        <div className='vtitle'>个人中心</div>
        <div className='vsub'>账户、资料与本地数据概览。这里和「设置」是分开的两个入口。</div>
      </div>

      <section className='mcard'>
        <div className='profile-hero'>
          <button
            className='profile-avatar avatar-editable'
            title='点击更换头像'
            aria-label='更换头像'
            onClick={() => avatarInput.current?.click()}
          >
            {props.avatarUrl
              ? <span className='avatar-fill' style={{ backgroundImage: `url(${props.avatarUrl})` }} />
              : initial}
            <span className='avatar-cam'>＋</span>
          </button>
          <input
            ref={avatarInput}
            type='file'
            accept='image/png,image/jpeg,image/webp'
            hidden
            onChange={(e) => { void pickAvatar(e.target.files?.[0]); e.target.value = ''; }}
          />
          <div className='profile-meta'>
            <div className='profile-name'>{displayName}</div>
            <div className='profile-sub'>本地账户 · 数据仅保存在此电脑，无云端同步</div>
          </div>
          <div className='hero-actions'>
            {props.avatarUrl ? (
              <button className='skbtn' title='恢复默认头像' onClick={() => { void props.onClearAvatar?.(); }}>默认头像</button>
            ) : null}
            <button className='skbtn' onClick={props.onOpenSettings}>打开设置</button>
            {props.account?.registered && props.account.loggedIn ? (
              <button
                className='skbtn'
                title='退出本地账户'
                onClick={() => {
                  if (window.confirm('确定退出登录吗？下次进入个人中心需要重新输入口令。')) {
                    void doAccount('logout');
                  }
                }}
              >
                退出登录
              </button>
            ) : null}
          </div>
        </div>

        <div className='flabel mt8'>显示名</div>
        <div className='ob-pathrow'>
          <input
            className='minput'
            maxLength={40}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { void saveName(); } }}
            placeholder='怎么称呼你'
          />
          <button className='skbtn' disabled={busy} onClick={() => { void saveName(); }}>保存</button>
        </div>
        <div className='phint'>用于头像、问候与界面称呼，仅保存在本机。</div>

        <div className='flabel mt8'>工作目录</div>
        <div className='ob-pathrow'>
          <input className='minput' value={props.paths?.workspaceRoot ?? props.settings.workspaceRoot ?? ''} readOnly spellCheck={false} />
          <button className='skbtn' disabled={busy} onClick={() => { void pickDir(); }}>更改</button>
        </div>
        <div className='phint'>Agent 只能读写这个目录；更改后立即生效。</div>

        {msg ? <div className={'sigline ' + (msg.ok ? 'ok' : 'bad')}>{msg.text}</div> : null}
      </section>

      <section className='mcard'>
        <h4>本地数据概览</h4>
        <div className='stats-row'>
          <div className='stat'>
            <div className='stat-num'>{props.stats.sessions}</div>
            <div className='stat-label'>会话</div>
          </div>
          <div className='stat'>
            <div className='stat-num'>{props.stats.facts}</div>
            <div className='stat-label'>记忆</div>
          </div>
          <div className='stat'>
            <div className='stat-num'>{props.stats.skills}</div>
            <div className='stat-label'>技能</div>
          </div>
        </div>
        <div className='kv mt8'>
          <span>数据目录</span>
          <b className='mono-path'>{props.paths?.dataDir ?? '—'}</b>
        </div>
        <div className='mfoot'>
          <span className='mwarn-hint'>可导出 / 清理数据</span>
          <div className='sp' />
          <button className='skbtn' onClick={props.onOpenDataDir}>打开数据目录</button>
        </div>
      </section>

      <section className='mcard'>
        <h4><IconShield size={14} /> 本地账户</h4>
        <div className='kv'><span>账户类型</span><b>本地账户</b></div>
        <div className='kv'>
          <span>登录状态</span>
          <b className={props.account?.loggedIn ? 'acct-on' : 'acct-off'}>
            {props.account?.registered
              ? (props.account.loggedIn ? '已登录' : '未登录')
              : '未注册（无需登录）'}
          </b>
        </div>
        <div className='kv'><span>安全模式</span><b>{props.settings.safeMode ? '已开启' : '已关闭'}</b></div>
        <div className='kv'><span>权限角色</span><b>{roleLabel(props.settings.permissionRole)}</b></div>
        <div className='kv'><span>应用版本</span><b className='mono-path'>{APP_NAME} v{APP_VERSION}</b></div>

        {/* 注册:还没建本地账户时 */}
        {props.account && !props.account.registered ? (
          <div className='acct-box'>
            <div className='phint'>设置显示名与口令后，每次启动需登录。口令用 scrypt 加盐保存在本机，不上传。</div>
            <input className='minput' value={regName} onChange={(e) => setRegName(e.target.value)} placeholder='显示名' maxLength={40} />
            <input className='minput' type='password' value={regPass} onChange={(e) => setRegPass(e.target.value)} placeholder='设置口令（至少 6 位）' />
            <button className='skbtn primary' disabled={acctBusy || !regName.trim() || regPass.length < 6} onClick={() => { void doAccount('register'); }}>
              创建本地账户
            </button>
          </div>
        ) : null}

        {/* 登录:已注册但当前未登录 */}
        {props.account?.registered && !props.account.loggedIn ? (
          <div className='acct-box'>
            <div className='phint'>账户 {props.account.userName || displayName}，请输入口令登录。</div>
            <input className='minput' type='password' value={loginPass} onChange={(e) => setLoginPass(e.target.value)} placeholder='账户口令' onKeyDown={(e) => { if (e.key === 'Enter') void doAccount('login'); }} />
            <button className='skbtn primary' disabled={acctBusy || !loginPass} onClick={() => { void doAccount('login'); }}>登录</button>
          </div>
        ) : null}

        {/* 已登录:可退出 */}
        {props.account?.registered && props.account.loggedIn ? (
          <div className='mfoot'>
            <span className='mwarn-hint'>本地账户仅保护本机应用访问，不加密数据文件</span>
            <div className='sp' />
            <button className='skbtn' disabled={acctBusy} onClick={() => { void doAccount('logout'); }}>退出登录</button>
          </div>
        ) : null}

        {props.onRerunOnboarding ? (
          <div className='mfoot'>
            <span className='mwarn-hint'>重新走一遍初始化向导不会清空已有数据</span>
            <div className='sp' />
            <button className='skbtn' onClick={props.onRerunOnboarding}>重新初始化</button>
          </div>
        ) : null}
      </section>

      <div className='vfoot'>
        <IconOk size={13} />
        <span>没有账号体系：你的资料与数据都在本机，卸载时按「设置 → 数据」里的策略决定去留。</span>
      </div>
    </div>
  );
}

function roleLabel(role: string): string {
  return role === 'careful' ? '安全优先' : role === 'developer' ? '完全允许' : '标准助手';
}
