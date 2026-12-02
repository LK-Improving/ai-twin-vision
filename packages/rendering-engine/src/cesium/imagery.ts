import * as Cesium from 'cesium';
import type { ImageryLayerConfig, IonAssetEndpointResult } from '@dt/shared-types';

/**
 * 根据影像图层配置构造对应的 Cesium.ImageryLayer。
 *
 * 支持：XYZ / TMS / WMTS / ARCGIS / SINGLE_TILE / ION。
 *
 * 关于 {s} 子域名：
 * UrlTemplateImageryProvider 通过 `subdomains` 字段替换模板中的 {s} 占位符。
 * 对于「数字前缀 + {s}」型（如天地图/高德 `webst0{s}`），约定 subdomains 为 '12345678'，
 * 解析为 webst01..webst08；其余情况回退为默认 'abc'。
 */

/** 根据 URL 推断 {s} 子域名集合 */
function deriveSubdomains(url: string): string {
  if (/(\d*)\{s\}/.test(url)) {
    return '12345678';
  }
  return 'abc';
}

/**
 * 取该资产的短期 endpoint（由平台后端用服务端保管的长期令牌签发）。
 * 返回空表示「拿不到」，渲染层将跳过该资产并通过 onAssetError 上报。
 */
export type IonEndpointResolver = (assetId: number) => Promise<IonAssetEndpointResult | undefined>;

/** 三维资产加载/授权失败回调，由 TwinViewer 转发至 error 事件供 UI 提示 */
export interface AssetLoadError {
  assetType: 'IMAGERY' | 'TERRAIN' | '3DTILES';
  name: string;
  assetId?: number;
  message: string;
  error?: unknown;
}

export type AssetErrorCallback = (detail: AssetLoadError) => void;

/**
 * 按 ion endpoint 的实际形状选 provider。
 *
 * 为什么不用 `Cesium.IonImageryProvider.fromAssetId(assetId, { accessToken })`：
 * 它会拿那枚短期令牌**再去请求一次** endpoint API，而 ion 对短期令牌这种用法直接回 401
 * （实测：header 与 query 两种带法都不行）。所以只能自己按 type/externalType 分派。
 */
async function createIonImageryProvider(
  endpoint: IonAssetEndpointResult,
  layerName: string,
): Promise<Cesium.ImageryProvider | undefined> {
  const credit = new Cesium.Credit(endpoint.attributions ?? layerName, true);

  // 第三方托管资产（如 Bing）：ion 只给 options.key，没有自有 url/accessToken
  if (endpoint.externalType === 'BING' && endpoint.options?.key) {
    return Cesium.BingMapsImageryProvider.fromUrl(
      endpoint.options.url ?? 'https://dev.virtualearth.net',
      {
        key: endpoint.options.key,
        ...(endpoint.options.mapStyle
          ? { mapStyle: endpoint.options.mapStyle as Cesium.BingMapsStyle }
          : {}),
      },
    );
  }

  // 自建资产：TMS 风格的服务基址，短期令牌走 Authorization 头
  if (endpoint.url && endpoint.accessToken) {
    const resource = new Cesium.Resource({
      url: endpoint.url,
      headers: { Authorization: `Bearer ${endpoint.accessToken}` },
    });
    return Cesium.TileMapServiceImageryProvider.fromUrl(resource, { credit });
  }

  console.warn(
    `[rendering-engine] ION 影像「${layerName}」的 endpoint 形状不认识（type=${endpoint.type} externalType=${endpoint.externalType ?? '-'}），已跳过`,
  );
  return undefined;
}

/**
 * 创建单个影像图层。show=false 或创建失败时返回 undefined。
 * 某些 provider（ARCGIS / SINGLE_TILE / ION）为异步构造，因此整体返回 Promise。
 */
export async function createImageryLayer(
  config: ImageryLayerConfig,
  resolveIonEndpoint?: IonEndpointResolver,
  onError?: AssetErrorCallback,
): Promise<Cesium.ImageryLayer | undefined> {
  if (!config.show) return undefined;
  if (!config.url && config.provider !== 'ION') {
    console.warn(`[rendering-engine] 影像图层「${config.name}」缺少 url，已跳过`);
    return undefined;
  }

  try {
    switch (config.provider) {
      case 'XYZ':
      case 'TMS': {
        // TMS 与 XYZ 在网络瓦片模板上一致（y 翻转由瓦片服务约定，这里统一用 WebMercator）
        const provider = new Cesium.UrlTemplateImageryProvider({
          url: config.url as string,
          subdomains: deriveSubdomains(config.url as string),
          maximumLevel: config.maximumLevel,
          credit: new Cesium.Credit(config.name, false),
        });
        return new Cesium.ImageryLayer(provider, {
          alpha: config.alpha ?? 1,
          brightness: config.brightness ?? 1,
        });
      }
      case 'WMTS': {
        const provider = new Cesium.WebMapTileServiceImageryProvider({
          url: config.url as string,
          layer: config.layer ?? '',
          style: config.style ?? 'default',
          format: config.format ?? 'image/jpeg',
          tileMatrixSetID: config.tileMatrixSetID ?? 'GoogleMapsCompatible',
          maximumLevel: config.maximumLevel,
          credit: new Cesium.Credit(config.name, false),
        });
        return new Cesium.ImageryLayer(provider, {
          alpha: config.alpha ?? 1,
          brightness: config.brightness ?? 1,
        });
      }
      case 'ARCGIS': {
        const provider = await Cesium.ArcGisMapServerImageryProvider.fromUrl(config.url as string);
        return new Cesium.ImageryLayer(provider, {
          alpha: config.alpha ?? 1,
          brightness: config.brightness ?? 1,
        });
      }
      case 'SINGLE_TILE': {
        const provider = await Cesium.SingleTileImageryProvider.fromUrl(config.url as string);
        return new Cesium.ImageryLayer(provider, { alpha: config.alpha ?? 1 });
      }
      case 'ION': {
        const assetId = config.assetId ?? 1;
        // ION 图层只接受后端签发的短期 endpoint（对账表 D-14）。
        // 已删除“回退到长期令牌”这条路：一是它会把手里那枚长期令牌泄给浏览器；
        // 二是 Cesium.Ion.defaultAccessToken 本身带一个非空默认值，
        // 拿它取资产几乎总是上游 401，报错难读——现在换成缺 endpoint 就干净地跳过并告警。
        let endpoint: IonAssetEndpointResult | undefined;
        let resolveErr: unknown;
        try {
          endpoint = await resolveIonEndpoint?.(assetId);
        } catch (err) {
          resolveErr = err;
          console.warn(
            `[rendering-engine] ION 影像「${config.name}」换取 endpoint 失败，已跳过该图层:`,
            err,
          );
        }
        if (!endpoint) {
          const reason =
            resolveErr instanceof Error && resolveErr.message
              ? resolveErr.message
              : '未拿到后端签发的 Ion endpoint（服务端未配置令牌、令牌已过期或无权访问该资产）';
          console.warn(`[rendering-engine] ION 影像「${config.name}」${reason}，已跳过`);
          onError?.({
            assetType: 'IMAGERY',
            name: config.name,
            assetId,
            message: `Ion 影像「${config.name}」加载失败：${reason}`,
            error: resolveErr,
          });
          return undefined;
        }
        const provider = await createIonImageryProvider(endpoint, config.name);
        if (!provider) {
          onError?.({
            assetType: 'IMAGERY',
            name: config.name,
            assetId,
            message: `Ion 影像「${config.name}」不支持当前 endpoint 类型（${endpoint.type}）`,
          });
          return undefined;
        }
        return new Cesium.ImageryLayer(provider, {
          alpha: config.alpha ?? 1,
          brightness: config.brightness ?? 1,
        });
      }
      default:
        return undefined;
    }
  } catch (err) {
    console.error(`[rendering-engine] 影像图层「${config.name}」创建失败:`, err);
    onError?.({
      assetType: 'IMAGERY',
      name: config.name,
      assetId: config.provider === 'ION' ? (config.assetId ?? 1) : undefined,
      message: `影像图层「${config.name}」加载失败：${err instanceof Error ? err.message : String(err)}`,
      error: err,
    });
    return undefined;
  }
}
