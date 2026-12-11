import type { JSX, ReactNode } from 'react';
import {
  IconChat, IconSkill, IconMemory, IconClock, IconGateway
} from './Icons.js';

export type ViewKey =
  | 'chat' | 'skills' | 'memory' | 'cron' | 'gateway' | 'settings' | 'profile' | 'permission';

const ITEMS: Array<{ key: ViewKey; label: string; Icon: (p: { size?: number }) => JSX.Element }> = [
  { key: 'chat', label: '对话', Icon: IconChat },
  { key: 'skills', label: '技能', Icon: IconSkill },
  { key: 'memory', label: '记忆', Icon: IconMemory },
  { key: 'cron', label: '定时', Icon: IconClock },
  { key: 'gateway', label: '网关', Icon: IconGateway }
];

export function Rail(props: {
  active: ViewKey;
  onSelect: (k: ViewKey) => void;
  userName?: string;
  /** 用户自定义头像(data URL 或 blob URL),没有则用文字首字母 */
  avatarUrl?: string | null;
  onUser?: () => void;
  /** 折叠功能区导航(对话/技能/记忆/定时/网关),由顶栏折叠按钮控制 */
  navCollapsed?: boolean;
  /** 会话列表等插到导航下方的可滚动内容(仅对话视图传入) */
  children?: ReactNode;
}) {
  const name = (props.userName ?? '').trim();
  const initial = name ? name.slice(0, 1).toUpperCase() : '我';
  const profileActive = props.active === 'profile';
  return (
    <nav className={'rail' + (props.navCollapsed ? ' nav-collapsed' : '')}>
      <div className='rail-nav'>
        {ITEMS.map(({ key, label, Icon }) => (
          <button
            key={key}
            className={'rbtn' + (props.active === key ? ' on' : '')}
            title={label}
            aria-label={label}
            aria-current={props.active === key ? 'page' : undefined}
            onClick={() => props.onSelect(key)}
          >
            <Icon size={18} />
            <span className='rlabel'>{label}</span>
          </button>
        ))}
      </div>
      {props.children
        ? <div className='rail-body'>{props.children}</div>
        : <div className='sp' />}
      <button
        className={'avatar' + (profileActive ? ' on' : '')}
        title={name ? '个人中心 · ' + name : '个人中心'}
        aria-label={name ? '个人中心 · ' + name : '个人中心'}
        onClick={() => props.onUser?.()}
      >
        {props.avatarUrl ? (
          <span className='avatar-initial avatar-img' style={{ backgroundImage: `url(${props.avatarUrl})` }} />
        ) : (
          <span className='avatar-initial'>{initial}</span>
        )}
        <span className='rlabel'>{name || '个人中心'}</span>
      </button>
    </nav>
  );
}
