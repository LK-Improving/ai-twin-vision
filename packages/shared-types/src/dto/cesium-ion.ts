/**
 * Cesium Ion 资产令牌契约。
 *
 * 背景：Ion 的用户级长期 token 一旦进浏览器就等于对所有访客泄露（且能访问该 Ion
 * 账号下全部资产）。本契约只承载**单资产、短时效**的 endpoint 令牌：长期 token 留在
 * 服务端（env + Redis 缓存），前端每次渲染 ION 图层时来换一个只对该 assetId 有效、
 * 约 1 小时过期的令牌。
 */

/** POST /api/v1/cesium-ion/asset-token 与 POST /api/v1/public/screens/:token/ion-asset-token 请求体 */
export interface IonAssetTokenRequest {
  /** Cesium Ion 资产 ID（对应 ImageryLayerConfig.assetId） */
  assetId: number;
}

/** 短期资产令牌响应 */
export interface IonAssetTokenResult {
  assetId: number;
  /**
   * Ion 签发的**短期**访问令牌（JWT），直接传给
   * `Cesium.IonImageryProvider.fromAssetId(assetId, { accessToken })`。
   * 它不是服务端配置里那枚长期 token，作用域仅限该资产。
   */
  accessToken: string;
  /** 令牌过期时间（ISO）；解析不到 Ion JWT 的 `exp` 时为 null，前端按保守 TTL 处理 */
  expiresAt: string | null;
  /** Ion 要求展示的署名文案（可能为空） */
  attributions: string | null;
  /** 是否命中服务端 Redis 缓存（排障与观测用） */
  cached: boolean;
}
