import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';

// Atomic Audio — 纯 Three.js + TypeScript 项目，无 React 依赖
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  // base: './' 让 Vite 构建出相对路径，Electron loadFile 才能正确加载本地资源
  base: './',
  build: {
    outDir: 'dist',
    target: 'es2020',
    sourcemap: false,
    chunkSizeWarningLimit: 2048,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
