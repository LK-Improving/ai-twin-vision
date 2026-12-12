import { describe, it, expect, vi } from 'vitest';
import * as Cesium from 'cesium';
import * as THREE from 'three';
import {
  ComponentType,
  DEFAULT_ENGINE_CONFIG,
  type SceneComponentInstance,
} from '@dt/shared-types';
import {
  extractOverviewPois,
  resolvePoiCartographic,
  resolveOverviewBaseTileUrl,
  toOlCoordinate,
  fromOlCoordinate,
  buildFlyToViewForPoi,
} from '../ol/poi-projection';
import { CoordinateTransform } from '../fusion/coordinate';
import { DEFAULT_VERTICAL_FOV, focusDistance } from '../three/framing';
import { TwinViewer } from '../core/twin-viewer';
import { CesiumEngine } from '../cesium/cesium-engine';

function makeComp(overrides: Partial<SceneComponentInstance> = {}): SceneComponentInstance {
  return {
    id: 'poi-1',
    sceneId: 'scene-1',
    componentId: 'comp-poi',
    componentType: ComponentType.POI,
    name: '一号机组',
    componentConfig: { label: '一号机组', color: '#00eaff' },
    position: {
      cartographic: { longitude: 116.3974, latitude: 39.9093, height: 45 },
    },
    layerId: null,
    sortOrder: 0,
    visible: true,
    ...overrides,
  };
}

describe('阶段 5：OpenLayers POI 坐标投影与提取一致性', () => {
  it('toOlCoordinate 与 fromOlCoordinate 在多纬度下往返一致', () => {
    const samples = [
      { longitude: 116.3974, latitude: 39.9093 },
      { longitude: 121.4737, latitude: 31.2304 },
      { longitude: 0, latitude: 0 },
      { longitude: -74.006, latitude: 40.7128 },
      { longitude: 139.6917, latitude: 35.6895 },
    ];
    for (const s of samples) {
      const mercator = toOlCoordinate(s.longitude, s.latitude);
      const back = fromOlCoordinate(mercator);
      expect(back.longitude).toBeCloseTo(s.longitude, 6);
      expect(back.latitude).toBeCloseTo(s.latitude, 6);
    }
  });

  it('resolvePoiCartographic 优先取 position.cartographic，其次 componentConfig，最后局部 ENU 换算', () => {
    const anchor = { longitude: 116.4, latitude: 39.9, height: 10 };

    const c1 = resolvePoiCartographic(
      makeComp({
        position: { cartographic: { longitude: 116.41, latitude: 39.91, height: 20 } },
        componentConfig: { longitude: 120, latitude: 30, height: 5 },
      }),
      anchor,
    );
    expect(c1).toEqual({ longitude: 116.41, latitude: 39.91, height: 20 });

    const c2 = resolvePoiCartographic(
      makeComp({
        position: {},
        componentConfig: { longitude: 121.47, latitude: 31.23, height: 12 },
      }),
      anchor,
    );
    expect(c2).toEqual({ longitude: 121.47, latitude: 31.23, height: 12 });

    const targetWgs84 = { longitude: 116.405, latitude: 39.904, height: 35 };
    const local = CoordinateTransform.wgs84ToLocal(targetWgs84, anchor);
    const c3 = resolvePoiCartographic(
      makeComp({
        position: { position: { x: local.x, y: local.y, z: local.z } },
        componentConfig: {},
      }),
      anchor,
    );
    expect(c3).not.toBeNull();
    expect(c3!.longitude).toBeCloseTo(targetWgs84.longitude, 6);
    expect(c3!.latitude).toBeCloseTo(targetWgs84.latitude, 6);
    expect(c3!.height).toBeCloseTo(targetWgs84.height, 2);

    const invalid = resolvePoiCartographic(
      makeComp({
        position: { cartographic: { longitude: 200, latitude: 95, height: 0 } },
        componentConfig: {},
      }),
      anchor,
    );
    expect(invalid).toBeNull();
  });

  it('extractOverviewPois 过滤非 POI、隐藏项、隐藏图层，并优先使用引擎实时解算坐标', () => {
    const list: SceneComponentInstance[] = [
      makeComp({
        id: 'poi-visible',
        layerId: 'layer-gis',
        componentConfig: { label: '主变电站', color: '#22c55e' },
      }),
      makeComp({ id: 'poi-hidden', visible: false }),
      makeComp({
        id: 'poi-hidden-layer',
        layerId: 'layer-off',
        componentConfig: { label: '隐藏图层点' },
      }),
      makeComp({
        id: 'poi-attached',
        position: {},
        componentConfig: {
          label: '绑定模型点',
          parentId: 'model-1',
          localOffset: { x: 0, y: 10, z: 0 },
        },
      }),
      makeComp({
        id: 'model-1',
        componentType: ComponentType.MODEL_3D,
        componentConfig: { url: '/static/a.glb' },
      }),
      makeComp({
        id: 'poi-invalid',
        position: {},
        componentConfig: { label: '无坐标点' },
      }),
    ];

    const resolvedPositions = new Map([
      ['poi-attached', { longitude: 116.405, latitude: 39.915, height: 60 }],
    ]);

    const visiblePois = extractOverviewPois(list, {
      layers: [
        { id: 'layer-gis', visible: true },
        { id: 'layer-off', visible: false },
      ],
      resolvedPositions,
    });
    expect(visiblePois.map((p) => p.id)).toEqual(['poi-visible', 'poi-attached']);
    expect(visiblePois[1]).toMatchObject({
      id: 'poi-attached',
      longitude: 116.405,
      latitude: 39.915,
      height: 60,
    });

    const allPois = extractOverviewPois(list, { includeHidden: true, resolvedPositions });
    expect(allPois.map((p) => p.id)).toEqual([
      'poi-visible',
      'poi-hidden',
      'poi-hidden-layer',
      'poi-attached',
    ]);
  });

  it('resolveOverviewBaseTileUrl 仅复用已启用的 XYZ 图层，否则返回 null 走离线经纬网', () => {
    const cfg = JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG));
    cfg.cesium.imageryLayers = [
      { id: 'ion-1', name: 'Ion', provider: 'ION', assetId: 2, show: true },
      {
        id: 'xyz-off',
        name: 'Hidden',
        provider: 'XYZ',
        url: 'https://a.example/{z}/{x}/{y}.png',
        show: false,
      },
      {
        id: 'xyz-on',
        name: 'Active',
        provider: 'XYZ',
        url: 'https://tiles.example/{z}/{x}/{y}.png',
        show: true,
      },
    ];
    expect(resolveOverviewBaseTileUrl(cfg)).toBe('https://tiles.example/{z}/{x}/{y}.png');

    cfg.cesium.imageryLayers = [
      { id: 'ion-1', name: 'Ion', provider: 'ION', assetId: 2, show: true },
    ];
    expect(resolveOverviewBaseTileUrl(cfg)).toBeNull();
  });

  it('buildFlyToViewForPoi 对相机纬度做南向回退补偿，保证 -45° 俯角注视目标 POI', () => {
    const view = buildFlyToViewForPoi({ longitude: 116.4, latitude: 39.9, height: 100 }, 450);
    expect(view.longitude).toBe(116.4);
    expect(view.latitude!).toBeLessThan(39.9);
    expect(view.latitude!).toBeCloseTo(39.9 - (450 * Math.SQRT1_2) / 111320, 6);
    expect(view.height).toBe(Math.round(100 + 450 * Math.SQRT1_2));
    expect(view.pitch).toBe(-45);
    expect(view.heading).toBe(0);
  });

  it('TwinViewer.focusPoi 优先使用 flyToBoundingSphere 注视目标并支持关闭高亮，无该 API 时回退 flyTo', () => {
    const viewer = new TwinViewer({
      container: {} as HTMLElement,
      config: JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG)),
    });
    const flyToBoundingSphere = vi.fn();
    const highlightSpy = vi.spyOn(viewer, 'highlight').mockImplementation(() => {});

    const internal = viewer as unknown as {
      cesiumEngine: { viewer: { camera: { flyToBoundingSphere?: typeof flyToBoundingSphere } } };
      entityManager: { register: (e: unknown) => void };
    };
    internal.cesiumEngine = { viewer: { camera: { flyToBoundingSphere } } };
    internal.entityManager.register({
      id: 'poi-1',
      instance: makeComp({
        id: 'poi-1',
        position: { cartographic: { longitude: 116.3974, latitude: 39.9093, height: 80 } },
      }),
      engine: 'CESIUM',
      visible: true,
    });

    expect(viewer.focusPoi('poi-1')).toBe(true);
    expect(flyToBoundingSphere).toHaveBeenCalledTimes(1);
    const [sphere, opts] = flyToBoundingSphere.mock.calls[0];
    expect(sphere).toBeInstanceOf(Cesium.BoundingSphere);
    expect(opts.duration).toBe(1.2);
    expect(opts.offset.range).toBe(450);
    expect(highlightSpy).toHaveBeenCalledWith('poi-1', '#00eaff');

    // highlight: false 时仅定位不覆盖告警高亮
    flyToBoundingSphere.mockClear();
    highlightSpy.mockClear();
    expect(viewer.focusPoi('poi-1', undefined, 1.2, { highlight: false })).toBe(true);
    expect(flyToBoundingSphere).toHaveBeenCalledTimes(1);
    expect(highlightSpy).not.toHaveBeenCalled();

    // 无 flyToBoundingSphere 时回退到南向补偿的 flyTo
    const flyToSpy = vi.spyOn(viewer, 'flyTo').mockImplementation(() => {});
    internal.cesiumEngine = { viewer: { camera: {} } };
    expect(
      viewer.focusPoi('poi-missing', { longitude: 121.4737, latitude: 31.2304, height: 20 }),
    ).toBe(true);
    expect(flyToSpy).toHaveBeenCalledTimes(1);
    expect(flyToSpy.mock.calls[0][0].latitude).toBeLessThan(31.2304);
  });

  it('flyToEntity 将 Three 模型坐标作为注视中心，Cesium 实体仍使用原有定位', () => {
    const viewer = new TwinViewer({
      container: {} as HTMLElement,
      config: JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG)),
    });
    const flyToBoundingSphere = vi.fn();
    const flyTo = vi.fn();
    const internal = viewer as unknown as {
      anchor: { longitude: number; latitude: number; height: number };
      cesiumEngine: {
        viewer: {
          camera: { flyToBoundingSphere: typeof flyToBoundingSphere };
          flyTo: typeof flyTo;
        };
      };
      entityManager: { register: (entity: unknown) => void };
    };
    internal.cesiumEngine = { viewer: { camera: { flyToBoundingSphere }, flyTo } };
    const object = new THREE.Object3D();
    object.position.set(100, 200, 30);
    internal.entityManager.register({
      id: 'model',
      instance: makeComp(),
      engine: 'THREE',
      threeObject: object,
      visible: true,
    });
    for (const latitude of [0, 39.9, -60]) {
      internal.anchor = { longitude: 116.4, latitude, height: 10 };
      viewer.flyToEntity('model', 1);
      const [sphere, options] = flyToBoundingSphere.mock.calls.at(-1)!;
      const actual = Cesium.Cartographic.fromCartesian(sphere.center);
      const expected = CoordinateTransform.localToWgs84(object.position, internal.anchor);
      expect(Cesium.Math.toDegrees(actual.longitude)).toBeCloseTo(expected.longitude, 7);
      expect(Cesium.Math.toDegrees(actual.latitude)).toBeCloseTo(expected.latitude, 7);
      expect(actual.height).toBeCloseTo(expected.height, 2);
      expect(options.offset.pitch).toBeCloseTo(Cesium.Math.toRadians(-45));
      expect(sphere.radius).toBeCloseTo(1);
      expect(options.offset.range).toBeCloseTo(focusDistance(1, DEFAULT_VERTICAL_FOV, 1));
      expect(options.duration).toBe(1);
    }
    const cesiumRef = {};
    internal.entityManager.register({
      id: 'cesium',
      instance: makeComp(),
      engine: 'CESIUM',
      cesiumRef,
      visible: true,
    });
    viewer.flyToEntity('cesium', 3);
    expect(flyTo).toHaveBeenCalledWith(cesiumRef, { duration: 3 });
  });

  it('TwinViewer.clearHighlight 能将未设置初始 billboard.color 的 POI 还原回白色而非永久残留高亮色', () => {
    const viewer = new TwinViewer({
      container: {} as HTMLElement,
      config: JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG)),
    });
    const fakeEntity = {
      id: 'poi-color-test',
      billboard: { color: undefined as unknown },
      label: { fillColor: undefined as unknown },
    };
    const internal = viewer as unknown as {
      entityManager: { register: (e: unknown) => void };
    };
    internal.entityManager.register({
      id: 'poi-color-test',
      instance: makeComp({ id: 'poi-color-test' }),
      engine: 'CESIUM',
      cesiumRef: fakeEntity,
      visible: true,
    });

    viewer.highlight('poi-color-test', '#00eaff');
    expect(fakeEntity.billboard.color).toEqual(Cesium.Color.fromCssColorString('#00eaff'));

    viewer.clearHighlight();
    expect(fakeEntity.billboard.color).toEqual(Cesium.Color.WHITE);
    expect(fakeEntity.label.fillColor).toEqual(Cesium.Color.WHITE);
  });

  it('CesiumEngine.setOverviewView 在非北向垂直俯视时保持原朝向而不跳回正北', () => {
    const ellipsoid = Cesium.Ellipsoid.WGS84;
    const camera = new Cesium.Camera({
      mapProjection: new Cesium.GeographicProjection(ellipsoid),
      mode: Cesium.SceneMode.SCENE3D,
      drawingBufferWidth: 800,
      drawingBufferHeight: 600,
      canvas: { clientWidth: 800, clientHeight: 600 },
    } as never);
    const origin = Cesium.Cartographic.fromDegrees(18.15, 68.04, 0);
    camera.setView({
      destination: ellipsoid.cartographicToCartesian(
        new Cesium.Cartographic(origin.longitude, origin.latitude, 450),
      ),
      orientation: { heading: Cesium.Math.toRadians(90), pitch: -Math.PI / 2, roll: 0 },
    });
    const engine = new CesiumEngine({
      container: {} as HTMLElement,
      config: JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG.cesium)),
      cesiumBaseUrl: '/cesium/',
    });
    const scene = {
      mode: Cesium.SceneMode.SCENE3D,
      canvas: { clientWidth: 800, clientHeight: 600 },
      globe: { ellipsoid, show: false, getHeight: () => 0, pick: () => undefined },
      requestRender: vi.fn(),
    };
    (engine as unknown as { viewer: unknown }).viewer = {
      camera,
      scene,
      isDestroyed: () => false,
    };

    const before = engine.getOverviewView()!;
    expect(before).not.toBeNull();
    expect(
      engine.setOverviewView(
        { longitude: 18.25, latitude: 68.04, metersPerPixel: before.metersPerPixel },
        vi.fn(),
      ),
    ).toBe(true);

    expect(Cesium.Math.toDegrees(camera.heading)).toBeCloseTo(90, 2);
    expect(Cesium.Math.toDegrees(camera.pitch)).toBeCloseTo(-90, 2);
    const after = engine.getOverviewView()!;
    expect(after.longitude).toBeCloseTo(18.25, 4);
    expect(after.latitude).toBeCloseTo(68.04, 4);
    expect(after.metersPerPixel).toBeCloseTo(before.metersPerPixel, 3);
  });
});
