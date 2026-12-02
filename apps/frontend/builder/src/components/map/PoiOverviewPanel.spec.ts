// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { OlOverviewMap, type OverviewPoiItem } from '@dt/rendering-engine';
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
