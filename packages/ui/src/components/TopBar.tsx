import { IconFile, IconSidebar, IconSearch, IconSun, IconMoon } from './Icons.js';
import appIcon from '../assets/icon/icon-128.png';
import { APP_NAME, APP_VERSION } from '@hermes/shared';
import type { ThemeName } from '../theme.js';

/**
 * 顶部栏 —— 按附图统一左右两簇:
 * 左:应用图标 + 名称 + 侧边栏切换 + 搜索;
 * 右:主题切换 + 检视栏切换。
 * 模型选择器放在对话框(输入框)里,不在顶栏。
 */
export function TopBar(props: {
  onToggleSidebar: () => void;
  sidebarOpen: boolean;
  onSearch: () => void;
  onToggleInspector: () => void;
  inspectorOpen: boolean;
  onToggleTheme: () => void;
  theme: ThemeName;
}) {
  return (
    <header className='topbar'>
      <div className='topbar-left'>
        <div className='brand'>
          <img src={appIcon} alt={APP_NAME} />
          <span className='name'>月牙<em>桥边</em> Agent</span>
          <span className='ver' title={'版本 v' + APP_VERSION}>v{APP_VERSION}</span>
        </div>
        <button
          className='iconbtn'
          onClick={props.onToggleSidebar}
          title={props.sidebarOpen ? '收起功能区' : '展开功能区'}
          aria-label='切换功能区'
          data-active={props.sidebarOpen || undefined}
        >
          <IconSidebar size={16} />
        </button>
        <button className='iconbtn' title='搜索会话' aria-label='搜索会话' onClick={props.onSearch}>
          <IconSearch size={16} />
        </button>
      </div>

      <div className='topbar-sp' />

      <div className='topbar-right'>
        <button
          className='iconbtn'
          onClick={props.onToggleTheme}
          title={props.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          aria-label='切换主题'
        >
          {props.theme === 'dark' ? <IconSun size={16} /> : <IconMoon size={16} />}
        </button>
        <button
          className='iconbtn'
          onClick={props.onToggleInspector}
          title={props.inspectorOpen ? '收起检视栏' : '展开检视栏'}
          aria-label='切换检视栏'
          data-active={props.inspectorOpen || undefined}
        >
          <IconFile size={16} />
        </button>
      </div>
    </header>
  );
}
