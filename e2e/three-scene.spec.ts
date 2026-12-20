import { expect, test, type Page, type Locator } from '@playwright/test';
import './diagnostics';
import { EDITOR_URL, switchTab, LIB_TAB, OUTLINE_TAB } from './helpers';

const host = (page: Page) => page.locator('.dt-three-scene:not(.dt-three-scene--static)');
const field = (page: Page, label: string) =>
  page.locator('.field').filter({ has: page.locator('.field-label', { hasText: label }) });
const asset = '/e2e/sandbox-box.glb';
const models = [-1, 1].map((x, i) => ({
  id: `box${i}`,
  url: asset,
  axis: 'Z_UP',
  position: { x, y: 0, z: 1 },
}));

// 只在 Playwright 拦截的 Vite 模块中读取会话。使用真实相机、加载器、拾取事件与 GL 上下文。
async function instrument(page: Page) {
  await page.route(
    (url) => url.pathname === asset,
    (route) =>
      route.fulfill({ path: 'e2e/fixtures/sandbox-box.glb', contentType: 'model/gltf-binary' }),
  );
  await page.route(/\/three\/sandbox-session\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `\nwindow.sandboxFor = el => [...liveContexts].find(s=>el.contains(s.view.renderer.domElement));\n`,
    });
  });
  await page.addInitScript(() => {
    const contexts = new Set<WebGLRenderingContext | WebGL2RenderingContext>();
    const proto = HTMLCanvasElement.prototype;
    proto.getContext = new Proxy(proto.getContext, {
      apply(fn, el, args) {
        const gl = Reflect.apply(fn, el, args);
        if (gl instanceof WebGLRenderingContext || gl instanceof WebGL2RenderingContext) {
          if (!contexts.has(gl))
            el.addEventListener('webglcontextlost', () => contexts.delete(gl), { once: true });
          contexts.add(gl);
        }
        return gl;
      },
    });
    window.liveGL = () => [...contexts].filter((gl) => !gl.isContextLost()).length;
  });
}

type Point3 = { x: number; y: number; z: number; project(camera: unknown): Point3 };
type Probe = {
  frameId: number;
  renderingEnabled: boolean;
  mounted: {
    id: string;
    root: { userData: { placeholder?: boolean }; getWorldPosition(p: Point3): Point3 };
  }[];
  view: {
    camera: {
      aspect: number;
      position: { clone(): Point3; toArray(): number[] };
      projectionMatrix: { elements: number[] };
    };
    renderer: {
      getContext(): WebGL2RenderingContext;
      info: {
        render: { frame: number; calls: number; triangles: number };
        memory: { geometries: number; textures: number };
        programs: unknown[];
      };
    };
  };
  on(event: 'click', fn: (p: { id: string }) => void): () => void;
  setModels(entries: { id: string; url: string }[]): Promise<void>;
};
declare global {
  interface Window {
    sandboxFor(el: Element): Probe;
    liveGL(): number;
    lastHit?: string;
    pendingModel?: Promise<void>;
  }
}

async function view(el: Locator) {
  return el.evaluate((node) => {
    const session = window.sandboxFor(node);
    const { camera, renderer } = session.view;
    const { render, memory, programs } = renderer.info;
    const gl = renderer.getContext();
    const pixel = new Uint8Array(4);
    gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      width: node.clientWidth,
      height: node.clientHeight,
      buffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      dpr: devicePixelRatio,
      scale: node.getBoundingClientRect().width / node.clientWidth,
      aspect: camera.aspect,
      proj: camera.projectionMatrix.elements[0],
      position: camera.position.toArray(),
      frame: render.frame,
      calls: render.calls,
      triangles: render.triangles,
      ...memory,
      programs: programs.length,
      raf: session.frameId,
      enabled: session.renderingEnabled,
      pixel: [...pixel],
      contexts: window.liveGL(),
      gpu: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown',
      meshes: session.mounted.map((m) => (m.root.userData.placeholder ? 'placeholder' : m.id)),
    };
  });
}
async function report(label: string, data: unknown) {
  await test.info().attach(label, { contentType: 'application/json', body: JSON.stringify(data) });
}

async function measure(page: Page, label: string) {
  const cdp = await page.context().newCDPSession(page);
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  await cdp.detach();
  await report(label, {
    heapMiB: +(usedSize / 1048576).toFixed(1),
    contexts: await page.evaluate(() => window.liveGL()),
    views: await Promise.all((await host(page).all()).map(view)),
  });
}
async function settle(el: Locator) {
  await expect(el.locator('canvas')).toBeAttached();
  await expect.poll(async () => (await view(el)).raf, { timeout: 30000 }).toBe(0);
}
async function pick(page: Page, el: Locator, index: number) {
  await settle(el);
  const point = await el.evaluate((node, i) => {
    const s = window.sandboxFor(node);
    const model = s.mounted.find((m) => m.id === 'box' + i);
    if (!model || model.root.userData.placeholder) throw Error('真实 GLB 尚未挂载');
    const camera = s.view.camera;
    const ndc = model.root.getWorldPosition(camera.position.clone()).project(camera);
    const b = node.getBoundingClientRect();
    const x = b.left + ((1 + ndc.x) * b.width) / 2,
      y = b.top + ((1 - ndc.y) * b.height) / 2;
    window.lastHit = undefined;
    const off = s.on('click', ({ id }) => {
      window.lastHit = id;
      off();
    });
    return {
      x,
      y,
      offset: Math.hypot(ndc.x, ndc.y),
      clear: node.contains(document.elementFromPoint(x, y)),
    };
  }, index);
  expect(point.offset).toBeGreaterThan(0.05);
  expect(point.clear, JSON.stringify(point)).toBe(true);
  await page.mouse.click(point.x, point.y);
  expect(await page.evaluate(() => window.lastHit)).toBe(`box${index}`);
}
async function drag(page: Page, name: string, x: number, y: number) {
  await switchTab(page, LIB_TAB);
  const surface = page.locator('.design-surface');
  const scale = await surface.evaluate((el) => el.getBoundingClientRect().width / el.clientWidth);
  await page
    .locator('.lib-item', { hasText: name })
    .first()
    .dragTo(surface, { targetPosition: { x: x * scale, y: y * scale } });
  await page.mouse.move(800, 90);
}
async function orbit(page: Page, el: Locator) {
  const before = await view(el);
  const box = (await el.boundingBox())!;
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 120);
  await expect.poll(async () => (await view(el)).position).not.toEqual(before.position);
  await settle(el);
  const zoom = await view(el);
  await page.mouse.down();
  await page.mouse.move(x + 32, y + 12, { steps: 3 });
  await page.mouse.up();
  await settle(el);
  expect((await view(el)).position).not.toEqual(zoom.position);
  expect(await el.boundingBox()).toEqual(box);
}
async function verifyOrbitClick(page: Page, el: Locator, index: number, editor = false) {
  await settle(el);
  const counts = await el.evaluateHandle((node, editing) => {
    const result = { actions: 0, picks: 0 };
    window.sandboxFor(node).on('click', () => result.picks++);
    if (editing) {
      node.closest('.node-hit')!.addEventListener('click', () => result.actions++);
    } else {
      const owner = node.closest('[data-node-id]')!;
      const id = owner.getAttribute('data-node-id');
      const runtime = (
        window as unknown as { __dtEventRuntime: { setBindings(list: unknown[]): void } }
      ).__dtEventRuntime;
      runtime.setBindings([
        {
          sourceId: id,
          event: 'click',
          actions: [{ type: 'CALL_COMPONENT', targetId: id, params: { action: 'orbit-test' } }],
        },
      ]);
      owner.addEventListener('dt-action', (event) => {
        if ((event as CustomEvent).detail === 'orbit-test') result.actions++;
      });
    }
    return result;
  }, editor);
  await pick(page, el, index);
  expect(await counts.jsonValue()).toEqual({ actions: 1, picks: 1 });
  const box = (await el.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  for (const end of [x, box.x - 8]) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 30, y, { steps: 3 });
    await page.mouse.move(end, y, { steps: 3 });
    await page.mouse.up();
    expect(await counts.jsonValue()).toEqual({ actions: 1, picks: 1 });
  }
  await pick(page, el, index);
  expect(await counts.jsonValue()).toEqual({ actions: 2, picks: 2 });
  await counts.dispose();
}

async function verifySaved(page: Page, dpr: number) {
  await expect(host(page)).toHaveCount(2, { timeout: 30000 });
  const el = page
    .locator('.dt-three-scene')
    .filter({ has: page.locator('canvas') })
    .first();
  await expect
    .poll(async () => (await view(el)).triangles, { timeout: 20000 })
    .toBeGreaterThanOrEqual(24);
  await settle(el);
  const v = await view(el);
  expect(v.dpr).toBe(dpr);
  expect(v.width).toBeGreaterThan(500);
  expect(v.buffer).toEqual([v.width, v.height].map((n) => n * Math.min(2, dpr)));
  expect(v.pixel[0]).toBeGreaterThan(180);
  expect(v.pixel[3]).toBe(255);
  await measure(page, `重开 DPR ${dpr}`);
  return el;
}

test('FBX 贴图晚于静止帧到达时自动刷新并再次停帧', async ({ page }) => {
  await instrument(page);
  await page.route('**/e2e/texture.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div id="local" style="width:320px;height:240px"></div>',
    }),
  );
  // ASCII FBX 的层级用制表符表示。贴图单独请求，保持几何和贴图的完成顺序可控。
  const fbx = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
\tFBXVersion: 7400
}
Objects:  {
\tModel: 1, "Model::Plane", "Mesh" {
\t}
\tGeometry: 2, "Geometry::Plane", "Mesh" {
\t\tVertices: *12 {
\t\t\ta: -1,-1,0,1,-1,0,1,1,0,-1,1,0
\t\t}
\t\tPolygonVertexIndex: *4 {
\t\t\ta: 0,1,2,-4
\t\t}
\t\tLayerElementUV: 0 {
\t\t\tMappingInformationType: "ByPolygonVertex"
\t\t\tReferenceInformationType: "Direct"
\t\t\tUV: *8 {
\t\t\t\ta: 0,0,1,0,1,1,0,1
\t\t\t}
\t\t}
\t}
\tMaterial: 3, "Material::Paint", "" {
\t\tShadingModel: "lambert"
\t}
\tTexture: 4, "Texture::Paint", "" {
\t\tFileName: "late.png"
\t}
\tVideo: 5, "Video::Paint", "Clip" {
\t\tRelativeFilename: "late.png"
\t}
}
Connections:  {
\tC: "OO",1,0
\tC: "OO",2,1
\tC: "OO",3,1
\tC: "OP",4,3,"DiffuseColor"
\tC: "OO",5,4
}
`;
  await page.route('**/e2e/plane.fbx', (route) =>
    route.fulfill({ body: fbx, contentType: 'application/octet-stream' }),
  );
  await page.goto('/e2e/texture.html');
  const png = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = c.height = 4;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 4, 4);
    return c.toDataURL().split(',')[1];
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/e2e/late.png', async (route) => {
    await gate;
    await route.fulfill({ body: Buffer.from(png, 'base64'), contentType: 'image/png' });
  });
  const requested = page.waitForRequest('**/e2e/late.png', { timeout: 10000 });
  const session = await page.evaluateHandle(
    async (root) => {
      const { SandboxSession } = await import(root + '/rendering-engine/src/index.ts');
      const s = new SandboxSession({ container: document.querySelector('#local') });
      await s.setModels([{ id: 'plane', url: '/e2e/plane.fbx' }]);
      return s;
    },
    '/@fs/' + process.cwd().replaceAll('\\', '/') + '/packages',
  );
  const el = page.locator('#local');
  const redPixels = () =>
    el.evaluate((node) => {
      const gl = node.querySelector('canvas')!.getContext('webgl2')!;
      const pixels = new Uint8Array(64 * 64 * 4);
      gl.readPixels(128, 88, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let red = 0;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i] > 60 && pixels[i + 1] < 10 && pixels[i + 2] < 10) red++;
      return red;
    });
  try {
    await requested;
    await settle(el);
    const idle = await view(el);
    expect(idle.meshes).toEqual(['plane']);
    expect(idle.triangles).toBe(2);
    expect(await redPixels()).toBe(0);
    const loaded = page.waitForResponse('**/e2e/late.png');
    release();
    expect((await loaded).ok()).toBe(true);
    await expect.poll(redPixels).toBeGreaterThan(100);
    await settle(el);
    const updated = await view(el);
    expect(updated.frame).toBeGreaterThan(idle.frame);
    await page.waitForTimeout(500);
    expect(await view(el)).toMatchObject({ frame: updated.frame, raf: 0 });
  } finally {
    release();
    await session.evaluate((s) => s.destroy());
    await session.dispose();
  }
});

test('融合地球、本地 XYZ 和 3D Tiles、旧模型与沙盘共存', async ({ page }) => {
  await instrument(page);
  await page.route('**/e2e/fusion.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<style>.cesium-viewer,.cesium-viewer-cesiumWidgetContainer,.cesium-widget,.cesium-widget canvas{width:100%;height:100%}</style><div id="world" style="position:relative;width:480px;height:320px"></div><div id="local" style="width:320px;height:240px"></div>',
    }),
  );
  await page.route('**/e2e/tileset.json', (route) =>
    route.fulfill({
      json: {
        asset: { version: '1.1' },
        geometricError: 256,
        root: {
          boundingVolume: { sphere: [0, 0, 0, 100] },
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 6378137, 0, 0, 1],
          geometricError: 0,
          refine: 'ADD',
          content: { uri: 'sandbox-box.glb?tile' },
        },
      },
    }),
  );
  await page.goto('/e2e/fusion.html');
  const png = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#187cb8';
    ctx.fillRect(0, 0, 256, 256);
    return c.toDataURL().split(',')[1];
  });
  let images = 0;
  await page.route('**/e2e/xyz/**', (route) => {
    images++;
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
  });
  const result = await page.evaluate(
    async (root) => {
      const { TwinViewer, SandboxSession } = await import(root + '/rendering-engine/src/index.ts');
      const { DEFAULT_ENGINE_CONFIG } = await import(root + '/shared-types/src/index.ts');
      const config = structuredClone(DEFAULT_ENGINE_CONFIG);
      config.cesium.initialView = {
        longitude: 0,
        latitude: 0,
        height: 500,
        pitch: -90,
        heading: 0,
        roll: 0,
      };
      config.threejs.anchor = { longitude: 0, latitude: 0, height: 0 };
      config.cesium.imageryLayers = [
        {
          id: 'local',
          name: 'local',
          provider: 'XYZ',
          show: true,
          url: location.origin + '/e2e/xyz/{z}/{x}/{y}.png',
          maximumLevel: 2,
        },
      ];
      config.cesium.tilesets = [{ id: 'tile', name: 'tile', url: '/e2e/tileset.json', show: true }];
      const errors: string[] = [];
      const twin = await TwinViewer.create({
        container: document.querySelector('#world'),
        config,
        onError: (e: { message: string }) => errors.push(e.message),
      });
      const base = window.liveGL();
      const session = new SandboxSession({ container: document.querySelector('#local') });
      try {
        const scene = {
          components: [
            {
              id: 'legacy',
              componentId: 'legacy',
              componentType: 'MODEL_3D',
              componentConfig: { modelUrl: '/e2e/sandbox-box.glb' },
              position: { position: { x: 0, y: 0, z: 20 }, scale: 32 },
              visible: true,
            },
          ],
        };
        let ready = false;
        twin.on('entity-ready', () => {
          ready = true;
        });
        await twin.addEntity(scene.components[0]);
        await session.setModels([{ id: 'local', url: '/e2e/sandbox-box.glb' }]);
        const globe = twin.cesium.scene.globe;
        const tiles = twin.cesium.scene.primitives.get(0);
        tiles.tileFailed.addEventListener((e: { message: string }) => errors.push(e.message));
        const end = performance.now() + 12000;
        while (
          performance.now() < end &&
          (!tiles?.root?.contentReady ||
            !globe.tilesLoaded ||
            !twin.three.renderer.info.render.frame)
        ) {
          twin.cesium.scene.requestRender();
          await new Promise(requestAnimationFrame);
        }
        // 相机垂直俯视原点。直接检查视口中心，避免用错误锚点反算一个同样错误的点击坐标。
        const sampleLegacy = async () => {
          const gl: WebGL2RenderingContext = twin.three.renderer.getContext();
          await new Promise(requestAnimationFrame);
          const pixel = new Uint8Array(4);
          gl.readPixels(
            Math.floor(gl.drawingBufferWidth / 2),
            Math.floor(gl.drawingBufferHeight / 2),
            1,
            1,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pixel,
          );
          const world = document.querySelector('#world')!;
          const hit = twin.pick(world.clientWidth / 2, world.clientHeight / 2);
          return { alpha: pixel[3], id: hit?.entityId, engine: hit?.engine };
        };
        const during = window.liveGL();
        const withSandbox = await sampleLegacy();
        session.destroy();
        const withoutSandbox = await sampleLegacy();
        const model = twin.three.scene.getObjectByProperty('isMesh', true);
        return {
          base,
          during,
          after: window.liveGL(),
          ready,
          model: !!model,
          withSandbox,
          withoutSandbox,
          globe: globe.show,
          imagery: twin.cesium.imageryLayers.length,
          loaded: globe.tilesLoaded,
          tile: tiles?.root?.contentReady,
          errors,
        };
      } finally {
        session.destroy();
        twin.destroy();
      }
    },
    '/@fs/' + process.cwd().replaceAll('\\', '/') + '/packages',
  );
  await report('融合回归', { result, images });
  expect(result).toMatchObject({
    base: 2,
    during: 3,
    after: 2,
    ready: true,
    model: true,
    withSandbox: { alpha: 255, id: 'legacy', engine: 'THREE' },
    withoutSandbox: { alpha: 255, id: 'legacy', engine: 'THREE' },
    globe: true,
    imagery: 1,
    loaded: true,
    tile: true,
    errors: [],
  });
  expect(images).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => window.liveGL())).toBe(0);
});

async function withTestScene(
  page: Page,
  run: (scene: { id: string; name: string; endpoint: string }) => Promise<void>,
) {
  await page.goto('/scenes');
  await page.getByRole('button', { name: '新建场景' }).click();
  const name = `e2e-ts-${Date.now()}`;
  await page.getByPlaceholder('例如：智慧园区综合管控').fill(name);
  const created = page.waitForResponse(
    (r) =>
      r.request().method() === 'POST' &&
      r.url().endsWith('/api/v1/scenes') &&
      r.request().postDataJSON().name === name,
  );
  await page.getByRole('button', { name: '创建' }).click();
  const response = await created;
  const { data } = await response.json();
  const id: string = data.id;
  try {
    await report('本次创建的场景', { id, name });
    expect(response.ok()).toBe(true);
    expect(data.name).toBe(name);
    expect(id).toMatch(sceneIdPattern);
    await run({ id, name, endpoint: `${response.url()}/${id}` });
  } finally {
    if (response.ok() && typeof id === 'string' && sceneIdPattern.test(id)) {
      const endpoint = `${response.url()}/${id}`;
      const authorization = await response.request().headerValue('authorization');
      expect(Boolean(authorization), `缺少清理凭据，场景 ${id}`).toBe(true);
      const headers = { authorization: authorization! };
      const detail = await page.request.get(endpoint, { headers });
      expect(detail.ok()).toBe(true);
      const current = (await detail.json()).data;
      expect(current.id).toBe(id);
      expect(current.name).toBe(name);
      expect((await page.request.delete(endpoint, { headers })).ok()).toBe(true);
      expect((await page.request.get(endpoint, { headers })).status()).toBe(404);
      await report('已清理并复查 404', { id });
    }
  }
}

const sceneIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('创建场景后立即抛错仍按本次 ID 清理', async ({ page }) => {
  const failure = new Error('模拟创建后异常');
  let endpoint = '';
  await expect(
    withTestScene(page, async (scene) => {
      endpoint = scene.endpoint;
      throw failure;
    }),
  ).rejects.toBe(failure);
  const token = await page.evaluate(() => localStorage.getItem('dt_access_token'));
  const response = await page.request.get(endpoint, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status()).toBe(404);
});

test('ThreeScene 编辑、释放、预览及匿名发布', async ({ page, browser }) => {
  test.setTimeout(300000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await instrument(page);
  await page.setViewportSize({ width: 1680, height: 1000 });
  await withTestScene(page, async ({ id, name, endpoint }) => {
    await page
      .locator('.scene-card', { hasText: name })
      .getByRole('button', { name: '编辑' })
      .click();
    await page.waitForURL(EDITOR_URL);
    expect(page.url()).toContain(id);
    await expect(page.locator('.lib-item').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: '适应' }).click();
    await measure(page, '基线');
    const base = await page.evaluate(() => window.liveGL());
    const el = host(page).first();
    const hit = page.locator('.node-hit', { has: host(page) }).first();
    const toggle = () => field(page, '轨道交互').getByRole('switch').click();
    await test.step('真实拖入、静止和轨道', async () => {
      await drag(page, '三维沙盘', 360, 300);
      await settle(el);
      const start = await view(el);
      await measure(page, '单沙盘');
      expect(start).toMatchObject({
        width: 400,
        height: 300,
        buffer: [400, 300],
        contexts: base + 1,
      });
      expect(start.pixel[3]).toBe(0);
      await page.waitForTimeout(900);
      expect(await view(el)).toMatchObject({ raf: 0, frame: start.frame });
      const box = (await hit.boundingBox())!;
      await hit.hover();
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 36, box.y + box.height / 2 + 20, { steps: 4 });
      await page.mouse.up();
      expect((await hit.boundingBox())!.x - box.x).toBeGreaterThan(10);
      await toggle();
      await expect(el).toHaveClass(/is-orbit/);
      await orbit(page, el);
      await page.getByTestId('editor-mode-3d').click();
      await expect(page.locator('.widget-layer')).toHaveClass(/is-3d-mode/);
      const center = await el.evaluate((node) => {
        const b = node.getBoundingClientRect();
        const x = b.left + b.width / 2;
        const y = b.top + b.height / 2;
        return { x, y, underlying: !!document.elementFromPoint(x, y)?.closest('.three-layer') };
      });
      expect(center.underlying).toBe(true);
      const received = await page.locator('.three-layer').evaluateHandle((layer) => {
        const events: string[] = [];
        for (const type of ['pointerdown', 'wheel']) {
          layer.addEventListener(type, () => events.push(type), { once: true, capture: true });
        }
        return events;
      });
      const parked = (await view(el)).position;
      await page.mouse.move(center.x, center.y);
      await page.mouse.wheel(0, 120);
      await page.mouse.down();
      await page.mouse.move(center.x + 30, center.y + 10, { steps: 3 });
      await page.mouse.up();
      await expect
        .poll(() => received.jsonValue())
        .toEqual(expect.arrayContaining(['pointerdown', 'wheel']));
      await received.dispose();
      expect((await view(el)).position).toEqual(parked);
      await page.getByTestId('editor-mode-2d').click();
      await expect(el).toHaveClass(/is-orbit/);
      await orbit(page, el);
      await toggle();
      await expect(el).not.toHaveClass(/is-orbit/);
    });
    await test.step('尺寸、GLB、不同画布比例的投影拾取', async () => {
      const handle = page.locator('.selection-overlay .h-se');
      await handle.hover();
      const b = (await handle.boundingBox())!;
      const scale = (await view(el)).scale;
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2 + 300 * scale, b.y + b.height / 2 + 150 * scale, {
        steps: 8,
      });
      await page.mouse.up();
      await expect.poll(async () => (await view(el)).width).toBeGreaterThan(500);
      await settle(el);
      const v = await view(el);
      expect(v.aspect).toBeCloseTo(v.width / v.height, 3);
      expect(v.proj).toBeGreaterThan(0);
      expect(v.buffer).toEqual([v.width, v.height]);
      const input = field(page, '模型列表').locator('textarea');
      await input.fill(JSON.stringify(models));
      await expect
        .poll(async () => (await view(el)).triangles, { timeout: 15000 })
        .toBeGreaterThanOrEqual(24);
      await field(page, '透明背景').getByRole('switch').click();
      await expect.poll(async () => (await view(el)).pixel[3]).toBe(255);
      await field(page, '背景色').locator('input[type=text]').fill('#ff3366');
      await expect.poll(async () => (await view(el)).pixel[0]).toBeGreaterThan(180);
      await toggle();
      await expect(el).toHaveClass(/is-orbit/);
      await verifyOrbitClick(page, el, 0, true);
      const scales = new Set<number>();
      for (const name of ['适应', '放大', '放大']) {
        await page.getByRole('button', { name }).click();
        await el.waitFor({ state: 'visible' });
        await el.evaluate((node) =>
          Promise.all(
            node
              .getAnimations({ subtree: true })
              .filter((a) => a instanceof CSSTransition)
              .map((a) => a.finished),
          ),
        );
        await pick(page, el, 0);
        await pick(page, el, 1);
        scales.add((await view(el)).scale);
      }
      await report('投影拾取比例', [...scales]);
      expect(scales.size).toBe(3);
      await page.getByRole('button', { name: '适应' }).click();
      await toggle();
      await expect(el).not.toHaveClass(/is-orbit/);
    });
    await test.step('隐藏和恢复、图表并排、多实例删除与重建', async () => {
      await switchTab(page, OUTLINE_TAB);
      const row = page.locator(`.tree-row[data-id="${await hit.getAttribute('data-id')}"]`);
      const visibility = () => row.locator('.item-actions svg').first().dispatchEvent('click');
      await visibility();
      await expect(el).toBeHidden();
      await expect.poll(async () => (await view(el)).enabled).toBe(false);
      const hidden = await view(el);
      await page.waitForTimeout(600);
      expect(await view(el)).toMatchObject({ frame: hidden.frame, raf: 0 });
      await visibility();
      await expect(el).toBeVisible();
      await expect.poll(async () => (await view(el)).frame).toBeGreaterThan(hidden.frame);
      await measure(page, '恢复');
      await drag(page, '柱状图', 1280, 100);
      const chart = page.locator('.node-hit', { hasText: '柱状图' }).last();
      await expect(chart.locator('canvas').first()).toBeVisible();
      const box = (await hit.boundingBox())!;
      expect((await chart.boundingBox())!.x).toBeGreaterThan(box.x + box.width);
      await chart.click();
      await expect(page.locator('.field-label', { hasText: '横向条形' })).toBeVisible();
      for (const [i, x] of [1200, 100].entries()) {
        await drag(page, '三维沙盘', x, 740);
        await expect(host(page)).toHaveCount(i + 2);
        await settle(host(page).last());
        await measure(page, `${i + 2} 沙盘`);
        expect(await page.evaluate(() => window.liveGL())).toBe(base + i + 2);
      }
      const temp = host(page).last();
      await page.route('**/e2e/missing.glb', (route) => route.fulfill({ status: 404, body: '' }));
      await temp.evaluate((node) =>
        window.sandboxFor(node).setModels([{ id: 'missing', url: '/e2e/missing.glb' }]),
      );
      expect((await view(temp)).meshes).toEqual(['placeholder']);
      for (const count of [2, 1]) {
        const url = asset + '?delayed=' + count;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(
          '**' + url,
          async (route) => {
            await gate;
            await route.fallback();
          },
          { times: 1 },
        );
        const requested = page.waitForRequest((r) => r.url().endsWith(url));
        try {
          await temp.evaluate((node, url) => {
            const s = window.sandboxFor(node);
            window.pendingModel = s.setModels([{ id: 'late', url }]).then(() => {
              if (s.mounted.some((m) => m.id === 'late')) throw Error('过期模型被挂载');
            });
          }, url);
          await requested;
          if (count === 2) {
            await temp.evaluate(
              (node, models) => window.sandboxFor(node).setModels(models),
              models,
            );
            release();
            await page.evaluate(() => window.pendingModel);
            expect((await view(temp)).meshes.sort()).toEqual(['box0', 'box1']);
          }
          await page
            .locator('.node-hit', { has: host(page) })
            .last()
            .click();
          await page.keyboard.press('Delete');
          await expect(host(page)).toHaveCount(count);
          await expect.poll(() => page.evaluate(() => window.liveGL())).toBe(base + count);
        } finally {
          release();
        }
        await page.evaluate(() => window.pendingModel);
      }
      await measure(page, '删除后');
      await drag(page, '三维沙盘', 1200, 660);
      await expect(host(page)).toHaveCount(2);
      await settle(host(page).last());
      expect(await page.evaluate(() => window.liveGL())).toBe(base + 2);
    });
    await test.step('保存重开、预览、匿名发布', async () => {
      const saved = page.waitForResponse(
        (r) => r.url() === endpoint && ['PUT', 'PATCH'].includes(r.request().method()) && r.ok(),
      );
      await page.getByRole('button', { name: '保存' }).click();
      await saved;
      await page.reload();
      await verifySaved(page, 1);
      await page.getByRole('button', { name: '预览' }).click();
      await page.waitForURL(/\/preview\//);
      const preview = await verifySaved(page, 1);
      await verifyOrbitClick(page, preview, 1);
      await orbit(page, preview);
      await page.goBack();
      await expect(page.locator('.lib-item').first()).toBeVisible({ timeout: 30000 });
      await page.getByRole('button', { name: '发布' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByPlaceholder('描述本次发布的主要变更…').fill('e2e：ThreeScene');
      await dialog.getByRole('button', { name: '确认发布' }).click();
      await expect(dialog.getByText('发布成功')).toBeVisible({ timeout: 30000 });
      const url = await dialog.locator('.pd-link input').inputValue();
      const anon = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        deviceScaleFactor: 3,
        viewport: { width: 960, height: 600 },
      });
      try {
        const initial = await anon.storageState();
        expect(initial.cookies.length + initial.origins.length, '匿名上下文必须为空').toBe(0);
        const viewer = await anon.newPage();
        const headerChecks: Promise<boolean>[] = [];
        viewer.on('request', (request) => {
          if (new URL(request.url()).origin === new URL(url).origin) {
            headerChecks.push(request.headerValue('authorization').then((value) => value !== null));
          }
        });
        const snapshot = viewer.waitForResponse(
          (r) =>
            new URL(r.url()).pathname.startsWith('/api/v1/public/screens/') &&
            r.request().method() === 'GET',
        );
        viewer.on('pageerror', (e) => errors.push(e.message));
        await instrument(viewer);
        await viewer.goto(url);
        expect((await snapshot).ok()).toBe(true);
        const published = await verifySaved(viewer, 3);
        await verifyOrbitClick(viewer, published, 0);
        await orbit(viewer, published);
        expect(
          await viewer.evaluate(() =>
            ['dt_access_token', 'dt_refresh_token', 'dt_profile'].some(
              (key) => localStorage.getItem(key) !== null,
            ),
          ),
        ).toBe(false);
        expect(headerChecks.length).toBeGreaterThan(0);
        expect(await Promise.all(headerChecks)).not.toContain(true);
      } finally {
        await anon.close();
      }
    });
    expect(errors).toEqual([]);
  });
});
