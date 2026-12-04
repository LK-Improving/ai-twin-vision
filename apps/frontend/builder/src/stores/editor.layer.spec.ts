// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  DEFAULT_ENGINE_CONFIG,
  type SceneDetail,
  type SceneLayer,
  type WidgetNode,
} from '@dt/shared-types';
import { getSceneDetailApi, publishSceneApi, updateSceneApi } from '@/services/api/scene';
import { useEditorStore } from '@/stores/editor';
import { deepClone } from '@/views/editor/utils/object';

vi.mock('@/services/request', () => ({
  http: {
    get: vi.fn().mockRejectedValue(new Error('offline')),
  },
}));

vi.mock('@/services/api/scene', () => ({
  getSceneDetailApi: vi.fn(),
  updateSceneApi: vi.fn(async () => ({ id: 'scene-1', name: '历史场景' })),
  publishSceneApi: vi.fn(async () => ({ version: 'v1', publishToken: 'tok' })),
}));

function node(id: string, extra: Partial<WidgetNode> = {}): WidgetNode {
  return {
    id,
    type: 'TEXT',
    name: id,
    rect: { x: 0, y: 0, width: 80, height: 32 },
    props: {},
    ...extra,
  };
}

function countLayer(nodes: WidgetNode[], layerId: string): number {
  return nodes.reduce((total, item) => {
    const self = item.layerId === layerId ? 1 : 0;
    return total + self + countLayer(item.children ?? [], layerId);
  }, 0);
}

function historicalNodes(): WidgetNode[] {
  const roots = Array.from({ length: 12 }, (_, index) => node(`top-${index}`));
  roots.push(
    node('panel', {
      children: Array.from({ length: 19 }, (_, index) => node(`child-${index}`)),
    }),
  );
  return roots;
}

function detail(patch: { config?: SceneDetail['config']; nodes?: WidgetNode[] }): SceneDetail {
  return {
    id: 'scene-1',
    name: '中意宁波生态园数智指挥大厅',
    config: patch.config ?? deepClone(DEFAULT_ENGINE_CONFIG),
    components: [],
    layout: { version: '1.0.0', nodes: patch.nodes ?? [], events: [] },
  } as unknown as SceneDetail;
}

describe('历史场景图层归属', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(getSceneDetailApi).mockReset();
    vi.mocked(updateSceneApi).mockClear();
    vi.mocked(publishSceneApi).mockClear();
  });

  it('加载时递归归入已有 DOM 层，且不产生撤销或协同记录', async () => {
    vi.mocked(getSceneDetailApi).mockResolvedValue(detail({ nodes: historicalNodes() }));
    const store = useEditorStore();
    await store.loadScene('scene-1');

    expect(countLayer(store.page.nodes, 'layer-ui')).toBe(32);
    expect(store.page.nodes).toHaveLength(13);
    expect(store.page.nodes[12].children).toHaveLength(19);
    expect(store.engineConfig.layers.filter((layer) => layer.id === 'layer-ui')).toHaveLength(1);
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
    expect(store.collabStatus).toBe('idle');
  });

  it('保留有效自定义 DOM 归属，并把无效图层改到 sortOrder 最小的 DOM 层', async () => {
    const layers: SceneLayer[] = [
      { id: 'dom-b', name: '次面板', visible: true, sortOrder: 5, engine: 'DOM' },
      { id: 'dom-a', name: '主面板', visible: true, sortOrder: 0, engine: 'DOM' },
      { id: 'layer-gis', name: 'GIS 图层', visible: true, sortOrder: 1, engine: 'CESIUM' },
    ];
    const config = deepClone(DEFAULT_ENGINE_CONFIG);
    config.layers = layers;
    vi.mocked(getSceneDetailApi).mockResolvedValue(
      detail({
        config,
        nodes: [
          node('kept', { layerId: 'dom-b' }),
          node('orphan'),
          node('gis', {
            layerId: 'layer-gis',
            children: [node('nested-kept', { layerId: 'dom-b' }), node('nested-orphan')],
          }),
        ],
      }),
    );
    const store = useEditorStore();
    await store.loadScene('scene-1');

    expect(store.page.nodes[0].layerId).toBe('dom-b');
    expect(store.page.nodes[1].layerId).toBe('dom-a');
    expect(store.page.nodes[2].layerId).toBe('dom-a');
    expect(store.page.nodes[2].children?.[0].layerId).toBe('dom-b');
    expect(store.page.nodes[2].children?.[1].layerId).toBe('dom-a');
    expect(store.canUndo).toBe(false);
  });

  it('缺少 DOM 层时补稳定默认层，layer-ui 被占用时改用 layer-dom', async () => {
    const missing = deepClone(DEFAULT_ENGINE_CONFIG);
    missing.layers = [
      { id: 'layer-gis', name: 'GIS 图层', visible: true, sortOrder: 0, engine: 'CESIUM' },
    ];
    vi.mocked(getSceneDetailApi).mockResolvedValue(
      detail({ config: missing, nodes: [node('only')] }),
    );
    const store = useEditorStore();
    await store.loadScene('scene-1');
    expect(store.page.nodes[0].layerId).toBe('layer-ui');
    expect(store.engineConfig.layers.filter((layer) => layer.engine === 'DOM')).toEqual([
      expect.objectContaining({ id: 'layer-ui', name: '大屏面板', engine: 'DOM' }),
    ]);

    const occupied = deepClone(DEFAULT_ENGINE_CONFIG);
    occupied.layers = [
      { id: 'layer-ui', name: '模型', visible: true, sortOrder: 0, engine: 'THREE' },
    ];
    vi.mocked(getSceneDetailApi).mockResolvedValue(
      detail({ config: occupied, nodes: [node('model')] }),
    );
    await store.loadScene('scene-1');
    expect(store.page.nodes[0].layerId).toBe('layer-dom');
    expect(store.engineConfig.layers.filter((layer) => layer.engine === 'DOM')).toHaveLength(1);
    expect(store.canUndo).toBe(false);

    const crowded = deepClone(DEFAULT_ENGINE_CONFIG);
    crowded.layers = ['layer-ui', 'layer-dom', 'layer-dom-default'].map((id, index) => ({
      id,
      name: id,
      visible: true,
      sortOrder: index,
      engine: 'THREE' as const,
    }));
    vi.mocked(getSceneDetailApi).mockResolvedValue(
      detail({ config: crowded, nodes: [node('crowded')] }),
    );
    await store.loadScene('scene-1');
    expect(store.page.nodes[0].layerId).toBe('layer-dom-2');
  });

  it('新组件使用实际 DOM 层，撤销后回到归层基线', async () => {
    const config = deepClone(DEFAULT_ENGINE_CONFIG);
    config.layers = [
      { id: 'dom-custom', name: '大屏面板', visible: true, sortOrder: 0, engine: 'DOM' },
    ];
    vi.mocked(getSceneDetailApi).mockResolvedValue(detail({ config, nodes: historicalNodes() }));
    const store = useEditorStore();
    await store.loadScene('scene-1');
    store.addWidget('TEXT');

    expect(store.page.nodes.at(-1)?.layerId).toBe('dom-custom');
    expect(store.canUndo).toBe(true);
    store.undo();
    expect(store.page.nodes).toHaveLength(13);
    expect(countLayer(store.page.nodes, 'dom-custom')).toBe(32);
    expect(store.canUndo).toBe(false);
  });

  it('保存和发布把递归归层写入 layout，且不新增撤销记录', async () => {
    vi.mocked(getSceneDetailApi).mockResolvedValue(detail({ nodes: historicalNodes() }));
    const store = useEditorStore();
    await store.loadScene('scene-1');
    store.page.nodes[12].children![0].layerId = undefined;

    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
    expect(await store.save()).toBe(true);
    const saved = vi.mocked(updateSceneApi).mock.calls[0][1] as {
      layout?: { nodes: WidgetNode[] };
      page?: { nodes: WidgetNode[] };
    };
    expect(saved.layout?.nodes[12].children?.[0].layerId).toBe('layer-ui');
    expect(saved.page?.nodes[12].children?.[0].layerId).toBe('layer-ui');
    expect(store.canUndo).toBe(false);

    vi.mocked(updateSceneApi).mockClear();
    expect(await store.publish('发布')).toBe(true);
    expect(updateSceneApi).not.toHaveBeenCalled();
    expect(publishSceneApi).toHaveBeenCalledTimes(1);

    store.page.nodes[0].layerId = 'missing';
    expect(await store.publish('再发布')).toBe(true);
    expect(updateSceneApi).toHaveBeenCalledTimes(1);
    expect(store.page.nodes[0].layerId).toBe('layer-ui');
    expect(store.canUndo).toBe(false);
    expect(store.dirty).toBe(false);
  });

  it('顶层与嵌套排序写回顺序和 zIndex，撤销一步恢复', () => {
    const store = useEditorStore();
    store.page.nodes = [
      node('a', { layerId: 'layer-ui' }),
      node('panel', {
        layerId: 'layer-ui',
        children: [node('c1', { layerId: 'layer-ui' }), node('c2', { layerId: 'layer-ui' })],
      }),
    ];
    store.resetHistory();
    store.reorderLayer('layer-ui', ['panel', 'a']);
    expect(store.page.nodes.map((item) => item.id)).toEqual(['panel', 'a']);
    expect(store.page.nodes.map((item) => item.rect.zIndex)).toEqual([1, 2]);

    store.reorderLayer('layer-ui', ['c2', 'c1']);
    expect(store.page.nodes[0].children?.map((item) => item.id)).toEqual(['c2', 'c1']);
    expect(store.page.nodes[0].children?.map((item) => item.rect.zIndex)).toEqual([1, 2]);

    store.undo();
    expect(store.page.nodes.map((item) => item.id)).toEqual(['a', 'panel']);
    expect(store.page.nodes[1].children?.map((item) => item.id)).toEqual(['c1', 'c2']);
    expect(store.canUndo).toBe(false);
  });

  it('首次打开的归层在发布前落库，保存失败则不发布', async () => {
    vi.mocked(getSceneDetailApi).mockResolvedValue(detail({ nodes: historicalNodes() }));
    const store = useEditorStore();
    await store.loadScene('scene-1');
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);

    vi.mocked(updateSceneApi).mockRejectedValueOnce(new Error('offline'));
    expect(await store.publish('失败')).toBe(false);
    expect(publishSceneApi).not.toHaveBeenCalled();

    expect(await store.publish('成功')).toBe(true);
    expect(updateSceneApi).toHaveBeenCalledTimes(2);
    expect(publishSceneApi).toHaveBeenCalledTimes(1);
    const published = vi.mocked(updateSceneApi).mock.calls[1][1] as {
      layout?: { nodes: WidgetNode[] };
    };
    expect(published.layout?.nodes[0].layerId).toBe('layer-ui');
    expect(store.dirty).toBe(false);
    expect(store.canUndo).toBe(false);
  });
});

describe('锁定与可见性语义', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(getSceneDetailApi).mockReset();
    vi.mocked(updateSceneApi).mockClear();
    vi.mocked(publishSceneApi).mockClear();
  });

  async function loadWith(nodes: WidgetNode[]) {
    vi.mocked(getSceneDetailApi).mockResolvedValue(detail({ nodes }));
    const store = useEditorStore();
    await store.loadScene('scene-1');
    return store;
  }

  it('锁定节点不能被移动、缩放或删除，未锁节点不受影响', async () => {
    const store = await loadWith([node('locked', { locked: true }), node('free')]);
    store.selectNodes(['locked', 'free']);
    store.moveNode('locked', { x: 100 });
    store.updateNode('locked', { rect: { x: 50, y: 0, width: 10, height: 10 } });
    expect(store.page.nodes[0].rect.x).toBe(0);
    store.removeNodes(['locked', 'free']);
    expect(store.page.nodes).toHaveLength(1);
    expect(store.page.nodes[0].id).toBe('locked');
  });

  it('缺省 visible 首次点击应隐藏，再点恢复可见', async () => {
    const store = await loadWith([node('legacy')]);
    expect(store.page.nodes[0].visible).toBeUndefined();
    store.toggleNodeVisible('legacy');
    expect(store.page.nodes[0].visible).toBe(false);
    store.toggleNodeVisible('legacy');
    expect(store.page.nodes[0].visible).toBe(true);
  });
});
