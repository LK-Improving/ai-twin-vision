import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

/** 依赖保持外部包，避免把 acorn 或共享类型打进计算包。 */
function isExternal(id: string): boolean {
  return (
    id === 'acorn' ||
    id.startsWith('acorn/') ||
    id.startsWith('@dt/') ||
    id.includes('node_modules/acorn') ||
    id.includes('packages/shared-types') ||
    id.includes('packages\\shared-types')
  );
}

export default defineConfig({
  experimental: {
    renderBuiltUrl(filename, { hostType, hostId }) {
      // 保留相对路径字面量，消费端 Vite 可识别并重新打包 Worker。
      if (
        hostType === 'js' &&
        hostId === 'index.js' &&
        /^assets\/[^/]+\.worker-[^/]+\.js$/.test(filename)
      ) {
        return `./${filename}`;
      }
    },
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'index.js',
      name: 'dt-data-processor',
    },
    rollupOptions: { external: isExternal },
    sourcemap: true,
    minify: false,
    emptyOutDir: true,
  },
});
