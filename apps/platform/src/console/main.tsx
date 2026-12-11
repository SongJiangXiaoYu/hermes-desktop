import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// 令牌与字体直接复用仓库里 packages/ui 的那两份 —— 不复制。
// 复制一份就是第二份真源:改了一边另一边不生效,界面会静默显示成旧样式。
// 路径走 vite alias(vite.config.ts 里的 @hermes/ui-tokens / @hermes/ui-fonts)。
import '@hermes/ui-tokens';
import '@hermes/ui-fonts';
import './styles/console.css';
import { App } from './App.js';
import { applyTheme, storedTheme } from './theme.js';

applyTheme(storedTheme());

const host = document.getElementById('root');
if (!host) throw new Error('控制台挂载点 #root 不存在');

createRoot(host).render(
  <StrictMode>
    <App />
  </StrictMode>
);
