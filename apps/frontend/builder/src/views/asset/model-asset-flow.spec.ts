import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ModelAssetType } from '@dt/shared-types';
import { createModelAssetApi, uploadFileApi } from '@/services/api/file';
import {
  registerUploadedModel,
  shouldParseBeforeRegister,
  toStoredBoundingBox,
  uploadPngBlob,
  PREVIEW_PARSE_LIMIT,
} from './model-asset-flow';

vi.mock('@/services/api/file', () => ({
  createModelAssetApi: vi.fn(),
  uploadFileApi: vi.fn(),
  updateModelAssetApi: vi.fn(),
}));

describe('模型资产登记', () => {
  beforeEach(() => {
    vi.mocked(createModelAssetApi).mockReset();
    vi.mocked(uploadFileApi).mockReset();
  });

  it('只在 30MB 以内的 GLB/GLTF 上传前解析', () => {
    expect(shouldParseBeforeRegister('park.glb', PREVIEW_PARSE_LIMIT)).toBe(true);
    expect(shouldParseBeforeRegister('park.glb', PREVIEW_PARSE_LIMIT + 1)).toBe(false);
    expect(shouldParseBeforeRegister('park.fbx', 1024)).toBe(false);
    expect(shouldParseBeforeRegister('tileset.json', 1024)).toBe(false);
  });

  it('登记失败单独返回，不把异常抛回上传流程', async () => {
    vi.mocked(createModelAssetApi).mockRejectedValue(new Error('文件不存在'));
    const result = await registerUploadedModel({
      fileName: 'turbine.glb',
      fileId: 'file-1',
      url: '/static/turbine.glb',
      polygonCount: 0,
      textureCount: 2,
    });
    expect(result).toEqual({ ok: false, message: '文件不存在' });
    expect(createModelAssetApi).toHaveBeenCalledWith(
      expect.objectContaining({
        assetType: ModelAssetType.GLB,
        polygonCount: 0,
        textureCount: 2,
      }),
    );
  });

  it('PNG 上传只提交文件，不登记成模型资产', async () => {
    vi.mocked(uploadFileApi).mockResolvedValue({
      id: 'png-1',
      url: ' /static/thumb.png ',
    } as never);
    const url = await uploadPngBlob(new Blob(['png']), 'thumb');
    expect(url).toBe('/static/thumb.png');
    expect(uploadFileApi).toHaveBeenCalledTimes(1);
    expect(createModelAssetApi).not.toHaveBeenCalled();
  });

  it('写入包围盒只保留 min 和 max', () => {
    const box = toStoredBoundingBox({
      polygonCount: 4,
      textureCount: 1,
      animations: [],
      boundingBox: {
        min: { x: -1, y: 0, z: 2 },
        max: { x: 3, y: 4, z: 5 },
        center: { x: 1, y: 2, z: 3.5 },
        size: { x: 4, y: 4, z: 3 },
        radius: 3,
      },
    });
    expect(box).toEqual({
      min: { x: -1, y: 0, z: 2 },
      max: { x: 3, y: 4, z: 5 },
    });
  });
});
