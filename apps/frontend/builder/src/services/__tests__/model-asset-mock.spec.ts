import { describe, expect, it, afterEach } from 'vitest';
import type { InternalAxiosRequestConfig } from 'axios';
import { ModelAssetType, type ModelAssetItem, type PageResult } from '@dt/shared-types';
import { createMockAdapter } from '@/services/mock';
import { mockModelAssets } from '@/services/mock/data';

const snapshot = mockModelAssets.map((item) => ({ ...item }));

function restoreAssets(): void {
  mockModelAssets.splice(0, mockModelAssets.length, ...snapshot.map((item) => ({ ...item })));
}

async function ask(method: string, url: string, extra: Partial<InternalAxiosRequestConfig> = {}) {
  const adapter = createMockAdapter();
  const response = await adapter({ method, url, ...extra } as InternalAxiosRequestConfig);
  return response.data.data;
}

describe('模型资产 mock 对齐列表与补录', () => {
  afterEach(restoreAssets);

  it('按名称关键字和资产类型过滤后再分页', async () => {
    const result = (await ask('get', '/model-assets', {
      params: { keyword: '风机', assetType: ModelAssetType.GLTF, page: 1, limit: 20 },
    })) as PageResult<ModelAssetItem>;
    expect(result.total).toBe(1);
    expect(result.dataList.map((item) => item.assetName)).toEqual(['风机模型']);
  });

  it('PATCH /files/model-assets/:id 只更新传入字段', async () => {
    const id = mockModelAssets[0].id;
    const updated = (await ask('patch', `/files/model-assets/${id}`, {
      data: JSON.stringify({
        polygonCount: 42,
        thumbnailUrl: '/static/thumb.png',
        boundingBox: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 2, z: 3 } },
      }),
    })) as ModelAssetItem;
    expect(updated.polygonCount).toBe(42);
    expect(updated.thumbnailUrl).toBe('/static/thumb.png');
    expect(updated.assetName).toBe(snapshot[0].assetName);
    expect(updated.boundingBox?.max.y).toBe(2);
  });
});
