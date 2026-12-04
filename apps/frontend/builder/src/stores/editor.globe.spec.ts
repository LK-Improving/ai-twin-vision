// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { DEFAULT_ENGINE_CONFIG, type SceneDetail } from '@dt/shared-types';
import { getSceneDetailApi, updateSceneApi } from '@/services/api/scene';
import { useEditorStore } from '@/stores/editor';
import { deepClone } from '@/views/editor/utils/object';

vi.mock('@/services/request', () => ({
  http: { get: vi.fn().mockRejectedValue(new Error('offline')) },
}));

vi.mock('@/services/api/scene', () => ({
  getSceneDetailApi: vi.fn(),
  updateSceneApi: vi.fn(async () => ({ id: 'scene-1' })),
  publishSceneApi: vi.fn(),
}));

describe('地球开关与纯三维', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('关闭地球停用 Cesium 但保留底图，开启后恢复', () => {
    const store = useEditorStore();
    const imagery = store.engineConfig.cesium.imageryLayers.map((layer) => layer.url);
    store.setGlobeEnabled(false);
    expect(store.globeEnabled).toBe(false);
    expect(store.engineConfig.cesium.enabled).toBe(false);
    expect(store.engineConfig.cesium.scene?.globeShow).toBe(false);
    expect(store.engineConfig.cesium.imageryLayers.map((layer) => layer.url)).toEqual(imagery);
    expect(store.engineConfig.threejs.enabled).toBe(true);
    expect(store.canUndo).toBe(true);

    store.setGlobeEnabled(true);
    expect(store.globeEnabled).toBe(true);
    expect(store.engineConfig.cesium.enabled).toBe(true);
    expect(store.engineConfig.cesium.imageryLayers.map((layer) => layer.url)).toEqual(imagery);
  });

  it('旧隐藏地球预设在加载基线里变成纯三维，且不产生撤销', async () => {
    const config = deepClone(DEFAULT_ENGINE_CONFIG);
    config.cesium.enabled = true;
    if (config.cesium.scene) config.cesium.scene.globeShow = false;
    vi.mocked(getSceneDetailApi).mockResolvedValue({
      id: 'scene-1',
      name: '空白画布',
      config,
      components: [],
      layout: { version: '1.0.0', nodes: [], events: [] },
    } as unknown as SceneDetail);
    const store = useEditorStore();
    await store.loadScene('scene-1');
    expect(store.globeEnabled).toBe(false);
    expect(store.engineConfig.cesium.enabled).toBe(false);
    expect(store.engineConfig.cesium.imageryLayers.length).toBeGreaterThan(0);
    expect(store.canUndo).toBe(false);
    expect(store.dirty).toBe(false);
  });

  it('双引擎都关闭时添加模型只打开 Three，并记下聚焦意图', async () => {
    const store = useEditorStore();
    store.engineConfig.cesium.enabled = false;
    if (store.engineConfig.cesium.scene) store.engineConfig.cesium.scene.globeShow = false;
    store.engineConfig.threejs.enabled = false;
    store.resetHistory();
    await store.add3DComponent('model-1');
    expect(store.engineConfig.cesium.enabled).toBe(false);
    expect(store.engineConfig.threejs.enabled).toBe(true);
    expect(store.pendingModelFocusId).toBe(store.components[0]?.id);
    expect(store.canUndo).toBe(true);
  });

  it('新建和复制的三维实例使用 UUID，保存体能通过后端 id 校验', async () => {
    const store = useEditorStore();
    store.sceneId = 'scene-1';
    const componentId = '6f1e7b4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    await store.add3DComponent(componentId);
    store.duplicateNode(store.components[0].id);
    store.addWidget('TEXT');

    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    expect(store.components.map((item) => item.id)).toHaveLength(2);
    expect(new Set(store.components.map((item) => item.id)).size).toBe(2);
    for (const item of store.components) {
      expect(item.id).toMatch(uuidV4);
      expect(item.componentId).toBe(componentId);
    }
    expect(store.page.nodes.at(-1)?.id.startsWith('w_')).toBe(true);

    expect(await store.save()).toBe(true);
    const saved = vi.mocked(updateSceneApi).mock.calls.at(-1)?.[1];
    expect(saved?.components?.map((item) => item.id)).toEqual(
      store.components.map((item) => item.id),
    );
    for (const item of saved?.components ?? []) {
      expect(item.id).toMatch(uuidV4);
      expect(item.componentId).toMatch(uuidV4);
    }
  });

  it('恢复比例只改缩放，贴地和重试只发请求不直接改历史', () => {
    const store = useEditorStore();
    store.components.push({
      id: 'm1',
      sceneId: 's',
      componentId: 'c',
      componentType: 'MODEL_3D',
      name: '模型',
      componentConfig: {},
      position: { position: { x: 1, y: 2, z: 3 }, rotation: { x: 4, y: 5, z: 6 }, scale: 2 },
      layerId: 'layer-model',
      sortOrder: 0,
      visible: true,
      locked: false,
    });
    store.resetHistory();
    store.updateComponent(
      'm1',
      { position: { ...store.components[0].position, scale: 1 } },
      'scale-reset',
    );
    expect(store.components[0].position.scale).toBe(1);
    expect(store.components[0].position.rotation).toEqual({ x: 4, y: 5, z: 6 });
    store.requestModelSnap('m1');
    store.retryModel('m1');
    expect(store.modelSnapTarget).toBe('m1');
    expect(store.modelRetryTarget).toBe('m1');
    expect(store.modelSnapToken).toBe(1);
    expect(store.modelRetryToken).toBe(1);
  });
});
