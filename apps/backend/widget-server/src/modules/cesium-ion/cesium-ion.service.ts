import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BizCode, type IonAssetTokenResult } from '@dt/shared-types';
import { RedisService } from '../../redis/redis.service';
import { BizException } from '../../common/exceptions/biz.exception';
import type { AppConfig } from '../../config/configuration';

/** Ion `/assets/{id}/endpoint` 响应里用到的字段子集（其余字段本服务不关心也不透传） */
interface IonEndpointPayload {
  access_token?: string;
  attributions?: string | null;
}

const CACHE_PREFIX = 'cesium-ion:asset-token:';

/**
 * 距离令牌过期不足这么多秒就重新签发：否则会出现「刚发给前端就过期」的窗口，
 * 表现为影像图层偶发 401，很难排查。
 */
const RENEW_LEEWAY_SEC = 120;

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
   * 用长期 token 向 Ion 换一枚该资产的短期访问令牌。
   * 缓存命中条件：命中记录且距离过期还有 RENEW_LEEWAY_SEC 以上。
   */
  async assetToken(assetId: number): Promise<IonAssetTokenResult> {
    const opts = this.options;
    if (!opts?.token) {
      throw new BizException(BizCode.CESIUM_ION_NOT_CONFIGURED);
    }

    const key = `${CACHE_PREFIX}${assetId}`;
    const cached = await this.redis.get<IonAssetTokenResult>(key);
    if (cached?.accessToken && this.remainSec(cached.expiresAt) > RENEW_LEEWAY_SEC) {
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
  ): Promise<IonAssetTokenResult> {
    const url = `${opts.apiBase.replace(/\/+$/, '')}/assets/${assetId}/endpoint`;
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (error) {
      // 只记错误类型与耗时线索，绝不打印请求头（含长期 token）
      this.logger.warn(`请求 Ion endpoint 失败 asset=${assetId}：${(error as Error).name}`);
      throw new BizException(BizCode.CESIUM_ION_ENDPOINT_FAILED);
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
    const accessToken = payload?.access_token;
    if (!accessToken) {
      this.logger.warn(`Ion endpoint 响应缺少 access_token asset=${assetId}`);
      throw new BizException(BizCode.CESIUM_ION_ENDPOINT_FAILED);
    }

    const expSec = this.decodeJwtExp(accessToken);
    return {
      assetId,
      accessToken,
      expiresAt: expSec === null ? null : new Date(expSec * 1000).toISOString(),
      attributions: payload?.attributions ?? null,
      cached: false,
    };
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

  /** 缓存时长 = min(配置上限, 令牌剩余 - 提前量)，且不给负数 */
  private ttlFor(expiresAt: string | null, capSec: number): number {
    const remain = this.remainSec(expiresAt);
    if (!Number.isFinite(remain)) return capSec;
    return Math.max(0, Math.min(capSec, remain - RENEW_LEEWAY_SEC));
  }
}
