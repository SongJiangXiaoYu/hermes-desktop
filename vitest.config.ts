import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@hermes/core/providers/openai': resolve(import.meta.dirname, 'packages/core/src/providers/openai.ts'),
      '@hermes/core/providers/yueya': resolve(import.meta.dirname, 'packages/core/src/providers/yueya.ts'),
      '@hermes/core': resolve(import.meta.dirname, 'packages/core/src'),
      '@hermes/shared': resolve(import.meta.dirname, 'packages/shared/src'),
      '@hermes/ui': resolve(import.meta.dirname, 'packages/ui/src'),
      '@hermes/router-core/error-codes': resolve(
        import.meta.dirname,
        'packages/router-core/src/error-codes.ts'
      ),
      '@hermes/router-core': resolve(import.meta.dirname, 'packages/router-core/src'),
      '@hermes/platform-core': resolve(import.meta.dirname, 'packages/platform-core/src'),
      // 平台服务构建期用 esbuild alias 决定 '@hermes/router-keyring' 指向谁;
      // 跑测试时补上这个别名,平台进程才能在 vitest 里直接起。
      // 这里指向**平台的本地实现**(apps/platform/src/keyring-local.ts):
      //   · 路由侧那份是 apps/router/src/keyring.ts,而 apps/router/src/db.ts
      //     是按相对路径 import 它的 —— 别名指向同一个文件会让测试里的
      //     vi.mock('@hermes/router-keyring') 泄漏到 db.ts,setKeyringDb 会变 undefined。
      //   · 本地实现与路由侧同规格(四个函数都在),构建脚本在路由侧不可用时也是它兜底。
      '@hermes/router-keyring': resolve(import.meta.dirname, 'apps/platform/src/keyring-local.ts')
    }
  },
  test: {
    environment: 'node',
    setupFiles: ['tests/setup/isolate-data-dir.ts'],
    server: {
      deps: {
        // ws 的 browser 字段会被 vite 解析成浏览器版,node 端要用 CJS 主入口
        inline: ['ws']
      }
    },
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    testTimeout: 30000,
    hookTimeout: 30000
  }
});
