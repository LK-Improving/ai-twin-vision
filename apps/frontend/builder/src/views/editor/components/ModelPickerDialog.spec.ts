// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ModelAssetType, type ModelAssetItem, type PageResult } from '@dt/shared-types';
import ModelPickerDialog from './ModelPickerDialog.vue';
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
}));

function asset(id: string, name: string, type: string = ModelAssetType.GLB): ModelAssetItem {
  return {
    id,
    assetName: name,
    assetType: type,
    fileId: `file-${id}`,
    url: `https://cdn.example.com/${id}.glb`,
    thumbnailUrl: null,
    polygonCount: 12,
    textureCount: 1,
    creatorId: 'u_1',
    createdAt: '2025-07-01T08:00:00.000Z',
  };
}

function page(items: ModelAssetItem[], total = items.length): PageResult<ModelAssetItem> {
  return { dataList: items, total, page: 1, limit: 12 };
}

const modalStub = {
  props: ['visible'],
  template: '<div v-if="visible"><slot /></div>',
};

describe('模型选择器', () => {
  beforeEach(() => {
    vi.mocked(getModelAssetsApi).mockReset();
    vi.mocked(getModelAssetsApi).mockResolvedValue(page([asset('a1', '风机模型')]));
  });

  it('打开时按共享契约拉取，并回传 url 与 assetName', async () => {
    const wrapper = mount(ModelPickerDialog, {
      props: { visible: true },
      global: { stubs: { BaseModal: modalStub } },
    });
    await flushPromises();
    expect(getModelAssetsApi).toHaveBeenCalledWith({
      page: 1,
      limit: 12,
      keyword: undefined,
      assetType: undefined,
      assetTypes: 'GLB,GLTF,FBX,OBJ',
    });
    await wrapper.get('button.asset-card').trigger('click');
    expect(wrapper.emitted('pick')?.[0]).toEqual(['https://cdn.example.com/a1.glb', '风机模型']);
    wrapper.unmount();
  });

  it('搜索与翻页走服务端参数，不在本地按 name 过滤', async () => {
    vi.useFakeTimers();
    vi.mocked(getModelAssetsApi)
      .mockResolvedValueOnce(page([asset('a1', '风机模型'), asset('a2', '园区楼宇')], 24))
      .mockResolvedValue(page([asset('a2', '园区楼宇')], 24));
    const wrapper = mount(ModelPickerDialog, {
      props: { visible: true },
      global: { stubs: { BaseModal: modalStub } },
    });
    await flushPromises();
    await wrapper.get('input').setValue('园区');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(getModelAssetsApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        keyword: '园区',
        page: 1,
        assetType: undefined,
      }),
    );
    const pageTwo = wrapper.findAll('button').find((button) => button.text() === '2');
    expect(pageTwo).toBeTruthy();
    await pageTwo!.trigger('click');
    await flushPromises();
    expect(getModelAssetsApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        keyword: '园区',
        page: 2,
      }),
    );
    vi.useRealTimers();
    wrapper.unmount();
  });

  it('不展示也不能选入 3D Tiles', async () => {
    vi.mocked(getModelAssetsApi).mockResolvedValue(
      page([
        asset('tiles', '管廊倾斜摄影', ModelAssetType.TILES_3D),
        asset('glb', '风机模型', ModelAssetType.GLB),
      ]),
    );
    const wrapper = mount(ModelPickerDialog, {
      props: { visible: true },
      global: { stubs: { BaseModal: modalStub } },
    });
    await flushPromises();
    expect(wrapper.text()).not.toContain('管廊倾斜摄影');
    expect(wrapper.find('select').text()).not.toContain('3D Tiles');
    expect(wrapper.findAll('button.asset-card')).toHaveLength(1);
    await wrapper.get('button.asset-card').trigger('click');
    expect(wrapper.emitted('pick')).toEqual([['https://cdn.example.com/glb.glb', '风机模型']]);
    wrapper.unmount();
  });
});
