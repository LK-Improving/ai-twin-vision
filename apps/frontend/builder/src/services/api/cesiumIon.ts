import { http, ApiError } from '@/services/request';
import { BizCode, type IonAssetEndpointResult } from '@dt/shared-types';

/**
 * Cesium Ion 资产 endpoint 获取（对账表 D-14 / 迭代 2.2）。
 *
 * 长期令牌不进浏览器：这里只拿「单资产、短时效」的 endpoint（自建资产含 accessToken，
 * 第三方托管资产含 options.key），由后端用服务端保管的长期令牌去 ion 换。
 *
 * - 登录态（编辑器、预览）：`POST /cesium-ion/asset-token`
 * - 公开大屏（无登录态）：`POST /public/screens/:token/ion-asset-token`，
 *   后端会校验 assetId 确实在该场景引用的 ION 图层里，防止这条 @Public 路由被当开放代理解。
 *
 * 前端做一层内存缓存 + 并发去重：一屏可能同时挂多个 ION 图层，不去重就会在启动瞬间
 * 打若干次接口（后端虽有 Redis，但每次网络往返的延迟会直接推高首屏时间）。
 */

/** 距过期不足这么多毫秒就重新换（与后端留的余量同一取向，各自保守） */
const RENEW_LEEWAY_MS = 120_000;
/** 后端给不出 expiresAt 时（BING 类资产无 accessToken 也就无 exp），本地按这个时长缓存 */
const FALLBACK_TTL_MS = 600_000;

interface CacheEntry {
  endpoint: IonAssetEndpointResult;
  expiresAtMs: number;
  /** 该条目所属通道（登录态或某个发布令牌），防止同一资产跨通道串用 */
  owner: string;
}

const cache = new Map<number, CacheEntry>();
/** 按「通道:资产」去重：同一资产在登录态与发布大屏两条通道上不互相复用结果 */
const pending = new Map<string, Promise<IonAssetEndpointResult | undefined>>();
/** 同一资产的失败只提示一次，避免每次数据刷新都往控制台刷一条 */
const warned = new Set<number>();

/**
 * 取该资产当前有效的 endpoint；拿不到就返回 undefined，
 * 由渲染层决定回退还是跳过图层——一张大屏不该因为底图令牌失败而整体白屏。
 */
export function fetchIonAssetEndpoint(
  assetId: number,
  screenToken?: string,
): Promise<IonAssetEndpointResult | undefined> {
  const owner = screenToken ?? 'auth';
  const hit = cache.get(assetId);
  if (hit && hit.owner === owner && hit.expiresAtMs - RENEW_LEEWAY_MS > Date.now()) {
    return Promise.resolve(hit.endpoint);
  }
  const key = `${owner}:${assetId}`;
  const inflight = pending.get(key);
  if (inflight) return inflight;

  const task = request(assetId, screenToken, owner).finally(() => {
    pending.delete(key);
  });
  pending.set(key, task);
  return task;
}

function formatIonErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === BizCode.CESIUM_ION_NOT_CONFIGURED) {
      return '服务端未配置 Cesium Ion 令牌';
    }
    if (e.code === BizCode.CESIUM_ION_ASSET_NOT_ALLOWED) {
      return '当前大屏未授权访问该 Ion 资产';
    }
    if (
      e.code === 401 ||
      e.code === 403 ||
      e.code === BizCode.UNAUTHORIZED ||
      e.code === BizCode.FORBIDDEN
    ) {
      return `访问被拒绝（${e.code}），请检查登录态或资产授权`;
    }
    if (e.message) return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return '换取 Ion 资产短期令牌失败';
}

async function request(
  assetId: number,
  screenToken: string | undefined,
  owner: string,
): Promise<IonAssetEndpointResult | undefined> {
  const url = screenToken
    ? `/public/screens/${screenToken}/ion-asset-token`
    : '/cesium-ion/asset-token';
  try {
    const res = await http.post<IonAssetEndpointResult>(url, { assetId });
    if (!res?.type) {
      throw new Error('后端返回的 Ion endpoint 缺少 type 字段');
    }
    const parsed = res.expiresAt ? Date.parse(res.expiresAt) : Date.now() + FALLBACK_TTL_MS;
    if (res.expiresAt && !Number.isNaN(parsed) && parsed <= Date.now()) {
      throw new Error('后端签发的 Ion 短期令牌已过期');
    }
    cache.set(assetId, {
      endpoint: res,
      expiresAtMs: Number.isNaN(parsed) ? 0 : parsed,
      owner,
    });
    return res;
  } catch (e) {
    // 令牌被拒（过期/资产不属于该场景）时，本地缓存同样不能再信
    cache.delete(assetId);
    const reason = formatIonErrorMessage(e);
    const code = e instanceof ApiError ? e.code : undefined;
    if (code !== BizCode.CESIUM_ION_NOT_CONFIGURED && !warned.has(assetId)) {
      warned.add(assetId);
      console.warn(`[cesium-ion] 换取资产 ${assetId} 的 endpoint 失败：${reason}`, e);
    }
    throw new Error(reason);
  }
}

/** 页面切换或单测前后调用，避免带着旧通道的 endpoint 继续跑 */
export function resetIonEndpointCache(): void {
  cache.clear();
  pending.clear();
  warned.clear();
}
