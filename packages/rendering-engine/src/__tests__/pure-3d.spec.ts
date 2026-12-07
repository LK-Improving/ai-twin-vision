import { describe, expect, it, vi } from 'vitest';
import * as Cesium from 'cesium';
import * as THREE from 'three';
import { ComponentType, DEFAULT_ENGINE_CONFIG, DEFAULT_LOD_CONFIG } from '@dt/shared-types';
import type { SceneComponentInstance } from '@dt/shared-types';
import { CoordinateTransform } from '../fusion/coordinate';
import { Picker } from '../interaction/picker';
import { LodController } from '../three/lod-controller';
import { ModelLoader } from '../three/model-loader';
import { explainModelError } from '../three/model-error';
import {
  DEFAULT_VERTICAL_FOV,
  focusDistance,
  groundSnapOf,
  isLegacyYUpRotation,
  narrowerFov,
  resolveObjectFocus,
  toVerticalFov,
  wrapYUpForEnu,
} from '../three/framing';
import { probeTileset } from '../cesium/tileset-probe';
import { TwinViewer } from '../core/twin-viewer';
import { EntityManager } from '../core/entity-manager';
import type { TwinEntity } from '../types';
import { CameraSync } from '../fusion/camera-sync';

function minimalGlb(): ArrayBuffer {
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        max: [1, 1, 0],
        min: [0, 0, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  };
  const jsonText = JSON.stringify(json);
  const jsonBytes = new TextEncoder().encode(jsonText);
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const total = 12 + 8 + jsonBytes.length + jsonPad + 8 + 36;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.length + jsonPad, true);
  view.setUint32(offset + 4, 0x4e4f534a, true);
  offset += 8;
  out.set(jsonBytes, offset);
  offset += jsonBytes.length;
  if (jsonPad) out.fill(0x20, offset, offset + jsonPad);
  offset += jsonPad;
  view.setUint32(offset, 36, true);
  view.setUint32(offset + 4, 0x004e4942, true);
  offset += 8;
  new Float32Array(out.buffer, offset, 9).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  return out.buffer;
}

describe('纯三维取景', () => {
  it('窄视口用更小的水平视场拉远相机', () => {
    const wide = focusDistance(10, DEFAULT_VERTICAL_FOV, 2);
    const narrow = focusDistance(10, DEFAULT_VERTICAL_FOV, 0.2);
    expect(narrowerFov(DEFAULT_VERTICAL_FOV, 0.2)).toBeLessThan(DEFAULT_VERTICAL_FOV);
    expect(narrow).toBeGreaterThan(wide);
  });

  it('偏心网格的取景中心不是对象原点', () => {
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(10, 0, 0);
    root.add(mesh);
    const focus = resolveObjectFocus(root);
    expect(focus.center.x).toBeCloseTo(10);
    expect(focus.center.y).toBeCloseTo(0);
    expect(focus.radius).toBeCloseTo(Math.sqrt(3));
    expect(focus.center.distanceTo(root.position)).toBeGreaterThan(9);
  });

  it('贴地只产生 Z 平移，使 min.z 变为 0', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(3, 4, 5);
    const snap = groundSnapOf(mesh);
    expect(snap).not.toBeNull();
    mesh.position.set(snap!.position.x, snap!.position.y, snap!.position.z);
    const next = resolveObjectFocus(mesh);
    expect(next.box.min.z).toBeCloseTo(0, 5);
    expect(snap!.position.x).toBeCloseTo(3);
    expect(snap!.position.y).toBeCloseTo(4);
    expect(snap!.deltaZ).toBeCloseTo(-4);
  });

  it('Y-up 内容绕 X 转进 ENU 后高度落在 +Z', () => {
    const content = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1));
    mesh.position.y = 1;
    content.add(mesh);
    const root = wrapYUpForEnu(content);
    const focus = resolveObjectFocus(root);
    expect(focus.box.min.z).toBeCloseTo(0, 5);
    expect(focus.box.max.z).toBeCloseTo(2, 5);
    expect(focus.box.max.y - focus.box.min.y).toBeLessThan(1.2);
  });
});

describe('模型元数据与 3D Tiles 探测', () => {
  it('本地 GLB 给出三角面数，且不进入 URL 引用缓存', async () => {
    const loader = new ModelLoader();
    const parsed = await loader.parse(minimalGlb(), 'triangle.glb');
    expect(parsed.meta.polygonCount).toBe(1);
    expect(parsed.meta.textureCount).toBe(0);
    expect(parsed.animations).toEqual([]);
    expect(loader.has('triangle.glb')).toBe(false);
    loader.dispose();
  });

  it('Draco / KTX2 失败原因带固定前缀', () => {
    expect(explainModelError(new Error('DRACOLoader: failed'))).toMatch(/^Draco 几何解码失败/);
    expect(explainModelError(new Error('KTX2Loader: missing transcoder'))).toMatch(
      /^KTX2\/Basis 贴图转码失败/,
    );
  });

  it('根 JSON 或子资源缺失时 3D Tiles 不可播放', async () => {
    const missing = await probeTileset('https://example.test/tileset.json', async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
    }));
    expect(missing).toEqual({
      adapter: 'cesium',
      playable: false,
      reason: '无法读取 3D Tiles 根 JSON（HTTP 404）',
    });

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('tileset.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            asset: { version: '1.0' },
            root: { content: { uri: 'missing.b3dm' } },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    const child = await probeTileset('https://example.test/tileset.json', fetchImpl);
    expect(child.playable).toBe(false);
    expect(child.reason).toContain('missing.b3dm');
  });

  it('根 JSON 和子资源都能访问时交给 Cesium', async () => {
    const result = await probeTileset('https://example.test/tileset.json', async (url) => {
      if (String(url).endsWith('.b3dm')) return { ok: true, status: 200, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          asset: { version: '1.1' },
          root: { content: { uri: 'root.b3dm' }, geometricError: 100 },
        }),
      };
    });
    expect(result).toEqual({ adapter: 'cesium', playable: true });
  });

  it('相对静态地址用 origin 补齐 base，而不是误报子资源无法解析', async () => {
    const seen: string[] = [];
    const result = await probeTileset('/static/park/tileset.json', async (input, init) => {
      seen.push(`${init?.method ?? 'GET'} ${input}`);
      if (String(input).endsWith('tileset.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            asset: { version: '1.1' },
            root: { content: { uri: './content/0.glb' } },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    expect(result).toEqual({ adapter: 'cesium', playable: true });
    expect(result.reason ?? '').not.toContain('无法解析');
    // 非浏览器单测没有 window，与探测实现一样回退到 http://localhost
    expect(seen).toContain('HEAD http://localhost/static/park/content/0.glb');
  });
});

describe('模型生命周期与 LOD', () => {
  function viewerWith(loader: {
    load: (url: string) => Promise<THREE.Object3D>;
    unref: (url: string) => void;
  }) {
    const viewer = new TwinViewer({
      container: {} as HTMLElement,
      config: JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG)),
    });
    const scene = new THREE.Scene();
    const internal = viewer as unknown as {
      ready: boolean;
      threeEngine: {
        scene: THREE.Scene;
        setOutlineTarget: (objects: THREE.Object3D[]) => void;
        setOutlineColor: (color: string) => void;
        camera: THREE.PerspectiveCamera;
      };
      modelLoader: typeof loader;
      lodController: LodController;
      entityManager: EntityManager;
      updateLod: () => ReturnType<EntityManager['updateModelLod']>;
    };
    internal.ready = true;
    internal.threeEngine = {
      scene,
      setOutlineTarget: vi.fn(),
      setOutlineColor: vi.fn(),
      camera: new THREE.PerspectiveCamera(60, 1, 0.1, 5000),
    };
    internal.modelLoader = loader;
    internal.lodController = new LodController(DEFAULT_LOD_CONFIG);
    return { viewer, internal, added: scene.children };
  }

  function model(id: string, x: number, z: number): SceneComponentInstance {
    return {
      id,
      sceneId: 's',
      componentId: 'c',
      componentType: ComponentType.MODEL_3D,
      position: { position: { x, y: 0, z } },
      componentConfig: { lodLevels: { HIGH: 'high.glb', MEDIUM: 'medium.glb', LOW: 'low.glb' } },
      layerId: 'test-layer',
      sortOrder: 0,
    };
  }

  it('删除发生在加载返回之前时，晚到结果只归还引用', async () => {
    let resolveLoad: (obj: THREE.Object3D) => void = () => undefined;
    const unref = vi.fn();
    const { viewer, added } = viewerWith({
      load: () =>
        new Promise<THREE.Object3D>((resolve) => {
          resolveLoad = resolve;
        }),
      unref,
    });
    const instance: SceneComponentInstance = {
      id: 'model-1',
      sceneId: 's',
      componentId: 'c',
      componentType: ComponentType.MODEL_3D,
      componentConfig: { modelUrl: '/park.glb' },
      position: { position: { x: 0, y: 0, z: 0 } },
      layerId: null,
      sortOrder: 0,
      visible: true,
    };
    const pending = viewer.addEntity(instance);
    viewer.removeEntity('model-1');
    resolveLoad(new THREE.Object3D());
    await pending;
    expect(unref).toHaveBeenCalledWith('/park.glb');
    expect(added.some((obj) => obj.userData.enuAligned)).toBe(false);
  });

  it('隐藏实体不会被 LOD 重新显示，偏心包围盒按实际几何而不是根原点选层级', () => {
    const loaded: string[] = [];
    const { viewer, internal } = viewerWith({
      load: (url) => {
        loaded.push(url);
        return new Promise<THREE.Object3D>(() => undefined);
      },
      unref: () => undefined,
    });
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(0, 0, -1000);
    root.add(mesh);
    const instance = model('offset', 0, 0);
    internal.entityManager.register({
      id: instance.id,
      instance,
      engine: 'THREE',
      layerId: instance.layerId,
      modelStatus: 'ready',
      visible: true,
      threeObject: root,
      modelUrl: 'high.glb',
    });
    viewer.setLayerVisible('test-layer', false);
    internal.updateLod();
    expect(root.visible).toBe(false);
    expect(loaded).toEqual([]);
    viewer.setLayerVisible('test-layer', true);
    internal.updateLod();
    expect(loaded).toEqual(['low.glb']);
  });

  it('换模完成前移出视锥、移回、删除：拒绝过时结果并归还引用', async () => {
    const pending: Array<(value: THREE.Object3D) => void> = [];
    const makeMesh = () => new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const load = vi.fn((url: string) =>
      url === 'high.glb'
        ? Promise.resolve(makeMesh())
        : new Promise<THREE.Object3D>((resolve) => pending.push(resolve)),
    );
    const unref = vi.fn();
    const { viewer, internal, added } = viewerWith({ load, unref });
    await viewer.addEntity(model('swap', 0, -350));
    const initial = added[0];
    viewer.highlight('swap');
    internal.updateLod();
    internal.updateLod();
    expect(pending).toHaveLength(1);
    internal.threeEngine.camera.rotateY(Math.PI / 2);
    pending.shift()!(makeMesh());
    await Promise.resolve();
    expect(added[0]).toBe(initial);
    expect(initial.visible).toBe(false);
    expect(unref.mock.calls).toEqual([['medium.glb']]);

    internal.threeEngine.camera.rotation.set(0, 0, 0);
    internal.updateLod();
    // 粗模的几何范围不同，切换后不能因新的包围盒重新跨过距离档位。
    pending.shift()!(new THREE.Mesh(new THREE.BoxGeometry(2, 600, 2)));
    await Promise.resolve();
    const current = added[0];
    expect(current).not.toBe(initial);
    expect(current.visible).toBe(true);
    expect(internal.threeEngine.setOutlineTarget).toHaveBeenLastCalledWith([current]);
    expect(viewer.getModelState('swap')?.url).toBe('medium.glb');
    expect(unref.mock.calls).toEqual([['medium.glb'], ['high.glb']]);
    await viewer.updateEntity('swap', { position: { position: { x: 0, y: 0, z: -360 } } });
    internal.updateLod();
    expect(load).toHaveBeenCalledTimes(3);
    expect(added[0]).toBe(current);

    internal.threeEngine.camera.position.z = 400;
    internal.updateLod();
    viewer.removeEntity('swap');
    pending.shift()!(makeMesh());
    await Promise.resolve();
    expect(added).toHaveLength(0);
    expect(unref.mock.calls).toEqual([['medium.glb'], ['high.glb'], ['medium.glb'], ['low.glb']]);
  });

  it('粗模失败保留已就绪的精模并去重；禁用 LOD 立即解除抑制', async () => {
    const load = vi.fn(async (url: string) => {
      if (url === 'medium.glb') throw new Error('粗模不存在');
      return new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    });
    const { viewer, internal, added } = viewerWith({ load, unref: vi.fn() });
    const entityError = vi.fn();
    const entityState = vi.fn();
    const error = vi.fn();
    viewer.on('entity-error', entityError);
    viewer.on('entity-state', entityState);
    viewer.on('error', error);
    await viewer.addEntity(model('broken', 0, -350));
    const original = added[0];
    entityState.mockClear();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      internal.updateLod();
      await Promise.resolve();
      internal.updateLod();
      expect(load.mock.calls).toEqual([['high.glb'], ['medium.glb']]);
      expect(entityError).not.toHaveBeenCalled();
      expect(entityState).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('medium.glb'));
      expect(viewer.getModelState('broken')).toMatchObject({ status: 'ready', url: 'high.glb' });
      expect(added[0]).toBe(original);
      expect(original.visible).toBe(true);
    } finally {
      warning.mockRestore();
    }
    internal.threeEngine.camera.rotateY(Math.PI);
    internal.updateLod();
    expect(added[0].visible).toBe(false);
    viewer.setEntityVisible('broken', true);
    expect(added[0].visible).toBe(false);
    internal.lodController.setConfig({ ...DEFAULT_LOD_CONFIG, enabled: false });
    internal.updateLod();
    expect(added[0].visible).toBe(true);
  });

  it('仅刷新可见性不触发换模，对焦/关闭 LOD/隐藏子网格拾取均即时生效', async () => {
    const load = vi.fn(async () => new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2)));
    const { viewer, internal, added } = viewerWith({ load, unref: vi.fn() });
    const frameBox = vi.fn(() => {
      internal.threeEngine.camera.lookAt(300, 0, -70);
    });
    (
      internal.threeEngine as unknown as { frameBox: typeof frameBox; update: () => void }
    ).frameBox = frameBox;
    (internal.threeEngine as unknown as { update: () => void }).update = vi.fn();

    const instance = model('off-axis', 300, -70);
    instance.layerId = null;
    await viewer.addEntity(instance);
    // 仅做可见性同步：立刻视锥剔除，但不触发异步换模请求
    (internal as unknown as { updateLod: (allowSwap?: boolean) => void }).updateLod(false);
    expect(added[0].visible).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);

    // fitToEntity 纯三维瞬移对焦后，不等待 200ms 周期即刻恢复可见
    expect(viewer.fitToEntity('off-axis', 0)).toBe(true);
    expect(frameBox).toHaveBeenCalledTimes(1);
    expect(added[0].visible).toBe(true);

    // 转回原方向再次剔除，applyConfig 关闭 LOD 即使 layerId=null 也立即解除剔除
    internal.threeEngine.camera.lookAt(0, 0, -70);
    (internal as unknown as { updateLod: (allowSwap?: boolean) => void }).updateLod(false);
    expect(added[0].visible).toBe(false);
    const nextConfig = JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG));
    nextConfig.threejs.lod.enabled = false;
    await viewer.applyConfig(nextConfig);
    expect(added[0].visible).toBe(true);

    // Picker 跳过实体内部的隐藏子网格
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    const group = new THREE.Group();
    group.userData.entityId = 'nested-hidden';
    const hiddenChild = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4));
    hiddenChild.visible = false;
    group.add(hiddenChild);
    scene.add(group);
    const picker = new Picker({
      container: {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      } as unknown as HTMLElement,
      threeScene: scene,
      threeCamera: camera,
      getEntityIdByObject: () => undefined,
      onPick: vi.fn(),
    });
    expect(picker.pickScreen(50, 50, false)?.entityId).toBeUndefined();
  });

  it('大尺寸粗模拉远跨过 HIDDEN 阈值时保持当前粗模可见，不反向切回高模', async () => {
    const load = vi.fn(async (url: string) =>
      url === 'medium.glb'
        ? new THREE.Mesh(new THREE.BoxGeometry(400, 400, 400))
        : new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2)),
    );
    const { viewer, internal, added } = viewerWith({ load, unref: vi.fn() });
    internal.lodController.setConfig({
      enabled: true,
      levels: [
        { distance: 100, detail: 'HIGH' },
        { distance: 250, detail: 'MEDIUM' },
        { distance: 250, detail: 'HIDDEN' },
      ],
    });
    await viewer.addEntity(model('oversized', 0, -200));
    // 中距离换到粗模
    internal.updateLod();
    await Promise.resolve();
    expect(viewer.getModelState('oversized')?.url).toBe('medium.glb');
    expect(load.mock.calls).toEqual([['high.glb'], ['medium.glb']]);

    // 拉远到 260m：基准精模距离 259m > 250m(HIDDEN)，粗模最近距离 60m < 250m，应保留粗模而非切回 high.glb
    internal.threeEngine.camera.position.z = 60;
    internal.updateLod();
    await Promise.resolve();
    expect(viewer.getModelState('oversized')?.url).toBe('medium.glb');
    expect(added[0].visible).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);

    // 继续拉远到粗模也超过 250m 时才真正隐藏
    internal.threeEngine.camera.position.z = 300;
    internal.updateLod();
    expect(added[0].visible).toBe(false);
  });

  it('旧 LOD 换模未返回前换源，不阻塞新模型换模且过时 finally 不破坏新换模锁', async () => {
    const deferred = new Map<string, (obj: THREE.Object3D) => void>();
    const makeMesh = () => new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const load = vi.fn((url: string) => {
      if (url === 'high.glb' || url === 'new-high.glb') return Promise.resolve(makeMesh());
      return new Promise<THREE.Object3D>((resolve) => {
        deferred.set(url, resolve);
      });
    });
    const unref = vi.fn();
    const { viewer, internal } = viewerWith({ load, unref });
    await viewer.addEntity(model('race', 0, -350));
    // 发起旧模型中档换模（挂起）
    internal.updateLod();
    expect(deferred.has('medium.glb')).toBe(true);

    // 换源到新模型并立即就绪，随后应能直接触发新模型中档换模
    await viewer.updateEntity('race', {
      componentConfig: { lodLevels: { HIGH: 'new-high.glb', MEDIUM: 'new-medium.glb' } },
    });
    internal.updateLod();
    expect(deferred.has('new-medium.glb')).toBe(true);

    // 旧换模晚到返回：归还旧资源，且不能把新换模的 swapping 锁误清掉
    deferred.get('medium.glb')!(makeMesh());
    await Promise.resolve();
    expect(unref).toHaveBeenCalledWith('medium.glb');
    internal.updateLod();
    expect(load.mock.calls.filter(([url]) => url === 'new-medium.glb')).toHaveLength(1);

    // 新换模最终返回并正常挂载
    deferred.get('new-medium.glb')!(makeMesh());
    await Promise.resolve();
    expect(viewer.getModelState('race')?.url).toBe('new-medium.glb');
  });

  it('2048 实体用真实调度器统计距离短路、视锥恢复及静态边界复用', () => {
    const { internal } = viewerWith({ load: vi.fn(), unref: vi.fn() });
    const geometry = new THREE.BoxGeometry(2, 2, 2);
    const boundsReads = vi.spyOn(geometry, 'computeBoundingBox');
    const positions = [
      [0, -70],
      [300, -70],
      [0, -2500],
      [300, -70],
    ];
    const roots = positions.map(([x, z], group) =>
      Array.from({ length: 512 }, (_, index) => {
        const instance = model(`${group}-${index}`, x, z);
        // 本用例只统计调度，两档复用同一资产；异步换模由生命周期用例单独验证。
        instance.componentConfig =
          group === 3
            ? { modelUrl: 'high.glb' }
            : { lodLevels: { HIGH: 'high.glb', MEDIUM: 'high.glb' } };
        const root = new THREE.Mesh(geometry);
        root.position.set(x, (index % 16) - 8, z);
        internal.entityManager.register({
          id: instance.id,
          instance,
          engine: 'THREE',
          layerId: instance.layerId,
          modelStatus: 'ready',
          visible: true,
          threeObject: root,
          modelUrl: 'high.glb',
        });
        return root;
      }),
    );
    const forward = internal.updateLod();
    expect(forward).toEqual({
      distanceTests: 1536,
      distanceCulled: 512,
      frustumTests: 1536,
      frustumCulled: 1024,
      unknownBounds: 0,
    });
    expect(roots.map((group) => group.filter((root) => root.visible).length)).toEqual([
      512, 0, 0, 0,
    ]);
    internal.threeEngine.camera.lookAt(300, 0, -70);
    const turned = internal.updateLod();
    expect(turned).toEqual({ ...forward, frustumCulled: 512 });
    expect(roots.map((group) => group.filter((root) => root.visible).length)).toEqual([
      0, 512, 0, 512,
    ]);
    expect(boundsReads).toHaveBeenCalledTimes(1);
    console.info('[LOD 2048 实体]', { forward, turned });
    geometry.dispose();
  });

  it('融合模式在不同纬度使用 ENU 相机；相交边界保留，未知和 Cesium 实体绕过', () => {
    const { internal } = viewerWith({ load: vi.fn(), unref: vi.fn() });
    const register = (id: string, root: THREE.Object3D, overrides: Partial<TwinEntity> = {}) => {
      const instance = model(id, 0, 0);
      internal.entityManager.register({
        id,
        instance,
        engine: 'THREE',
        layerId: instance.layerId,
        modelStatus: 'ready',
        visible: true,
        threeObject: root,
        modelUrl: 'high.glb',
        ...overrides,
      });
      return root;
    };
    const box = (x: number, z: number) => {
      const root = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
      root.position.set(x, 0, z);
      return root;
    };
    const edge = register('edge', box(7, -10));
    edge.scale.set(-2, 1, 0.5);
    edge.rotation.z = Math.PI / 4;
    const outside = register('outside', box(15, -10));
    const loading = register('loading', box(30, -2500), { modelStatus: 'loading' });
    const unknown = register('unknown', new THREE.Group());
    const placeholder = register('placeholder', box(30, -2500), { modelStatus: 'placeholder' });
    const caster = box(1000, -10);
    caster.castShadow = true;
    register('shadow', caster);
    const native = { show: true };
    for (const type of [ComponentType.POI, ComponentType.TERRAIN, ComponentType.TILES_3D]) {
      const instance = model(type, 0, -2500);
      instance.componentType = type;
      const cesiumRef = { show: true };
      internal.entityManager.register({
        id: type,
        instance,
        engine: 'CESIUM',
        layerId: null,
        visible: true,
        cesiumRef,
      });
    }
    for (const latitude of [0, 39.9, -60]) {
      const anchor = { longitude: 116.4, latitude, height: 12 };
      const enu = CoordinateTransform.enuMatrixAt(anchor);
      const toEcef = (vector: THREE.Vector3, isDirection: boolean) => {
        const ecef = isDirection ? vector.transformDirection(enu) : vector.applyMatrix4(enu);
        return new Cesium.Cartesian3(ecef.x, ecef.y, ecef.z);
      };
      const cesiumCamera = {
        positionWC: toEcef(new THREE.Vector3(), false),
        directionWC: toEcef(new THREE.Vector3(0, 0, -1), true),
        upWC: toEcef(new THREE.Vector3(0, 1, 0), true),
        frustum: new Cesium.PerspectiveFrustum({
          fov: Math.PI / 3,
          aspectRatio: 1,
          near: 0.1,
          far: 5000,
        }),
      };
      new CameraSync(
        { camera: cesiumCamera } as Cesium.Viewer,
        internal.threeEngine.camera,
        anchor,
      ).sync();
      const stats = internal.updateLod();
      expect(stats.unknownBounds).toBe(2);
      expect(
        [edge, outside, loading, unknown, placeholder, caster].map((root) => root.visible),
      ).toEqual([true, false, true, true, true, true]);
      expect(internal.entityManager.byEngine('CESIUM').map((entity) => entity.cesiumRef)).toEqual([
        native,
        native,
        native,
      ]);
    }
    // 同一根平移后下一轮使用新世界矩阵，不沿用剔除前的盒子。
    outside.position.x = 0;
    internal.updateLod();
    expect(outside.visible).toBe(true);
  });

  it('Cesium 对焦使用偏心包围盒中心和真实半径，窄视场拉大距离', () => {
    const viewer = new TwinViewer({
      container: {} as HTMLElement,
      config: JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG)),
    });
    const flyToBoundingSphere = vi.fn();
    const internal = viewer as unknown as {
      anchor: { longitude: number; latitude: number; height: number };
      cesiumEngine: {
        viewer: {
          camera: {
            flyToBoundingSphere: typeof flyToBoundingSphere;
            frustum: { fov: number; aspectRatio: number };
          };
          flyTo: () => void;
        };
      };
      entityManager: { register: (entity: unknown) => void };
    };
    const aspect = 0.25;
    internal.cesiumEngine = {
      viewer: {
        camera: {
          flyToBoundingSphere,
          frustum: { fov: DEFAULT_VERTICAL_FOV, aspectRatio: aspect },
        },
        flyTo: () => undefined,
      },
    };
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(10, 0, 0);
    root.add(mesh);
    internal.entityManager.register({
      id: 'offset-model',
      instance: { componentType: ComponentType.MODEL_3D, componentConfig: {}, position: {} },
      engine: 'THREE',
      threeObject: root,
      visible: true,
    });
    for (const latitude of [0, 39.9, -60]) {
      internal.anchor = { longitude: 116.4, latitude, height: 10 };
      expect(viewer.fitToEntity('offset-model', 1.2)).toBe(true);
      const [sphere, options] = flyToBoundingSphere.mock.calls.at(-1)!;
      const actual = Cesium.Cartographic.fromCartesian(sphere.center);
      const expected = CoordinateTransform.localToWgs84(
        new THREE.Vector3(10, 0, 0),
        internal.anchor,
      );
      expect(Cesium.Math.toDegrees(actual.longitude)).toBeCloseTo(expected.longitude, 6);
      expect(Cesium.Math.toDegrees(actual.latitude)).toBeCloseTo(expected.latitude, 6);
      expect(actual.height).toBeCloseTo(expected.height, 2);
      expect(sphere.radius).toBeCloseTo(Math.sqrt(3));
      expect(options.offset.range).toBeCloseTo(
        focusDistance(Math.sqrt(3), DEFAULT_VERTICAL_FOV, aspect),
      );
      expect(options.offset.range).toBeGreaterThan(
        focusDistance(Math.sqrt(3), DEFAULT_VERTICAL_FOV, 1),
      );
    }
  });
});

describe('拾取区分点击和拖拽', () => {
  function fakeContainer() {
    const listeners = new Map<string, Array<(event: Event) => void>>();
    return {
      addEventListener(type: string, fn: (event: Event) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (event: Event) => void) {
        listeners.set(
          type,
          (listeners.get(type) ?? []).filter((item) => item !== fn),
        );
      },
      getBoundingClientRect() {
        return {
          left: 0,
          top: 0,
          width: 200,
          height: 100,
          right: 200,
          bottom: 100,
          x: 0,
          y: 0,
          toJSON() {
            return {};
          },
        };
      },
      dispatch(type: string, init: Record<string, unknown>) {
        for (const fn of listeners.get(type) ?? []) fn(init as unknown as Event);
      },
    };
  }

  it('移动超过 4px 的抬起不发 click，原地点击仍然拾取', () => {
    const el = fakeContainer();
    const onPick = vi.fn();
    const picker = new Picker({
      container: el as unknown as HTMLElement,
      threeScene: new THREE.Scene(),
      threeCamera: new THREE.PerspectiveCamera(),
      getEntityIdByObject: () => undefined,
      onPick,
    });
    picker.attach();
    el.dispatch('pointerdown', { clientX: 10, clientY: 10 });
    el.dispatch('pointermove', { clientX: 40, clientY: 10, buttons: 1 });
    el.dispatch('click', { clientX: 40, clientY: 10 });
    expect(onPick).not.toHaveBeenCalled();

    el.dispatch('pointerdown', { clientX: 12, clientY: 12 });
    el.dispatch('pointermove', { clientX: 13, clientY: 12, buttons: 1 });
    el.dispatch('click', { clientX: 13, clientY: 12 });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0]).toBe('click');
    expect(onPick.mock.calls[0][1].entityId).toBeUndefined();
    picker.detach();
  });
});

describe('P0 回归：旋转与视场', () => {
  it('Cesium 水平 fov 转换成竖直视场', () => {
    const vertical = toVerticalFov(Math.PI / 3, 16 / 9);
    expect((vertical * 180) / Math.PI).toBeCloseTo(36, 0);
    expect(toVerticalFov(Math.PI / 3, 16 / 9, Math.PI / 5)).toBeCloseTo(Math.PI / 5);
  });

  it('只把 ±90 单轴旋转视为历史 Y-up 转换', () => {
    expect(isLegacyYUpRotation({ x: 90, y: 0, z: 0 })).toBe(true);
    expect(isLegacyYUpRotation({ x: -90, y: 0, z: 0 })).toBe(true);
    expect(isLegacyYUpRotation({ x: 0, y: 0, z: 0 })).toBe(false);
    expect(isLegacyYUpRotation({ x: 45, y: 0, z: 0 })).toBe(false);
    expect(isLegacyYUpRotation(undefined)).toBe(false);
  });
});

describe('P0 回归：3D Tiles 1.1 内容', () => {
  const respond = (json: unknown) => ({
    ok: true,
    status: 200,
    json: async () => json,
  });

  it('识别 contents 数组中的内容地址', async () => {
    const fetchImpl = vi.fn(async (input: string) =>
      input.endsWith('content.glb')
        ? respond({})
        : respond({
            asset: { version: '1.1' },
            root: { contents: [{ uri: './content.glb' }] },
          }),
    );
    const result = await probeTileset('http://example.test/park/tileset.json', fetchImpl as never);
    expect(result.playable).toBe(true);
  });

  it('隐式切片模板跳过 HEAD，交给 Cesium 解析', async () => {
    const fetchImpl = vi.fn(async () =>
      respond({
        asset: { version: '1.1' },
        root: { implicitTiling: { subtreeLevels: 2 }, contents: [{ uri: '{level}/{x}/{y}.glb' }] },
      }),
    );
    const result = await probeTileset('http://example.test/park/tileset.json', fetchImpl as never);
    expect(result.playable).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
