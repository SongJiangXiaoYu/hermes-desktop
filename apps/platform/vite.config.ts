import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../..');

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  resolve: {
    alias: {
      '@hermes/platform-core': resolve(repoRoot, 'packages/platform-core/src/index.ts'),
      // 令牌与字体直接复用 packages/ui 的那两份 —— 不复制。
      // 用别名而不是相对路径:控制台的目录深度变了也不至于找不到。
      '@hermes/ui-tokens': resolve(repoRoot, 'packages/ui/src/styles/tokens.css'),
      '@hermes/ui-fonts': resolve(repoRoot, 'packages/ui/src/assets/fonts/fonts.css')
    }
  },
  server: {
    port: 8790,
    strictPort: false,
    // 开发时把控制台自己的 /api 请求转给平台进程(8788)。
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: false
      }
    },
    fs: {
      // 令牌与字体都在仓库里的 packages/ui —— 允许读出去。
      allow: [repoRoot]
    }
  },
  build: {
    outDir: 'dist/console',
    emptyOutDir: true
  }
});
