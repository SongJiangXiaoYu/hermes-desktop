import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname, '../../packages/ui'),
  plugins: [react()],
  base: './',
  server: { port: 5273, strictPort: true },
  resolve: {
    alias: {
      '@hermes/shared': resolve(import.meta.dirname, '../../packages/shared/src'),
      // 界面只引**纯文案**那个子路径:整个 router-core 带着 node:crypto,
      // 引到渲染进程里会直接构建失败。
      '@hermes/router-core/error-codes': resolve(
        import.meta.dirname,
        '../../packages/router-core/src/error-codes.ts'
      )
    }
  },
  build: {
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: false
  }
});