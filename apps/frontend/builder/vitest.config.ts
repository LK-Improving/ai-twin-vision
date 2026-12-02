import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

/**
 * 单测专用配置：仅启用 vue 插件，不复用 vite-plugin-cesium，避免 Cesium 资产复制
 * 在单测环境拖慢速度。别名需与 vite.config.ts 保持一致，否则 @/ 导入会解析失败。
 */
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@dt/shared-types': fileURLToPath(
        new URL('../../../packages/shared-types/src', import.meta.url),
      ),
      '@dt/rendering-engine': fileURLToPath(
        new URL('../../../packages/rendering-engine/src', import.meta.url),
      ),
      '@dt/layout-engine': fileURLToPath(
        new URL('../../../packages/layout-engine/src', import.meta.url),
      ),
      '@dt/data-processor': fileURLToPath(
        new URL('../../../packages/data-processor/src', import.meta.url),
      ),
      '@dt/code-editor': fileURLToPath(
        new URL('../../../packages/code-editor/src', import.meta.url),
      ),
      '@dt/widgets': fileURLToPath(new URL('../../../packages/widgets/src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
