import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  assetsInclude: ['**/*.png'],
  resolve: {
    alias: {
      '@hermes/shared': resolve(import.meta.dirname, '../shared/src')
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: false
  }
});