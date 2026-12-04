// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ModelAssetType } from '@dt/shared-types';
import { createModelPreviewSession, probeTileset } from '@dt/rendering-engine';
import ModelPreviewer from './ModelPreviewer.vue';

const dispose = vi.fn();
const setSource = vi.fn();
const mountCanvas = vi.fn();
const destroyViewer = vi.fn();

vi.mock('@dt/rendering-engine', () => ({
  createModelPreviewSession: vi.fn(() => ({
    mount: mountCanvas,
    setSource,
    setGrid: vi.fn(),
    setWireframe: vi.fn(),
    setAnimation: vi.fn(),
    resize: vi.fn(),
    capturePng: vi.fn(),
    dispose,
  })),
  probeTileset: vi.fn(),
}));

vi.mock('cesium', () => ({
  Viewer: vi.fn(() => ({
    isDestroyed: () => false,
    destroy: destroyViewer,
    scene: { primitives: { add: vi.fn() } },
    zoomTo: vi.fn(),
  })),
  Cesium3DTileset: {
    fromUrl: vi.fn(async () => ({ isDestroyed: () => false, destroy: vi.fn() })),
  },
}));

const meta = {
  polygonCount: 12,
  textureCount: 1,
  animations: [],
  boundingBox: {
    min: { x: 0, y: 0, z: 0 },
    max: { x: 1, y: 2, z: 3 },
    center: { x: 0.5, y: 1, z: 1.5 },
    size: { x: 1, y: 2, z: 3 },
    radius: 2,
  },
};

describe('模型预览器', () => {
  beforeEach(() => {
    dispose.mockClear();
    setSource.mockReset();
    setSource.mockResolvedValue(meta);
    mountCanvas.mockClear();
    destroyViewer.mockClear();
    vi.mocked(createModelPreviewSession).mockClear();
    vi.mocked(probeTileset).mockReset();
  });

  it('挂载会话展示面数，关闭时释放', async () => {
    const wrapper = mount(ModelPreviewer, {
      props: { url: '/static/a.glb', assetType: ModelAssetType.GLB },
    });
    await flushPromises();
    expect(createModelPreviewSession).toHaveBeenCalledTimes(1);
    expect(setSource).toHaveBeenCalledWith('/static/a.glb');
    expect(wrapper.text()).toContain('12');
    wrapper.unmount();
    expect(dispose).toHaveBeenCalled();
  });

  it('不可播放的 3D Tiles 只展示原因，不创建模型会话', async () => {
    vi.mocked(probeTileset).mockResolvedValue({
      adapter: 'cesium',
      playable: false,
      reason: '3D Tiles 缺少子资源 a.b3dm（HTTP 404）',
    });
    const wrapper = mount(ModelPreviewer, {
      props: { url: '/static/tiles/tileset.json', assetType: ModelAssetType.TILES_3D },
    });
    await flushPromises();
    expect(probeTileset).toHaveBeenCalledWith('/static/tiles/tileset.json');
    expect(createModelPreviewSession).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('缺少子资源');
    wrapper.unmount();
  });

  it('加载失败展示内核返回的原因', async () => {
    setSource.mockRejectedValue(new Error('Draco 几何解码失败：缺少解码器'));
    const wrapper = mount(ModelPreviewer, {
      props: { url: '/static/bad.glb', assetType: ModelAssetType.GLB },
    });
    await flushPromises();
    expect(wrapper.text()).toContain('Draco 几何解码失败');
    wrapper.unmount();
  });
});
