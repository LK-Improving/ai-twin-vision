import path from 'node:path';
import { expect, test } from '@playwright/test';
import { DEFAULT_ENGINE_CONFIG } from '../packages/shared-types/src/dto/engine';
import type { TwinViewer } from '../packages/rendering-engine/src/core/twin-viewer';
import type { ThreeEngine } from '../packages/rendering-engine/src/three/three-engine';

type SceneComponentInstance = Parameters<TwinViewer['addEntity']>[0];
type DisposableGeometry = { addEventListener(type: 'dispose', listener: () => void): void };

const mesh = `
v -1 -1 -1
v 1 -1 -1
v 1 1 -1
v -1 1 -1
v -1 -1 1
v 1 -1 1
v 1 1 1
v -1 1 1
`;
const high = `${mesh}f 4 3 2 1\nf 5 6 7 8\nf 1 2 6 5\nf 3 4 8 7\nf 2 3 7 6\nf 4 1 5 8\n`;
const medium = `${mesh}f 1 3 6\nf 1 6 8\nf 1 8 3\nf 3 8 6\n`;

test.use({ storageState: { cookies: [], origins: [] } });

test('真实 Three/WebGL：321 个实体的两级可见性、换模、拾取与释放', async ({ page }) => {
  // 只模拟两个可重复的同源资产响应，不经过 Vue、登录或业务 API。
  await page.route('**/lod-fixture/*.obj', (route) =>
    route.fulfill({
      contentType: 'text/plain',
      body: route.request().url().endsWith('/high.obj') ? high : medium,
    }),
  );
  await page.route('**/lod-fixture/index.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div id="scene" style="position:relative;width:640px;height:480px"></div>',
    }),
  );
  await page.goto('/lod-fixture/index.html');
  const modulePath = `/@fs/${path.resolve('packages/rendering-engine/src/core/twin-viewer.ts').replace(/\\/g, '/')}`;
  const result = await page.evaluate(
    async ({ modulePath, config }) => {
      const { TwinViewer } = (await import(
        /* @vite-ignore */ modulePath
      )) as typeof import('../packages/rendering-engine/src/core/twin-viewer');
      const container = document.querySelector<HTMLElement>('#scene')!;
      config.cesium.enabled = false;
      config.threejs.enabled = true;
      config.threejs.postProcessing = {};
      config.threejs.renderer = { shadowMap: false, antialias: false, pixelRatioLimit: 1 };
      config.threejs.lod = {
        enabled: false,
        levels: [
          { distance: 100, detail: 'HIGH' },
          { distance: 250, detail: 'MEDIUM' },
        ],
      };
      const viewer = await TwinViewer.create({ container, config });
      viewer.setGroundGridVisible(false);
      const { scene, camera } = viewer.three!;
      const perspective = camera as ThreeEngine['camera'];
      perspective.far = 2000;
      perspective.updateProjectionMatrix();
      camera.updateMatrixWorld();
      const forward = camera.position.clone().set(0, 0, -1).applyQuaternion(camera.quaternion);
      const right = camera.position.clone().set(1, 0, 0).applyQuaternion(camera.quaternion);
      const up = camera.position.clone().set(0, 1, 0).applyQuaternion(camera.quaternion);
      const makeModel = (
        id: string,
        depth: number,
        x: number,
        y: number,
      ): SceneComponentInstance => ({
        id,
        sceneId: 'fixture',
        componentId: 'fixture',
        componentType: 'MODEL_3D' as SceneComponentInstance['componentType'],
        layerId: 'lod-fixture',
        sortOrder: 0,
        visible: true,
        position: {
          position: camera.position
            .clone()
            .addScaledVector(forward, depth)
            .addScaledVector(right, x)
            .addScaledVector(up, y),
        },
        componentConfig: {
          lodLevels: { HIGH: '/lod-fixture/high.obj', MEDIUM: '/lod-fixture/medium.obj' },
        },
      });
      const visible = (category: string) =>
        scene.children.filter(
          (object) => object.visible && String(object.userData.entityId).startsWith(category),
        ).length;
      const waitFor = async (condition: () => boolean) => {
        // 等待真实 rAF 输出，以状态为条件，不对 FPS 或调度时延做断言。
        while (!condition()) await new Promise(requestAnimationFrame);
      };
      const snapshot = () => {
        const { drawCalls, triangles, entityCount } = viewer.getStats();
        return {
          drawCalls,
          triangles,
          entityCount,
          visible: ['near-', 'medium-', 'far-', 'off-'].map(visible),
        };
      };
      try {
        const instances = [makeModel('near-pick', 60, 0, 0)];
        for (let i = 0; i < 80; i++) {
          const x = 12 + (i % 10) * 2;
          const y = (Math.floor(i / 10) - 4) * 2;
          instances.push(
            makeModel(`near-${i}`, 65, x, y),
            makeModel(`medium-${i}`, 160, x, y),
            makeModel(`far-${i}`, 450, i === 0 ? 0 : x, i === 0 ? 0 : y),
            makeModel(`off-${i}`, 60, x + 180, y),
          );
        }
        await Promise.all(instances.map((instance) => viewer.addEntity(instance)));
        await waitFor(() => viewer.getStats().drawCalls === 241);
        const baseline = snapshot();
        await viewer.applyConfig({
          ...config,
          threejs: { ...config.threejs, lod: { ...config.threejs.lod, enabled: true } },
        });
        await waitFor(() => viewer.getStats().triangles === 1292 && visible('off-') === 0);
        const scheduled = snapshot();
        const picked = viewer.pick(320, 240)?.entityId;
        viewer.setEntityVisible('near-pick', false);
        const hiddenPick = viewer.pick(320, 240)?.entityId ?? null;
        viewer.fitToEntity('off-0', 0);
        await waitFor(() =>
          scene.children.some((obj) => obj.userData.entityId === 'off-0' && obj.visible),
        );
        const recovered = viewer.pick(320, 240)?.entityId;
        const geometries = new Set<DisposableGeometry>();
        scene.traverse((object) => {
          const candidate = object as typeof object & {
            isMesh?: boolean;
            geometry?: DisposableGeometry;
          };
          if (candidate.isMesh && candidate.geometry) geometries.add(candidate.geometry);
        });
        const disposed = new Set<DisposableGeometry>();
        for (const geometry of geometries)
          geometry.addEventListener('dispose', () => disposed.add(geometry));
        const beforeDestroy = geometries.size;
        viewer.destroy();
        return {
          baseline,
          scheduled,
          picked,
          hiddenPick,
          recovered,
          beforeDestroy,
          disposed: disposed.size,
          canvases: container.querySelectorAll('canvas').length,
        };
      } finally {
        if (viewer.isReady) viewer.destroy();
      }
    },
    { modulePath, config: DEFAULT_ENGINE_CONFIG },
  );
  console.info('[LOD WebGL]', result);
  expect(result.baseline).toEqual({
    drawCalls: 241,
    triangles: 2892,
    entityCount: 321,
    visible: [81, 80, 80, 80],
  });
  expect(result.scheduled).toEqual({
    drawCalls: 161,
    triangles: 1292,
    entityCount: 321,
    visible: [81, 80, 0, 0],
  });
  expect([result.picked, result.hiddenPick, result.recovered]).toEqual([
    'near-pick',
    null,
    'off-0',
  ]);
  expect(result.beforeDestroy).toBeGreaterThan(0);
  expect(result.disposed).toBe(result.beforeDestroy);
  expect(result.canvases).toBe(0);
});
