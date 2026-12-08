import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

/** Cesium / Three / OpenLayers 与工作区依赖都由应用安装，不打进内核产物。 */
function isExternal(id: string): boolean {
  return (
    /^(cesium|three|ol)(\/|$)/.test(id) ||
    id.startsWith('@dt/') ||
    id.includes('node_modules/cesium') ||
    id.includes('node_modules/three') ||
    id.includes('node_modules/ol') ||
    id.includes('packages/data-processor') ||
    id.includes('packages\\data-processor') ||
    id.includes('packages/shared-types') ||
    id.includes('packages\\shared-types')
  );
}

export default defineConfig({
  build: {
    lib: {
      entry: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'index.js',
      name: 'dt-rendering-engine',
    },
    rollupOptions: { external: isExternal },
    sourcemap: true,
    minify: false,
    emptyOutDir: true,
  },
});
