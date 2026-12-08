// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { resetComputeClient } from '@dt/data-processor';
import {
  OlOverviewMap,
  type OverviewCamera,
  type OverviewPoiItem,
  type OverviewView,
} from '@dt/rendering-engine';
import {
  ComponentType,
  DEFAULT_ENGINE_CONFIG,
  type SceneComponentInstance,
} from '@dt/shared-types';
import PoiOverviewPanel from './PoiOverviewPanel.vue';

function makePoi(
  id: string,
  label: string,
  longitude: number,
  latitude: number,
  height = 30,
): SceneComponentInstance {
  return {
    id,
    sceneId: 'scene-test',
    componentId: 'comp-poi',
    componentType: ComponentType.POI,
    name: label,
    componentConfig: { label, color: '#00eaff' },
    position: { cartographic: { longitude, latitude, height } },
    layerId: null,
    sortOrder: 0,
    visible: true,
  };
}

describe('阶段 5：OpenLayers 二维总览生命周期、定位与资源释放', () => {
  let observeSpy = vi.fn();
  let disconnectSpy = vi.fn();
  const OriginalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    observeSpy = vi.fn();
    disconnectSpy = vi.fn();
    globalThis.ResizeObserver = class MockResizeObserver {
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = OriginalResizeObserver;
  });

  it('OlOverviewMap 要素坐标与输入 WGS84 一致，反复创建销毁 10 次无 DOM/观察器泄漏', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);

    const pois: OverviewPoiItem[] = [
      {
        id: 'p1',
        name: '东区配电房',
        label: '东区配电房',
        color: '#00eaff',
        longitude: 116.3974,
        latitude: 39.9093,
        height: 25,
        visible: true,
      },
      {
        id: 'p2',
        name: '西区泵站',
        label: '西区泵站',
        color: '#22c55e',
        longitude: 116.4088,
        latitude: 39.9151,
        height: 18,
        visible: true,
      },
    ];

    try {
      for (let i = 0; i < 10; i += 1) {
        const map = new OlOverviewMap({
          container,
          pois,
        });
        expect(map.isDisposed).toBe(false);
        expect(map.getPoiCount()).toBe(2);

        const coords = map.getFeatureCoordinates();
        expect(coords).toHaveLength(2);
        const byId = new Map(coords.map((c) => [c.id, c]));
        expect(byId.get('p1')?.longitude).toBeCloseTo(116.3974, 6);
        expect(byId.get('p1')?.latitude).toBeCloseTo(39.9093, 6);
        expect(byId.get('p2')?.longitude).toBeCloseTo(116.4088, 6);
        expect(byId.get('p2')?.latitude).toBeCloseTo(39.9151, 6);

        map.destroy();
        // 幂等销毁，二次调用不抛错
        map.destroy();
        expect(map.isDisposed).toBe(true);
        expect(map.getPoiCount()).toBe(0);
        // OpenLayers 销毁后不再残留 .ol-viewport
        expect(container.querySelector('.ol-viewport')).toBeNull();

        // 销毁后再调用方法安全无副作用
        map.setPois(pois);
        map.setSelectedPoi('p1');
        map.fitToPois();
        map.resize();
        expect(map.getPoiCount()).toBe(0);
      }
      expect(observeSpy.mock.calls.length).toBeGreaterThanOrEqual(10);
      expect(disconnectSpy).toHaveBeenCalledTimes(observeSpy.mock.calls.length);
    } finally {
      container.remove();
    }
  });

  it('PoiOverviewPanel 展示同源 POI，点击触发 select-poi 定位事件，反复挂载卸载干净释放', async () => {
    const components: SceneComponentInstance[] = [
      makePoi('poi-a', '一号风机', 116.3974, 39.9093, 50),
      makePoi('poi-b', '二号风机', 116.412, 39.921, 60),
    ];

    for (let round = 0; round < 3; round += 1) {
      const wrapper = mount(PoiOverviewPanel, {
        props: {
          components,
          engineConfig: DEFAULT_ENGINE_CONFIG,
        },
      });

      expect(wrapper.find('.ol-count').text()).toBe('2 POI');
      const items = wrapper.findAll('.ol-poi-item');
      expect(items).toHaveLength(2);

      await items[1].trigger('click');
      const emitted = wrapper.emitted('select-poi');
      expect(emitted).toBeTruthy();
      expect(emitted?.[0]?.[0]).toMatchObject({
        id: 'poi-b',
        label: '二号风机',
        longitude: 116.412,
        latitude: 39.921,
        height: 60,
      });

      wrapper.unmount();
    }

    expect(observeSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(disconnectSpy).toHaveBeenCalledTimes(observeSpy.mock.calls.length);
  });

  it('忽略旧锚点的批量结果，使用最新模型绑定位置并保留选中', async () => {
    const finish: Array<(longitude: number) => void> = [];
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: { data: unknown }) => void;
        postMessage(message: { id: number; channel: string; items: Array<{ id: string }> }) {
          finish.push((longitude) =>
            this.onmessage?.({
              data: {
                channel: message.channel,
                id: message.id,
                ok: true,
                results: message.items.map(({ id }) => ({
                  id,
                  cartographic: { longitude, latitude: 30, height: 0 },
                })),
              },
            }),
          );
        }
        terminate() {}
      },
    );
    const config = structuredClone(DEFAULT_ENGINE_CONFIG);
    config.threejs.anchor = { longitude: 10, latitude: 30, height: 0 };
    const local = makePoi('local', '局部点', 0, 0);
    local.position = { position: { x: 100, y: 0, z: 0 } };
    const wrapper = mount(PoiOverviewPanel, {
      props: { components: [local], engineConfig: config, selectedPoiId: local.id },
    });
    try {
      await wrapper.setProps({
        engineConfig: {
          ...config,
          threejs: { ...config.threejs, anchor: { longitude: 20, latitude: 30, height: 0 } },
        },
      });
      expect(finish).toHaveLength(2);
      finish[1](20.001);
      await flushPromises();
      expect(wrapper.get('.ol-poi-item').classes()).toContain('active');
      expect(wrapper.get('.ol-poi-coord').text()).toContain('20.0010');
      finish[0](10.001);
      await flushPromises();
      expect(wrapper.get('.ol-poi-coord').text()).toContain('20.0010');
      await wrapper.setProps({
        resolvedPositions: new Map([[local.id, { longitude: 30, latitude: 30, height: 0 }]]),
      });
      expect(wrapper.get('.ol-poi-coord').text()).toContain('30.0000');
      expect(finish).toHaveLength(2);
    } finally {
      wrapper.unmount();
      resetComputeClient();
      vi.unstubAllGlobals();
    }
  });

  it('合并地图同帧视图变化，忽略相机回声并在销毁时取消待处理更新', async () => {
    const map = new OlOverviewMap({
      container: document.createElement('div'),
      pois: [
        {
          id: 'p',
          name: 'p',
          label: 'p',
          color: '#fff',
          longitude: 18,
          latitude: 68,
          height: 0,
          visible: true,
        },
      ],
    });
    let current: OverviewView | null = { longitude: 18, latitude: 67, metersPerPixel: 5 };
    let changed: (() => void) | undefined;
    const unsubscribe = vi.fn(() => {
      changed = undefined;
    });
    const camera: OverviewCamera = {
      hasOverviewCamera: true,
      getOverviewView: () => current,
      setOverviewView: vi.fn((view) => {
        // 模拟三维端裁剪造成的比例差，后续不能再反推地图并触发第二次写入。
        current = { ...view, metersPerPixel: view.metersPerPixel * 2 };
        changed?.();
        return true;
      }),
      onOverviewCameraChange: (handler) => {
        changed = handler;
        return unsubscribe;
      },
    };
    const frame = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    try {
      map.connectCamera(camera);
      await frame();
      expect(camera.setOverviewView).not.toHaveBeenCalled();

      map.centerOnPoi('p', 14);
      map.centerOnPoi('p', 15);
      await frame();
      expect(camera.setOverviewView).toHaveBeenCalledTimes(1);
      expect(camera.setOverviewView).toHaveBeenLastCalledWith({
        longitude: expect.closeTo(18),
        latitude: expect.closeTo(68),
        metersPerPixel: expect.closeTo(1.79, 1),
      });
      changed?.();
      await frame();
      expect(camera.setOverviewView).toHaveBeenCalledTimes(1);

      current = null; // 朝天时没有有效地表注视点
      changed?.();
      current = { longitude: 179.9, latitude: 86, metersPerPixel: 2 };
      changed?.();
      await frame();
      expect(camera.setOverviewView).toHaveBeenCalledTimes(1);

      // 跨 180° 经线多圈平移后，等价经度（550° 与 -170°）应视为同一视图，不回弹拉回主世界
      const view = (
        map as unknown as { view: { setCenter: (c: number[]) => void; getCenter: () => number[] } }
      ).view;
      view.setCenter([(550 * 20037508.34) / 180, 0]);
      await frame();
      const setCalls = (camera.setOverviewView as ReturnType<typeof vi.fn>).mock.calls;
      const writesAfterWrap = setCalls.length;
      const lastWritten = setCalls[writesAfterWrap - 1][0] as OverviewView;
      const wrappedX = view.getCenter()[0];
      current = { longitude: -170, latitude: 0, metersPerPixel: lastWritten.metersPerPixel };
      changed?.();
      await frame();
      expect(view.getCenter()[0]).toBeCloseTo(wrappedX, 3);
      expect(camera.setOverviewView).toHaveBeenCalledTimes(writesAfterWrap);

      map.centerOnPoi('p', 16);
      map.destroy();
      await frame();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(camera.setOverviewView).toHaveBeenCalledTimes(writesAfterWrap);
    } finally {
      map.destroy();
    }
  });

  it('PoiOverviewPanel 无 POI 时显示空态提示，隐藏图层与实时解算坐标同步生效', async () => {
    const wrapper = mount(PoiOverviewPanel, {
      props: {
        components: [],
        engineConfig: DEFAULT_ENGINE_CONFIG,
      },
    });
    expect(wrapper.find('.ol-count').text()).toBe('0 POI');
    expect(wrapper.find('.ol-empty-tip').exists()).toBe(true);

    // 异步新增 POI 且其中一个所属图层被隐藏、另一个依赖引擎实时解算坐标
    const cfg = JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG));
    cfg.layers = [
      { id: 'layer-on', name: '显示层', type: 'POI', visible: true },
      { id: 'layer-off', name: '隐藏层', type: 'POI', visible: false },
    ];
    await wrapper.setProps({
      engineConfig: cfg,
      components: [
        { ...makePoi('poi-hidden-layer', '隐藏点', 116.4, 39.9), layerId: 'layer-off' },
        {
          ...makePoi('poi-attached', '跟随模型点', 0, 0),
          layerId: 'layer-on',
          position: {},
          componentConfig: {
            label: '跟随模型点',
            parentId: 'm1',
            localOffset: { x: 0, y: 5, z: 0 },
          },
        },
      ],
      resolvedPositions: new Map([
        ['poi-attached', { longitude: 121.4737, latitude: 31.2304, height: 25 }],
      ]),
    });

    expect(wrapper.find('.ol-count').text()).toBe('1 POI');
    expect(wrapper.find('.ol-empty-tip').exists()).toBe(false);
    expect(wrapper.find('.ol-poi-label').text()).toBe('跟随模型点');
    expect(wrapper.find('.ol-poi-coord').text()).toContain('121.4737');

    wrapper.unmount();
  });
});
