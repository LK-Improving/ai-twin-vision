import { http, ApiError } from '@/services/request';
import { BizCode, type IonAssetTokenResult } from '@dt/shared-types';

/**
 * Cesium Ion 短期令牌获取（对账表 D-14 / 迭代 2.2）。
 *
 * 长期令牌不进浏览器：这里只拿「单资产、约 1 小时」的 endpoint 令牌，
 * 由后端用服务端保管的长期令牌去 Ion 换。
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
/** 后端给不出 expiresAt 时，本地按这个时长缓存 */
const FALLBACK_TTL_MS = 600_000;

interface CacheEntry {
  token: string;
  /** 绝对到期时刻（毫秒）；0 表示不可信，直接当未命中 */
  expiresAtMs: number;
  /** 该条目所属通道（登录态或某个发布令牌），防止同一资产跨通道串用 */
  owner: string;
}

const cache = new Map<number, CacheEntry>();
/** 按「通道:资产」去重：同一资产在登录态与发布大屏两条通道上不互相复用结果 */
const pending = new Map<string, Promise<string | undefined>>();
/** 同一资产的失败只提示一次，避免每次数据刷新都往控制台刷一条 */
const warned = new Set<number>();

/**
 * 取该资产当前有效的短期令牌；拿不到就返回 undefined，
 * 由渲染层决定回退还是跳过图层——一张大屏不该因为底图令牌失败而整体白屏。
 */
export function fetchIonAssetToken(
  assetId: number,
  screenToken?: string,
): Promise<string | undefined> {
  const owner = screenToken ?? 'auth';
  const hit = cache.get(assetId);
  if (hit && hit.owner === owner && hit.expiresAtMs - RENEW_LEEWAY_MS > Date.now()) {
    return Promise.resolve(hit.token);
  }
  const inflight = pending.get(`${owner}:${assetId}`);
  if (inflight) return inflight;

  const task = request(assetId, screenToken, owner).finally(() => {
    pending.delete(`${owner}:${assetId}`);
  });
  pending.set(`${owner}:${assetId}`, task);
  return task;
}

async function request(
  assetId: number,
  screenToken: string | undefined,
  owner: string,
): Promise<string | undefined> {
  const url = screenToken
    ? `/public/screens/${screenToken}/ion-asset-token`
    : '/cesium-ion/asset-token';
  try {
    const res = await http.post<IonAssetTokenResult>(url, { assetId });
    if (!res?.accessToken) return undefined;
    const parsed = res.expiresAt ? Date.parse(res.expiresAt) : Date.now() + FALLBACK_TTL_MS;
    cache.set(assetId, {
      token: res.accessToken,
      expiresAtMs: Number.isNaN(parsed) ? 0 : parsed,
      owner,
    });
    return res.accessToken;
  } catch (e) {
    // 50020 = 服务端未配置 Ion 令牌，属预期内的「能力不具备」，不刷屏
    const code = e instanceof ApiError ? e.code : undefined;
    if (code !== BizCode.CESIUM_ION_NOT_CONFIGURED && !warned.has(assetId)) {
      warned.add(assetId);
      console.warn(`[cesium-ion] 换取资产 ${assetId} 的短期令牌失败，ION 图层将回退或跳过`, e);
    }
    // 令牌被拒（过期/资产不属于该场景）时，本地缓存同样不能再信
    cache.delete(assetId);
    return undefined;
  }
}

/** 页面切换或单测前后调用，避免带着旧通道的令牌继续跑 */
export function resetIonTokenCache(): void {
  cache.clear();
  pending.clear();
  warned.clear();
}
