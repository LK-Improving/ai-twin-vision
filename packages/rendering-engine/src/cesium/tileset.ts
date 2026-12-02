import * as Cesium from 'cesium';
import type { IonAssetEndpointResult, TilesetConfig } from '@dt/shared-types';
import type { AssetErrorCallback, IonEndpointResolver } from './imagery';

/**
 * 加载 3D Tiles（倾斜摄影 / BIM 切片）。
 *
 * 支持两种来源：
 * - `URL`（默认，兼容历史配置）：直接加载 `config.url`；
 * - `ION`：通过 `resolveIonEndpoint` 向后端换取单资产短期 endpoint（url + accessToken），
 *   用 `Cesium.Resource` 附加 `Authorization: Bearer <short-token>` 头加载主 `tileset.json`，
 *   Cesium 派生子资源（子树 JSON / `.b3dm` / `.glb` / `.subtree`）时会自动继承该授权头。
 *
 * - heightOffset：通过矩阵抬升整层瓦片高度（局部 ENU 的「天」方向，单位米）；
 * - maximumScreenSpaceError：屏幕空间误差，越大越省性能；
 * - cacheBytes：显存上限（换算为字节），超限时 Cesium 自动回收；
 * - colorBlendMode / style：允许运行时对要素着色。
 */
const COLOR_BLEND_MODE: Record<
  NonNullable<TilesetConfig['colorBlendMode']>,
  Cesium.Cesium3DTileColorBlendMode
> = {
  HIGHLIGHT: Cesium.Cesium3DTileColorBlendMode.HIGHLIGHT,
  REPLACE: Cesium.Cesium3DTileColorBlendMode.REPLACE,
  MIX: Cesium.Cesium3DTileColorBlendMode.MIX,
};

export function isIonTilesetConfig(
  config: Pick<TilesetConfig, 'provider' | 'url' | 'assetId'>,
): boolean {
  return config.provider === 'ION' || (!config.url && typeof config.assetId === 'number');
}

export async function createTileset(
  config: TilesetConfig,
  resolveIonEndpoint?: IonEndpointResolver,
  onError?: AssetErrorCallback,
): Promise<Cesium.Cesium3DTileset | undefined> {
  if (!config.show) return undefined;

  const isIon = isIonTilesetConfig(config);
  let source: string | Cesium.Resource;

  if (isIon) {
    const assetId = config.assetId;
    if (typeof assetId !== 'number' || !Number.isFinite(assetId) || assetId <= 0) {
      const msg = `Ion 3D Tiles「${config.name}」缺少有效的 assetId`;
      console.warn(`[rendering-engine] ${msg}`);
      onError?.({ assetType: '3DTILES', name: config.name, message: msg });
      return undefined;
    }

    let endpoint: IonAssetEndpointResult | undefined;
    let resolveErr: unknown;
    try {
      endpoint = await resolveIonEndpoint?.(assetId);
    } catch (err) {
      resolveErr = err;
      console.warn(`[rendering-engine] Ion 3D Tiles「${config.name}」换取 endpoint 失败:`, err);
    }

    if (!endpoint?.url || !endpoint?.accessToken) {
      const reason =
        resolveErr instanceof Error && resolveErr.message
          ? resolveErr.message
          : '未拿到后端签发的 Ion endpoint（服务端未配置令牌、令牌已过期或无权访问该资产）';
      console.warn(`[rendering-engine] Ion 3D Tiles「${config.name}」${reason}，已跳过`);
      onError?.({
        assetType: '3DTILES',
        name: config.name,
        assetId,
        message: `Ion 3D Tiles「${config.name}」加载失败：${reason}`,
        error: resolveErr,
      });
      return undefined;
    }

    source = new Cesium.Resource({
      url: endpoint.url,
      headers: { Authorization: `Bearer ${endpoint.accessToken}` },
    });
  } else {
    if (!config.url) {
      console.warn(`[rendering-engine] 3D Tiles「${config.name}」缺少 url，已跳过`);
      return undefined;
    }
    source = config.url;
  }

  try {
    const tileset = await Cesium.Cesium3DTileset.fromUrl(source, {
      maximumScreenSpaceError: config.maximumScreenSpaceError ?? 16,
    });

    // 高度偏移：在根节点 transform 上叠加一个「竖直平移」矩阵
    if (config.heightOffset && config.heightOffset !== 0) {
      const offset = Cesium.Matrix4.fromTranslation(
        new Cesium.Cartesian3(0, 0, config.heightOffset),
      );
      Cesium.Matrix4.multiply(offset, tileset.root.transform, tileset.root.transform);
    }

    if (config.cacheBytes && config.cacheBytes > 0) {
      tileset.maximumCacheOverflowBytes = config.cacheBytes * 1024 * 1024;
    }

    if (config.colorBlendMode) {
      tileset.colorBlendMode = COLOR_BLEND_MODE[config.colorBlendMode];
    }

    if (config.style) {
      tileset.style = new Cesium.Cesium3DTileStyle(config.style);
    }

    return tileset;
  } catch (err) {
    console.error(`[rendering-engine] 3D Tiles「${config.name}」加载失败:`, err);
    onError?.({
      assetType: '3DTILES',
      name: config.name,
      assetId: isIon ? config.assetId : undefined,
      message: `3D Tiles「${config.name}」加载失败：${err instanceof Error ? err.message : String(err)}`,
      error: err,
    });
    return undefined;
  }
}
