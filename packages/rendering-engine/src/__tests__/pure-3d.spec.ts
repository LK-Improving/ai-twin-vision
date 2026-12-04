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
    const added: THREE.Object3D[] = [];
    const internal = viewer as unknown as {
      ready: boolean;
      threeEngine: {
        scene: { add: (obj: THREE.Object3D) => void; remove: () => void };
        setOutlineTarget: () => void;
        camera: THREE.PerspectiveCamera;
      };
      modelLoader: typeof loader;
      lodController: LodController;
      entityManager: { register: (entity: unknown) => void; get: (id: string) => unknown };
      updateLod: () => void;
    };
    internal.ready = true;
    internal.threeEngine = {
      scene: {
        add: (obj) => added.push(obj),
        remove: () => undefined,
      },
      setOutlineTarget: () => undefined,
      camera: new THREE.PerspectiveCamera(),
    };
    internal.modelLoader = loader;
    internal.lodController = new LodController(DEFAULT_LOD_CONFIG);
    return { viewer, internal, added };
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

  it('隐藏实体不会被 LOD 重新显示，偏心包围盒按中心而不是原点选层级', () => {
    const loaded: string[] = [];
    const { viewer, internal } = viewerWith({
      load: (url) => {
        loaded.push(url);
        return new Promise<THREE.Object3D>(() => undefined);
      },
      unref: () => undefined,
    });
    const hidden = new THREE.Object3D();
    hidden.visible = true;
    internal.entityManager.register({
      id: 'hidden',
      instance: {
        componentConfig: { lodLevels: { HIGH: 'high.glb', LOW: 'low.glb' } },
        position: {},
      },
      engine: 'THREE',
      visible: false,
      threeObject: hidden,
      currentDetail: 'HIGH',
    });
    internal.updateLod();
    expect(hidden.visible).toBe(false);
    expect(loaded).toEqual([]);

    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(1000, 0, 0);
    root.add(mesh);
    internal.entityManager.register({
      id: 'offset',
      instance: {
        componentConfig: {
          lodLevels: { HIGH: 'high.glb', MEDIUM: 'med.glb', LOW: 'low.glb' },
        },
        position: {},
      },
      engine: 'THREE',
      visible: true,
      threeObject: root,
      currentDetail: 'HIGH',
    });
    internal.updateLod();
    expect(loaded).toEqual(['low.glb']);
    void viewer;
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
