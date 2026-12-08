import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

function isExternal(id: string): boolean {
  return (
    id === 'vue' ||
    id.startsWith('vue/') ||
    id === 'echarts' ||
    id.startsWith('echarts/') ||
    id.startsWith('@dt/') ||
    id.includes('node_modules/vue') ||
    id.includes('node_modules/echarts') ||
    id.includes('packages/shared-types') ||
    id.includes('packages\\shared-types')
  );
}

export default defineConfig({
  plugins: [vue()],
  build: {
    lib: {
      entry: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'index.js',
      name: 'dt-widgets',
    },
    rollupOptions: { external: isExternal },
    sourcemap: true,
    minify: false,
    emptyOutDir: true,
  },
});
