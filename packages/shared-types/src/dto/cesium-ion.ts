/**
 * Cesium Ion 资产 endpoint 契约。
 *
 * 背景：Ion 的用户级长期 token 一旦进浏览器就等于对所有访客泄露（且能访问该账号下全部资产）。
 * 本契约只承载**单资产、短时效**的 endpoint 信息：长期 token 留在服务端
 * （env + Redis 缓存），前端渲染某个 ION 图层时来换一份。
 *
 * ⚠ 三条 2026-09-25 真跑 api.cesium.com 得到的事实，决定了本契约的形状：
 * 1. 字段是 camelCase：`url` / `accessToken` / `type` / `externalType` / `options` / `attributions[]`，
 *    不是早期猜测的 `target` / `access_token`。
 * 2. **不同资产类型响应形状不同**：
 *    - 自建资产（如 asset 1，`type: "TERRAIN"`）→ 给 `url` + `accessToken`；
 *    - 第三方托管资产（如 asset 2，`type: "IMAGERY"`、`externalType: "BING"`）→ **没有 url/accessToken**，
 *      改成 `options: { key, url, mapStyle }`。
 *    所以不能假设「一定有 accessToken」，消费端必须按 type/externalType 分派。
 * 3. `accessToken` **只能用于访问 `url` 下的资产服务**；拿它再去请求
 *    `api.cesium.com/v1/assets/{id}/endpoint` 会被拒（401，query 与 header 两种带法都试过）。
 *    而 Cesium 的 `IonImageryProvider.fromAssetId(assetId, { accessToken })` 内部正是这么做的
 *    （1.145 的 ConstructorOptions 只有 accessToken/server，无法注入已解析的 endpoint），
 *    因此**不能**走那条 API，必须由我们回传整份 endpoint、渲染层自己挑 provider。
 */

/** POST /api/v1/cesium-ion/asset-token 与 POST /api/v1/public/screens/:token/ion-asset-token 请求体 */
export interface IonAssetTokenRequest {
  /** Cesium Ion 资产 ID（对应 ImageryLayerConfig.assetId） */
  assetId: number;
}

/** externalType 资产（如 BING）的接入参数，原样来自 ion endpoint 的 options */
export interface IonEndpointOptions {
  /** 第三方服务的 key（Bing Maps key 等）；由 ion 签发，非本平台的长期令牌 */
  key?: string;
  /** 第三方服务基址 */
  url?: string;
  /** 样式，如 Aerial / AerialWithLabels */
  mapStyle?: string;
}

/**
 * 单资产的短期 endpoint 信息。
 * 除 assetId/cached 外，其余字段是 ion 原样透传，按 type/externalType 决定哪些存在。
 */
export interface IonAssetEndpointResult {
  assetId: number;
  /** ion 声明的资源类型，如 `TERRAIN` / `IMAGERY` */
  type: string;
  /** 第三方托管类型（如 `BING`）；自建资产无此字段 */
  externalType?: string;
  /** 自建资产服务基址，其下可直接取 layer.json / 瓦片 */
  url?: string;
  /** 自建资产的短期令牌（约 1 小时）；只能用于 `url`，不能再请求 endpoint API */
  accessToken?: string;
  /** externalType 资产的接入参数 */
  options?: IonEndpointOptions;
  /** 令牌过期时间（ISO）；无 accessToken 或解析不到 `exp` 时为 null */
  expiresAt: string | null;
  /** 合并后的署名 HTML（ion 返回的是 `[{ html }]` 数组） */
  attributions: string | null;
  /** 是否命中服务端 Redis 缓存（排障与观测用） */
  cached: boolean;
}
