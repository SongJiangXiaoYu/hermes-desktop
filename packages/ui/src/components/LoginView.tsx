import { useState } from 'react';
import appIcon from '../assets/icon/icon-128.png';
import { APP_NAME } from '@hermes/shared';
import { IconShield, IconUser } from './Icons.js';

/**
 * 本地账户登录 / 注册门(显示在个人中心里)。
 *
 * - 未注册 → 注册表单(显示名 + 口令),注册完自动登录
 * - 已注册未登录 → 登录表单
 * - 已登录 → 不显示本组件,直接进个人中心编辑页
 *
 * 口令仅在本地校验(scrypt 加盐),不上传、不进日志。
 */
export function LoginView(props: {
  mode: 'login' | 'register';
  userName: string;
  avatarUrl?: string | null;
  onLogin: (password: string) => Promise<{ ok: boolean; error?: string }>;
  onRegister: (userName: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  onSwitchMode?: () => void;
}) {
  const [name, setName] = useState(props.userName || '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isRegister = props.mode === 'register';

  const submit = async (): Promise<void> => {
    if (!password) return;
    setError('');
    if (isRegister) {
      if (!name.trim()) { setError('请填写显示名'); return; }
      if (password.length < 6) { setError('口令至少 6 位'); return; }
      if (password !== confirm) { setError('两次口令不一致'); return; }
    }
    setBusy(true);
    try {
      const r = isRegister
        ? await props.onRegister(name.trim(), password)
        : await props.onLogin(password);
      if (!r.ok) setError(r.error ?? '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className='profile-auth'>
      <div className='profile-auth-card'>
        <img className='login-logo' src={appIcon} alt='' />
        <div className='login-title'>{isRegister ? '创建本地账户' : '欢迎回来'}</div>
        <div className='login-sub'>
          {isRegister
            ? '设置一个本地账户，保护你的个人中心。信息只存在这台电脑。'
            : '输入本地账户口令以查看个人信息'}
        </div>

        {props.avatarUrl && !isRegister ? (
          <div className='login-user'>
            <span className='login-avatar' style={{ backgroundImage: `url(${props.avatarUrl})` }} />
            <span>{props.userName || '本地用户'}</span>
          </div>
        ) : null}

        {isRegister ? (
          <input
            className='login-input'
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder='显示名（怎么称呼你）'
            autoComplete='nickname'
          />
        ) : null}
        <input
          className='login-input'
          type='password'
          autoFocus={!isRegister}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
          placeholder={isRegister ? '设置口令（至少 6 位）' : '账户口令'}
          autoComplete={isRegister ? 'new-password' : 'current-password'}
        />
        {isRegister ? (
          <input
            className='login-input'
            type='password'
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
            placeholder='再输一次口令'
            autoComplete='new-password'
          />
        ) : null}

        {error ? <div className='login-error' role='alert'>{error}</div> : null}

        <button className='login-btn' disabled={busy || !password || (isRegister && !name.trim())} onClick={() => { void submit(); }}>
          {busy ? '请稍候…' : isRegister ? '创建账户' : '登录'}
        </button>

        {props.onSwitchMode ? (
          <button className='login-switch' onClick={props.onSwitchMode}>
            {isRegister ? '已经有账户？去登录' : '还没有账户？注册一个'}
          </button>
        ) : null}

        <div className='login-hint'><IconShield size={13} /> 口令仅在本机校验，不会上传到任何服务器</div>
      </div>
    </div>
  );
}
