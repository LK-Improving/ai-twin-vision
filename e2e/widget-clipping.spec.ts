import { test, expect } from '@playwright/test';
import path from 'node:path';

test.use({ storageState: { cookies: [], origins: [] } });

// 独立挂载真实组件，避免依赖登录、数据库和三维资源。
for (const mode of ['editor', 'preview'] as const) {
  test(`面板子节点在 ${mode} 模式及不同缩放下不裁切`, async ({ page }) => {
    await page.goto('/');
    const widgetsPath = `/@fs/${path.resolve('packages/widgets/src/index.ts').replace(/\\/g, '/')}`;
    await page.evaluate(
      async ({ modulePath, mode }) => {
        // Vite 在浏览器中解析此 URL；不要让 Node 侧的 TypeScript 解析其缓存路径。
        const vuePath = '/node_modules/.vite/deps/vue.js';
        const vue = await import(/* @vite-ignore */ vuePath);
        const { WidgetRenderer } = await import(/* @vite-ignore */ modulePath);
        document.body.innerHTML = '<div id="fixture"></div>';
        document.head.insertAdjacentHTML(
          'beforeend',
          '<style>*{box-sizing:border-box} .fixture {position:relative;transform-origin:0 0} .fixture .dt-panel {animation:none}</style>',
        );
        const children = [0, 1, 2].map((i) => ({
          id: `metric-${i}`,
          type: 'METRIC_CARD',
          name: `指标${i}`,
          rect: { x: 12, y: 40 + i * 68, width: 396, height: 60 },
          props: { title: `指标${i}`, value: i, compact: true },
        }));
        const node = {
          id: 'panel',
          type: 'PANEL',
          name: '监控',
          rect: { x: 0, y: 0, width: 420, height: 238 },
          props: { title: '重点指标实时监控', glow: false, headerTabs: ['粉尘数据', '安全数据'] },
          children: [
            ...children,
            {
              id: 'header-overlap',
              type: 'METRIC_CARD',
              name: '标题重叠子节点',
              rect: { x: 0, y: 0, width: 420, height: 34 },
              props: { title: '重叠', value: 0, compact: true },
            },
            {
              id: 'nested-panel',
              type: 'PANEL',
              name: '嵌套面板',
              rect: { x: 12, y: 40, width: 396, height: 60 },
              props: { title: '嵌套', glow: false, headerTabs: ['子标签一', '子标签二'] },
            },
          ],
        };
        vue
          .createApp({
            render: () =>
              vue.h('div', { class: 'fixture', style: { width: '420px', height: '238px' } }, [
                vue.h(WidgetRenderer, {
                  node,
                  fill: mode === 'editor',
                  runtime: mode === 'preview',
                }),
              ]),
          })
          .mount('#fixture');
      },
      { modulePath: widgetsPath, mode },
    );
    const panel = page.locator('.dt-panel').first();
    const cards = page.locator('.dt-metric');
    await expect(cards).toHaveCount(4);
    await page.getByRole('button', { name: '安全数据' }).click();
    await expect(page.getByRole('button', { name: '安全数据' })).toHaveClass(/active/);
    await page.getByRole('button', { name: '子标签二' }).click({ timeout: 5000 });
    await expect(page.getByRole('button', { name: '子标签二' })).toHaveClass(/active/);
    for (const scale of [1, 0.55, 1.4]) {
      await page.locator('.fixture').evaluate((el, s) => {
        (el as HTMLElement).style.transform = `scale(${s})`;
      }, scale);
      const bounds = await panel.boundingBox();
      const last = await cards.nth(2).boundingBox();
      expect(bounds).not.toBeNull();
      expect(last).not.toBeNull();
      expect(last!.y + last!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height);
      expect(last!.x + last!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
      // 面板边框占 1px，子节点的定位原点位于边框内侧。
      expect(last!.y - bounds!.y).toBeCloseTo(177 * scale, 0);
    }
  });
}
