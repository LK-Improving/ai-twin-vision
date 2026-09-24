import * as Cesium from 'cesium';
import type { ImageryLayerConfig } from '@dt/shared-types';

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
 * 取一枚该资产的短期访问令牌（由平台后端用服务端保管的长期令牌签发）。
 * 返回空表示「拿不到」，这时才回退到 ionToken / Cesium.Ion.defaultAccessToken。
 */
export type IonAccessTokenResolver = (assetId: number) => Promise<string | undefined>;

/**
 * 创建单个影像图层。show=false 或创建失败时返回 undefined。
 * 某些 provider（ARCGIS / SINGLE_TILE / ION）为异步构造，因此整体返回 Promise。
 */
export async function createImageryLayer(
  config: ImageryLayerConfig,
  ionToken?: string,
  resolveIonAccessToken?: IonAccessTokenResolver,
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
        // 优先走后端换的短期令牌；resolver 缺失或报错时才回退到长期令牌。
        // 回退路径仍然存在是因为它是「无后端开发模式」的唯一可用选项，
        // 不能断掉；但它不是安全实现，见对账表 D-14。
        let shortToken: string | undefined;
        if (resolveIonAccessToken) {
          try {
            shortToken = await resolveIonAccessToken(assetId);
          } catch (err) {
            console.warn(
              `[rendering-engine] ION 影像「${config.name}」换取短期令牌失败，尝试回退长期令牌:`,
              err,
            );
          }
        }
        if (!shortToken && !ionToken && !Cesium.Ion.defaultAccessToken) {
          console.warn(`[rendering-engine] ION 影像「${config.name}」缺少 token，已跳过`);
          return undefined;
        }
        const provider = await Cesium.IonImageryProvider.fromAssetId(assetId, {
          ...(shortToken ? { accessToken: shortToken } : {}),
        });
        return new Cesium.ImageryLayer(provider, { alpha: config.alpha ?? 1 });
      }
      default:
        return undefined;
    }
  } catch (err) {
    console.error(`[rendering-engine] 影像图层「${config.name}」创建失败:`, err);
    return undefined;
  }
}
