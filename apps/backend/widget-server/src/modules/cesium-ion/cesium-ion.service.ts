import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BizCode, type IonAssetEndpointResult } from '@dt/shared-types';
import { RedisService } from '../../redis/redis.service';
import { BizException } from '../../common/exceptions/biz.exception';
import type { AppConfig } from '../../config/configuration';

/**
 * Ion `/assets/{id}/endpoint` 响应里用到的字段子集。
 * 形状随资产类型变（真跑得到）：自建资产给 url+accessToken，
 * 第三方托管资产（externalType，如 BING）只给 options。
 */
interface IonEndpointPayload {
  type?: string;
  externalType?: string;
  url?: string;
  accessToken?: string;
  options?: { key?: string; url?: string; mapStyle?: string };
  attributions?: Array<{ html?: string }> | string | null;
}

const CACHE_PREFIX = 'cesium-ion:asset-token:';

/**
 * 距离令牌过期不足这么多秒就重新签发：否则会出现「刚发给前端就过期」的窗口，
 * 表现为影像图层偶发 401，很难排查。
 */
const RENEW_LEEWAY_SEC = 120;

/**
 * 上游请求的尝试次数。
 * 本机实测到“首次连接偶发 1s 内报 ERR_SOCKET_CONNECTION_TIMEOUT、紧接着重试就 200”
 * （双栈下 IPv6 尝试先失败、回退 IPv4 才成），所以只对**网络层失败**重试；
 * 上游已经回了 4xx/5xx 就不重复挨。次数取 2，不把它做成退避重试风暴。
 */
const UPSTREAM_ATTEMPTS = 2;
const UPSTREAM_RETRY_DELAY_MS = 300;

/** 重试前的小睡；只给毫秒数，不引入外部依赖 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cesium Ion 令牌服务（对账表 D-14 / 迭代 2.2）。
 *
 * 职责边界：
 * - 长期 token **只在本服务内部使用**，绝不出现在返回值、日志或异常消息里；
 * - 对外只发「单资产、约 1 小时」的 endpoint 令牌；
 * - Redis 做热缓存，命中即不打上游（Ion 有配额，逐图层逐次刷新会白烧额度）；
 * - 未配置或上游失败一律转成明确业务码，不静默降级成「返回一个看似可用的值」。
 */
@Injectable()
export class CesiumIonService {
  private readonly logger = new Logger(CesiumIonService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  private get options(): AppConfig['cesiumIon'] {
    return this.config.get<AppConfig['cesiumIon']>('cesiumIon')!;
  }

  /** 是否具备签发能力（供健康检查与前端降级判断使用） */
  get configured(): boolean {
    return Boolean(this.options?.token);
  }

  /**
   * 用长期 token 向 Ion 换该资产的短期 endpoint（自建资产含 accessToken，
   * 第三方托管资产含 options）。
   * 缓存命中条件：命中且距过期还有 RENEW_LEEWAY_SEC 以上（无 exp 的资产按 TTL 本身控频）。
   */
  async assetToken(assetId: number): Promise<IonAssetEndpointResult> {
    const opts = this.options;
    if (!opts?.token) {
      throw new BizException(BizCode.CESIUM_ION_NOT_CONFIGURED);
    }

    const key = `${CACHE_PREFIX}${assetId}`;
    const cached = await this.redis.get<IonAssetEndpointResult>(key);
    if (cached?.type && this.remainSec(cached.expiresAt) > RENEW_LEEWAY_SEC) {
      return { ...cached, cached: true };
    }

    const fresh = await this.requestEndpoint(assetId, opts);
    const ttl = this.ttlFor(fresh.expiresAt, opts.cacheTtlSec);
    // ttl <= 0 时**必须跳过缓存**：RedisService.set 对 0/undefined 会当成「永不过期」写入，
    // 一枚已过期的令牌被永久缓存就等于该资产从此枚旧令牌不可恢复。
    if (ttl > 0) {
      await this.redis.set(key, fresh, ttl);
    } else {
      this.logger.warn(`令牌有效窗口过短，本次不写缓存 asset=${assetId} ttl=${ttl}s`);
    }
    return { ...fresh, cached: false };
  }

  /** 向上游要 endpoint 响应；任何失败都收敛为 CESIUM_ION_ENDPOINT_FAILED，且不外泄上游响应体 */
  private async requestEndpoint(
    assetId: number,
    opts: AppConfig['cesiumIon'],
  ): Promise<IonAssetEndpointResult> {
    const url = `${opts.apiBase.replace(/\/+$/, '')}/assets/${assetId}/endpoint`;
    let res: Response | undefined;
    for (let attempt = 1; attempt <= UPSTREAM_ATTEMPTS; attempt += 1) {
      try {
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        break;
      } catch (error) {
        res = undefined;
        // 只记错误类型，不打印请求头（含长期 token）
        this.logger.warn(
          `请求 Ion endpoint 失败 asset=${assetId} 第 ${attempt}/${UPSTREAM_ATTEMPTS} 次：${(error as Error).name}`,
        );
        if (attempt < UPSTREAM_ATTEMPTS) await sleep(UPSTREAM_RETRY_DELAY_MS);
      }
    }
    if (!res) {
      throw new BizException(BizCode.CESIUM_ION_ENDPOINT_FAILED, '无法连接 Cesium Ion 服务');
    }
    if (!res.ok) {
      // 把上游的错误码带出来：配置错（令牌无效）与上游抽风（5xx）在排障上是两回事，
      // 只回一句“签发失败”会把人引向错误方向（本次实测就是这样：拿错了令牌却在日志里看不出来）。
      const upstreamCode = await this.readUpstreamErrorCode(res);
      this.logger.warn(
        `Ion endpoint 返回 ${res.status} asset=${assetId}${upstreamCode ? ` 上游码=${upstreamCode}` : ''}`,
      );
      const authRejected = res.status === 401 || res.status === 403;
      throw new BizException(
        BizCode.CESIUM_ION_ENDPOINT_FAILED,
        authRejected
          ? `Cesium Ion 令牌被上游拒绝（${res.status}${upstreamCode ? ` ${upstreamCode}` : ''}），请确认该 token 未被重新生成，或在服务端所在机器直连 api.cesium.com 复核`
          : `Cesium Ion 资产令牌签发失败（${res.status}${upstreamCode ? ` ${upstreamCode}` : ''}）`,
      );
    }

    const payload = (await res.json().catch(() => undefined)) as IonEndpointPayload | undefined;
    // 字段名与分派规则以真跑结果为准（不是早期猜测的 access_token / target）：
    // 自建资产 → url + accessToken；第三方托管（BING 等）→ externalType + options。
    // 两者都对不上的，宁可报错也不能当成功返回一个用不了的 endpoint。
    const usable = Boolean(
      (payload?.url && payload?.accessToken) || (payload?.externalType && payload?.options?.key),
    );
    if (!usable || !payload?.type) {
      this.logger.warn(
        `Ion endpoint 响应形状不认识 asset=${assetId} type=${payload?.type ?? '-'} ` +
          `externalType=${payload?.externalType ?? '-'} 有url=${Boolean(payload?.url)} ` +
          `有accessToken=${Boolean(payload?.accessToken)} 有options=${Boolean(payload?.options)}`,
      );
      throw new BizException(BizCode.CESIUM_ION_ENDPOINT_FAILED);
    }

    const expSec = payload.accessToken ? this.decodeJwtExp(payload.accessToken) : null;
    return {
      assetId,
      type: payload.type,
      ...(payload.externalType ? { externalType: payload.externalType } : {}),
      ...(payload.url ? { url: payload.url } : {}),
      ...(payload.accessToken ? { accessToken: payload.accessToken } : {}),
      ...(payload.options ? { options: payload.options } : {}),
      expiresAt: expSec === null ? null : new Date(expSec * 1000).toISOString(),
      attributions: this.mergeAttributions(payload.attributions),
      cached: false,
    };
  }

  /** ion 的署名是 `[{ html }]` 数组，合并成一段 HTML 交给消费端；无署名回 null */
  private mergeAttributions(raw: IonEndpointPayload['attributions']): string | null {
    if (typeof raw === 'string') return raw.trim() || null;
    if (!Array.isArray(raw)) return null;
    const merged = raw
      .map((item) => item?.html?.trim())
      .filter((html): html is string => Boolean(html))
      .join(' ');
    return merged || null;
  }

  /**
   * 只取上游响应体里的 `code` 字段，且只接受大写字母/下划线（如 `INVALID_TOKEN`）。
   * 直接透传上游文本会把不可控内容写进日志与对前端的 message，这里故意做白名单收敛。
   */
  private async readUpstreamErrorCode(res: Response): Promise<string | undefined> {
    try {
      const body = (await res.json()) as { code?: unknown };
      const code = typeof body?.code === 'string' ? body.code : '';
      return /^[A-Z][A-Z_]{0,31}$/.test(code) ? code : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 解析 JWT payload 里的 `exp`（秒）。
   * 这里**不需要**也**不应该**去验签：令牌由 Ion 签给 Cesium 客户端用的，
   * 我们只按声明决定缓存时长，验不动就当没有过期时间（走更保守的 TTL）。
   */
  private decodeJwtExp(jwt: string): number | null {
    const payload = jwt.split('.')[1];
    if (!payload) return null;
    try {
      const json = Buffer.from(payload, 'base64url').toString('utf-8');
      const exp = (JSON.parse(json) as { exp?: unknown }).exp;
      return typeof exp === 'number' && Number.isFinite(exp) ? Math.floor(exp) : null;
    } catch {
      return null;
    }
  }

  /** 剩余有效秒数；解析不出 exp 时返回 Infinity（视为「未过期」，由 TTL 上限兜住） */
  private remainSec(expiresAt: string | null): number {
    if (!expiresAt) return Number.POSITIVE_INFINITY;
    const ts = Date.parse(expiresAt);
    return Number.isNaN(ts) ? Number.POSITIVE_INFINITY : Math.floor((ts - Date.now()) / 1000);
  }

  /**
   * 缓存时长 = min(配置上限, 令牌剩余 - 提前量)，且不给负数。
   * 无 accessToken 的资产（BING 类）拿不到 exp，按配置上限缓存。
   */
  private ttlFor(expiresAt: string | null, capSec: number): number {
    const remain = this.remainSec(expiresAt);
    if (!Number.isFinite(remain)) return capSec;
    return Math.max(0, Math.min(capSec, remain - RENEW_LEEWAY_SEC));
  }
}
