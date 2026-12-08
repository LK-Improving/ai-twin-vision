import { expect, test, type Page } from '@playwright/test';
import { BizCode } from '../packages/shared-types/src/common/error-code';
import { DEFAULT_ENGINE_CONFIG } from '../packages/shared-types/src/dto/engine';

test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 1440, height: 1000 } });

type Viewport = { longitude: number; latitude: number; metersPerPixel: number };
type Probe = {
  read: () => { camera: Viewport | null; map: Viewport | null; writes: number; listeners: number };
};

async function installProbe(page: Page) {
  await page.evaluate(async () => {
    const module = performance
      .getEntriesByType('resource')
      .find(({ name }) =>
        new URL(name).pathname.endsWith('/packages/rendering-engine/src/index.ts'),
      );
    if (!module) throw new Error('未找到 Vite 加载的渲染内核');
    const { OlOverviewMap, fromOlCoordinate } = await import(module.name);

    // 只观测真实 OL View 和相机的回读值，不改动手势、投影、飞行或渲染行为。
    type Camera = {
      getOverviewView(): Viewport | null;
      setOverviewView(view: Viewport): boolean;
      onOverviewCameraChange(handler: () => void): () => void;
    };
    type MapInstance = { view: { getCenter(): number[]; getResolution(): number } };
    let camera: Camera | null = null;
    let map: MapInstance | null = null;
    let writes = 0;
    let listeners = 0;
    const connect = OlOverviewMap.prototype.connectCamera;
    OlOverviewMap.prototype.connectCamera = function (target: Camera | null) {
      map = target ? this : null;
      if (target) camera = target;
      return connect.call(
        this,
        target && {
          hasOverviewCamera: true,
          getOverviewView: () => target.getOverviewView(),
          setOverviewView: (view: Viewport) => {
            writes++;
            return target.setOverviewView(view);
          },
          onOverviewCameraChange: (handler: () => void) => {
            listeners++;
            const remove = target.onOverviewCameraChange(handler);
            return () => {
              listeners--;
              remove();
            };
          },
        },
      );
    };
    (window as unknown as { overviewProbe: Probe }).overviewProbe = {
      read: () => {
        const location = map && fromOlCoordinate(map.view.getCenter());
        return {
          camera: camera?.getOverviewView() ?? null,
          map: location && {
            ...location,
            metersPerPixel:
              map!.view.getResolution() * Math.cos((location.latitude * Math.PI) / 180),
          },
          writes,
          listeners,
        };
      },
    };
  });
}

const entries = [
  { entry: '/preview/overview-fixture', button: 'toggle-overview-btn', authenticated: true },
  { entry: '/screen/overview-fixture', button: 'toggle-overview-btn', authenticated: false },
  {
    entry: '/scenes/overview-fixture/edit',
    button: 'editor-toggle-overview-btn',
    authenticated: true,
  },
];

for (const { entry, button, authenticated } of entries) {
  test(`二维总览拖动和缩放、三维 POI 飞行、关闭重开：${entry}`, async ({ page }) => {
    if (authenticated) {
      await page.addInitScript(() => {
        localStorage.setItem('dt_access_token', 'overview-test');
        localStorage.setItem(
          'dt_profile',
          JSON.stringify({
            username: 'tester',
            roles: ['SUPER_ADMIN'],
            permissions: ['scene:edit', 'component:view'],
          }),
        );
      });
    }
    await page.addInitScript(() => {
      const batches: Array<{ ids: string[]; completed: boolean }> = [];
      Object.assign(window, { coordinateBatches: batches });
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, transfer) {
        if (message?.op === 'local-to-wgs84') {
          const batch = {
            ids: message.items.map((item: { id: string }) => item.id),
            completed: false,
          };
          batches.push(batch);
          this.addEventListener('message', function onResponse(event) {
            if (event.data.id !== message.id) return;
            batch.completed = event.data.ok && event.data.results.length === batch.ids.length;
            this.removeEventListener('message', onResponse);
          });
        }
        Reflect.apply(post, this, [message, transfer ?? []]);
      };
    });
    const config = structuredClone(DEFAULT_ENGINE_CONFIG);
    config.threejs.anchor = { longitude: 18, latitude: 68, height: 0 };
    config.cesium.enabled = true;
    config.cesium.imageryLayers = [];
    config.cesium.scene = {
      globeShow: entry.startsWith('/scenes/'),
      skyAtmosphere: false,
      skyBox: false,
      sun: false,
      moon: false,
      fxaa: false,
    };
    if (config.performance) config.performance.minFps = 0;
    config.cesium.initialView = {
      longitude: 18,
      latitude: 68,
      height: 3500,
      heading: 16,
      pitch: -62,
      roll: 0,
    };
    config.threejs.enabled = false;
    const scene = {
      id: 'overview-fixture',
      sceneId: 'overview-fixture',
      name: '二维联动验收',
      config,
      layout: { version: '1.0.0', nodes: [], events: [] },
      components: [
        {
          id: 'destination',
          sceneId: 'overview-fixture',
          componentId: 'poi-definition',
          componentType: 'POI',
          name: '目标点',
          position: { cartographic: { longitude: 18.15, latitude: 68.04, height: 450 } },
          componentConfig: { label: '目标点' },
          layerId: null,
          visible: true,
          sortOrder: 0,
        },
        ...['east', 'north'].map((direction, index) => ({
          id: `local-${direction}`,
          sceneId: 'overview-fixture',
          componentId: 'poi-definition',
          componentType: 'POI',
          name: `局部-${direction}`,
          componentConfig: { label: `局部-${direction}` },
          position: { position: { x: index === 0 ? 100 : 0, y: index === 1 ? 100 : 0, z: 0 } },
          layerId: null,
          visible: true,
          sortOrder: index + 1,
        })),
      ],
    };
    await page.route('**/socket.io/**', (route) => route.fulfill({ status: 503 }));
    await page.route('**/api/v1/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      const data = path.endsWith('/overview-fixture') ? scene : { total: 0, dataList: [] };
      return route.fulfill({ json: { code: BizCode.SUCCESS, message: 'OK', data } });
    });
    await page.goto(entry);
    await expect(page.locator('.cesium-widget canvas')).toBeVisible({ timeout: 25_000 });
    await installProbe(page);
    const read = () =>
      page.evaluate(() => (window as unknown as { overviewProbe: Probe }).overviewProbe.read());
    const toggle = page.getByTestId(button);
    await toggle.click();
    const panel = page.getByTestId('ol-overview-panel');
    const map = panel.locator('.ol-viewport');
    await expect(map).toBeVisible();
    await expect(panel.locator('[data-poi-id="local-east"]')).toBeVisible();
    await expect(panel.locator('[data-poi-id="local-north"]')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as Window & {
                coordinateBatches?: Array<{ ids: string[]; completed: boolean }>;
              }
            ).coordinateBatches,
        ),
      )
      .toContainEqual({ ids: ['local-east', 'local-north'], completed: true });
    const distance = (state: Awaited<ReturnType<typeof read>>) => {
      if (!state.map || !state.camera) return Infinity;
      return Math.hypot(
        state.map.longitude - state.camera.longitude,
        state.map.latitude - state.camera.latitude,
      );
    };
    await expect.poll(async () => distance(await read())).toBeLessThan(0.001);
    const before = await read();
    expect(before.writes).toBe(0);
    expect(before.listeners).toBe(1);
    const { x, y } = await map.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 56, y + 20, { steps: 10 });
    // 拖动期间相机已收到更新，不依赖 moveend。
    await expect.poll(async () => (await read()).writes).toBeGreaterThan(0);
    await page.mouse.up();
    await expect
      .poll(async () => (await read()).camera?.longitude ?? Infinity)
      .toBeLessThan(before.camera!.longitude - 0.002);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -120);
    await expect
      .poll(async () => (await read()).camera?.metersPerPixel ?? Infinity)
      .toBeLessThan(before.camera!.metersPerPixel * 0.95);
    await expect.poll(async () => distance(await read())).toBeLessThan(0.001);

    // POI 走原有 Cesium 飞行；地图跟随飞行但不能把更新写回相机。
    const poi = panel.locator('[data-poi-id="destination"]');
    await expect(poi).toBeVisible();
    const settled = (await read()).writes;
    await poi.click();
    await expect
      .poll(async () => Math.abs(((await read()).map?.longitude ?? 0) - 18.15))
      .toBeLessThan(0.001);
    expect((await read()).writes).toBe(settled);

    if (entry.startsWith('/scenes/')) {
      await page.getByRole('button', { name: '3D 视角', exact: true }).click();
      const scale = (await read()).map!.metersPerPixel;
      const surface = await page.locator('.cesium-widget canvas').evaluate((el) => {
        const box = el.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      });
      await page.mouse.move(surface.x, surface.y);
      await page.mouse.wheel(0, -180);
      await expect
        .poll(async () => (await read()).map?.metersPerPixel ?? Infinity, { timeout: 15_000 })
        .toBeLessThan(scale * 0.98);
      expect((await read()).writes).toBe(settled);
    }

    await toggle.click();
    await expect(panel).toHaveCount(0);
    expect((await read()).listeners).toBe(0);
    await toggle.click();
    await expect(map).toBeVisible();
    await expect.poll(async () => distance(await read())).toBeLessThan(0.001);
    expect((await read()).listeners).toBe(1);
  });
}
