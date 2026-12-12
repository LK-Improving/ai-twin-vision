// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ModelAssetType, type ModelAssetItem, type PageResult } from '@dt/shared-types';
import AssetLibraryView from './AssetLibraryView.vue';
import { getModelAssetsApi } from '@/services/api/file';

vi.mock('@dt/rendering-engine', () => ({
  createModelPreviewSession: vi.fn(() => ({
    mount: vi.fn(),
    setSource: vi.fn(),
    setGrid: vi.fn(),
    setWireframe: vi.fn(),
    setAnimation: vi.fn(),
    resize: vi.fn(),
    capturePng: vi.fn(),
    dispose: vi.fn(),
  })),
  probeTileset: vi.fn(),
}));

vi.mock('cesium', () => ({
  Viewer: vi.fn(),
  Cesium3DTileset: { fromUrl: vi.fn() },
}));

vi.mock('@/services/api/file', () => ({
  getModelAssetsApi: vi.fn(),
  createModelAssetApi: vi.fn(),
  deleteModelAssetApi: vi.fn(),
  updateModelAssetApi: vi.fn(),
  uploadFileApi: vi.fn(),
  initMultipartApi: vi.fn(),
  uploadChunkApi: vi.fn(),
  completeMultipartApi: vi.fn(),
}));

function asset(name: string): ModelAssetItem {
  return {
    id: name,
    assetName: name,
    assetType: ModelAssetType.GLB,
    fileId: 'file-1',
    url: `https://cdn.example.com/${name}.glb`,
    thumbnailUrl: '/static/thumb.png',
    polygonCount: 184200,
    textureCount: 2,
    creatorId: 'u_1',
    createdAt: '2025-07-01T08:00:00.000Z',
  };
}

function page(items: ModelAssetItem[]): PageResult<ModelAssetItem> {
  return { dataList: items, total: items.length, page: 1, limit: 20 };
}

describe('资产库列表', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(getModelAssetsApi).mockReset();
    vi.mocked(getModelAssetsApi).mockResolvedValue(page([asset('变电站主变压器')]));
  });

  it('默认卡片展示缩略图，搜索把关键字交给服务端', async () => {
    vi.useFakeTimers();
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(AssetLibraryView, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(wrapper.get('.asset-card').text()).toContain('变电站主变压器');
    expect(wrapper.get('.card-thumb img').attributes('src')).toBe('/static/thumb.png');
    expect(getModelAssetsApi).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 1,
        keyword: undefined,
      }),
    );

    await wrapper.get('.search-input input').setValue('风机');
    await vi.advanceTimersByTimeAsync(350);
    await flushPromises();
    expect(getModelAssetsApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        keyword: '风机',
        page: 1,
      }),
    );

    await wrapper.get('button[aria-pressed="false"]').trigger('click');
    expect(wrapper.find('.asset-card').exists()).toBe(false);
    expect(wrapper.text()).toContain('变电站主变压器');
    vi.useRealTimers();
    wrapper.unmount();
  });
});
