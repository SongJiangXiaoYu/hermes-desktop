/**
 * CSS 模块的Ambient 声明。
 *
 * 控制台直接 import 仓库里 packages/ui 的 tokens.css 与 fonts.css ——
 * 复用同一份设计令牌,不复制。TS 需要知道「.css 是个模块」才不报错。
 */
declare module '*.css';

// vite alias 指向的两个 CSS(Tokens 的 CSS 走别名,相对 url() 由 vite 按文件真实位置解析)
declare module '@hermes/ui-tokens';
declare module '@hermes/ui-fonts';
