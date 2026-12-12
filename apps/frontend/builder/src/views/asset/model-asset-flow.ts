import { ModelAssetType, type ModelAssetPatch } from '@dt/shared-types';
import type { ModelPreviewSourceResult } from '@dt/rendering-engine';
import { createModelAssetApi, uploadFileApi } from '@/services/api/file';

/** 超过该大小跳过上传前解析，入库后再生成预览。 */
export const PREVIEW_PARSE_LIMIT = 30 * 1024 * 1024;

export function guessAssetType(fileName: string): ModelAssetType | 'OTHER' {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.glb')) return ModelAssetType.GLB;
  if (lower.endsWith('.gltf')) return ModelAssetType.GLTF;
  if (lower.endsWith('.fbx')) return ModelAssetType.FBX;
  if (lower.endsWith('.obj')) return ModelAssetType.OBJ;
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.b3dm') ||
    lower.endsWith('.i3dm') ||
    lower.endsWith('.pnts') ||
    lower.endsWith('.cmpt')
  ) {
    return ModelAssetType.TILES_3D;
  }
  return 'OTHER';
}

export function isGlbOrGltf(fileName: string): boolean {
  const type = guessAssetType(fileName);
  return type === ModelAssetType.GLB || type === ModelAssetType.GLTF;
}

export function isTilesAsset(assetType: string): boolean {
  return assetType === ModelAssetType.TILES_3D || assetType === 'TILES_3D';
}

/** 只有不超过 30MB 的 GLB/GLTF 在登记前解析。 */
export function shouldParseBeforeRegister(fileName: string, size: number): boolean {
  return isGlbOrGltf(fileName) && size <= PREVIEW_PARSE_LIMIT;
}

export function toStoredBoundingBox(
  result: ModelPreviewSourceResult,
): NonNullable<ModelAssetPatch['boundingBox']> {
  return {
    min: { ...result.boundingBox.min },
    max: { ...result.boundingBox.max },
  };
}

export function formatBounds(bounds: ModelPreviewSourceResult['boundingBox']): string {
  const size = 'size' in bounds ? bounds.size : undefined;
  if (!size) {
    const dx = bounds.max.x - bounds.min.x;
    const dy = bounds.max.y - bounds.min.y;
    const dz = bounds.max.z - bounds.min.z;
    return `${dx.toFixed(2)} × ${dy.toFixed(2)} × ${dz.toFixed(2)}`;
  }
  return `${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)}`;
}

export async function uploadPngBlob(blob: Blob, fileName: string): Promise<string> {
  const name = fileName.toLowerCase().endsWith('.png') ? fileName : `${fileName}.png`;
  const file = new File([blob], name, { type: 'image/png' });
  const body = new FormData();
  body.append('file', file);
  const saved = await uploadFileApi(body);
  return saved.url.trim();
}

export interface RegisterModelInput {
  fileName: string;
  fileId: string;
  url: string;
  polygonCount?: number;
  textureCount?: number;
  boundingBox?: ModelAssetPatch['boundingBox'];
  thumbnailUrl?: string;
}

/** 直传、分片和秒传都汇合到这里。失败不抛出，交给界面单独展示。 */
export async function registerUploadedModel(
  input: RegisterModelInput,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const assetType = guessAssetType(input.fileName);
  if (assetType === 'OTHER') return { ok: true };
  try {
    await createModelAssetApi({
      assetName: input.fileName.replace(/\.[^.]+$/, '') || input.fileName,
      assetType,
      fileId: input.fileId,
      url: input.url,
      polygonCount: input.polygonCount,
      textureCount: input.textureCount,
      boundingBox: input.boundingBox,
      thumbnailUrl: input.thumbnailUrl,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '资产登记失败' };
  }
}
