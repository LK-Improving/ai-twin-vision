import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

function isExternal(id: string): boolean {
  return (
    id === 'vue' ||
    id.startsWith('vue/') ||
    id.startsWith('@codemirror/') ||
    id.includes('node_modules/vue') ||
    id.includes('node_modules/@codemirror') ||
    id.includes('node_modules\\@codemirror')
  );
}

export default defineConfig({
  plugins: [vue()],
  build: {
    lib: {
      entry: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'index.js',
      name: 'dt-code-editor',
    },
    rollupOptions: { external: isExternal },
    sourcemap: true,
    minify: false,
    emptyOutDir: true,
  },
});
