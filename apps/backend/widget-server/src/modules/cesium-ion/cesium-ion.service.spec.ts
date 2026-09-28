import { Logger } from '@nestjs/common';
import { BizCode } from '@dt/shared-types';
import { CesiumIonService } from './cesium-ion.service';

/** 服务端长期令牌：任何情况下都不允许出现在返回值或日志里 */
const LONG_TOKEN = 'ion-long-token-must-never-reach-client';

/** 造一枚 exp 在 now+sec 之后的假 Ion 短期令牌（本服务只读 payload，不验签） */
function fakeIonJwt(sec: number): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + sec, assetId: 1 }),
  ).toString('base64url');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.signature`;
}

/**
 * 上游真实响应形状（2026-09-25 真跑 api.cesium.com 得到）。
 * 两种形状都要支持：
 * - 自建资产（asset 1）→ url + accessToken + type
 * - 第三方托管（asset 2）→ externalType + options，**没有** url/accessToken
 */
function endpointBody(overrides: Record<string, unknown> = {}) {
  return {
    type: 'TERRAIN',
    url: 'https://assets.ion.cesium.com/1/',
    accessToken: fakeIonJwt(3600),
    attributions: [{ html: '<span>© Cesium</span>', collapsible: true }],
    ...overrides,
  };
}

/** Bing 类资产的原样响应（真跑 asset 2 得到，key 已换成假值） */
function bingBody() {
  return {
    externalType: 'BING',
    type: 'IMAGERY',
    attributions: [{ html: '<span>© Bing</span>', collapsible: false }],
    options: { key: 'fake-bing-key', url: 'https://dev.virtualearth.net', mapStyle: 'Aerial' },
  };
}

function okResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

interface BuildOptions {
  token?: string;
  cacheTtlSec?: number;
  cachedValue?: unknown;
  fetchImpl?: jest.Mock;
}

function build(opts: BuildOptions = {}) {
  const redis = {
    get: jest.fn().mockResolvedValue(opts.cachedValue ?? null),
    set: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: () => ({
      token: opts.token ?? LONG_TOKEN,
      apiBase: 'https://api.cesium.com/v1',
      cacheTtlSec: opts.cacheTtlSec ?? 3300,
      timeoutMs: 8000,
    }),
  };
  const fetchMock = opts.fetchImpl ?? jest.fn();
  jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as never);
  const svc = new CesiumIonService(redis as never, config as never);
  return { svc, redis, fetchMock };
}

/** 缓存条目形状与返回契约一致 */
function cachedEntry(sec: number) {
  return {
    assetId: 1,
    url: 'https://assets.ion.cesium.com/1/',
    accessToken: fakeIonJwt(sec),
    type: 'TERRAIN',
    expiresAt: new Date(Date.now() + sec * 1000).toISOString(),
    attributions: null,
  };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('CesiumIonService', () => {
  it('未配置长期令牌时直接拒绝，且不打上游', async () => {
    const { svc, fetchMock } = build({ token: '' });
    await expect(svc.assetToken(1)).rejects.toMatchObject({
      bizCode: BizCode.CESIUM_ION_NOT_CONFIGURED,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('configured 反映的是「有没有长期令牌」，不是上游通不通', () => {
    expect(build({ token: '' }).svc.configured).toBe(false);
    expect(build().svc.configured).toBe(true);
  });

  it('按 ion 真实字段解析 endpoint，并回传 url/type/过期时间', async () => {
    const { svc, fetchMock } = build({
      fetchImpl: jest.fn().mockResolvedValue(okResponse(endpointBody())),
    });

    const res = await svc.assetToken(2);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.cesium.com/v1/assets/2/endpoint');
    // 长期令牌只允许出现在**发往 Ion 的请求头**里
    expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${LONG_TOKEN}` });
    expect(res).toMatchObject({
      assetId: 2,
      url: 'https://assets.ion.cesium.com/1/',
      type: 'TERRAIN',
      cached: false,
    });
    expect(new Date(res.expiresAt as string).getTime()).toBeGreaterThan(Date.now() + 3500_000);
  });

  it('attributions 数组要合并成 HTML 字符串（不是原样透传对象数组）', async () => {
    const { svc } = build({
      fetchImpl: jest.fn().mockResolvedValue(
        okResponse(
          endpointBody({
            attributions: [{ html: '<span>A</span>' }, { html: '<span>B</span>' }],
          }),
        ),
      ),
    });
    const res = await svc.assetToken(1);
    expect(res.attributions).toBe('<span>A</span> <span>B</span>');
  });

  it('第三方托管资产（BING）没有 accessToken，仍要原样透传 options', async () => {
    const { svc, redis } = build({
      fetchImpl: jest.fn().mockResolvedValue(okResponse(bingBody())),
    });

    const res = await svc.assetToken(2);

    expect(res).toMatchObject({
      assetId: 2,
      type: 'IMAGERY',
      externalType: 'BING',
      attributions: '<span>© Bing</span>',
    });
    expect(res.accessToken).toBeUndefined();
    expect(res.options?.key).toBe('fake-bing-key');
    // 拿不到 exp → expiresAt 为 null，按配置上限缓存（不能因无令牌就不缓存）
    expect(res.expiresAt).toBeNull();
    expect(redis.set).toHaveBeenCalledWith(expect.any(String), expect.anything(), 3300);
  });

  it('返回值里不得出现长期令牌（这是本功能存在的唯一理由）', async () => {
    const { svc } = build({
      fetchImpl: jest.fn().mockResolvedValue(okResponse(endpointBody())),
    });
    const res = await svc.assetToken(1);
    expect(JSON.stringify(res)).not.toContain(LONG_TOKEN);
  });

  it('缓存命中且离过期还早 → 不打上游', async () => {
    const { svc, fetchMock } = build({ cachedValue: cachedEntry(3600) });

    const res = await svc.assetToken(1);

    expect(res.cached).toBe(true);
    expect(res.url).toBe('https://assets.ion.cesium.com/1/');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('缓存里那枚快过期的令牌不算命中，重新签发', async () => {
    const { svc, fetchMock } = build({
      cachedValue: cachedEntry(30),
      fetchImpl: jest.fn().mockResolvedValue(okResponse(endpointBody())),
    });

    const res = await svc.assetToken(1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.cached).toBe(false);
  });

  it('缓存 TTL 取「配置上限」与「令牌剩余-提前量」的较小值', async () => {
    const short = build({
      fetchImpl: jest
        .fn()
        .mockResolvedValue(okResponse(endpointBody({ accessToken: fakeIonJwt(600) }))),
    });
    await short.svc.assetToken(1);
    const ttlShort = short.redis.set.mock.calls[0][2] as number;
    expect(ttlShort).toBeGreaterThan(400);
    expect(ttlShort).toBeLessThan(600);

    const long = build({
      fetchImpl: jest
        .fn()
        .mockResolvedValue(okResponse(endpointBody({ accessToken: fakeIonJwt(7200) }))),
    });
    await long.svc.assetToken(1);
    expect(long.redis.set.mock.calls[0][2]).toBe(3300);
  });

  it('剩余时间不足以覆盖提前量时宁可不缓存（0 会被 Redis 当永不过期）', async () => {
    const { svc, redis } = build({
      fetchImpl: jest
        .fn()
        .mockResolvedValue(okResponse(endpointBody({ accessToken: fakeIonJwt(60) }))),
    });

    const res = await svc.assetToken(1);

    expect(res.accessToken).toBeTruthy();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('payload 解析不出 exp 时按上限缓存且 expiresAt 为 null', async () => {
    const { svc, redis } = build({
      fetchImpl: jest
        .fn()
        .mockResolvedValue(okResponse(endpointBody({ accessToken: 'not-a-jwt' }))),
    });

    const res = await svc.assetToken(1);

    expect(res.expiresAt).toBeNull();
    expect(redis.set).toHaveBeenCalledWith(expect.any(String), expect.anything(), 3300);
  });

  it.each([
    ['上游 404', { ok: false, status: 404, json: async () => ({}) }],
    [
      '上游缺 accessToken',
      { ok: true, status: 200, json: async () => endpointBody({ accessToken: '' }) },
    ],
    ['上游缺 url', { ok: true, status: 200, json: async () => endpointBody({ url: '' }) }],
    ['形状不认识（只有 type）', { ok: true, status: 200, json: async () => ({ type: '3D_TILE' }) }],
    ['缺 type', { ok: true, status: 200, json: async () => endpointBody({ type: undefined }) }],
  ])('%s → 收敛为签发失败业务码', async (_label, response) => {
    const { svc } = build({
      fetchImpl: jest.fn().mockResolvedValue(response as unknown as Response),
    });
    await expect(svc.assetToken(1)).rejects.toMatchObject({
      bizCode: BizCode.CESIUM_ION_ENDPOINT_FAILED,
    });
  });

  it('上游 401 INVALID_TOKEN（凭据问题）要在报错里说清来路', async () => {
    const { svc } = build({
      fetchImpl: jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ code: 'INVALID_TOKEN', message: 'Invalid access token' }),
      }),
    });

    const message = (await svc.assetToken(1).catch((e: Error) => e.message)) as string;
    expect(message).toContain('INVALID_TOKEN');
    expect(message).toContain('api.cesium.com');
  });

  it('上游回不可控文本时不回显，只留状态码', async () => {
    const hostile = '令牌泄露了：Bearer super-secret-value';
    const { svc } = build({
      fetchImpl: jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ code: hostile, detail: hostile }),
      }),
    });

    const message = (await svc.assetToken(1).catch((e: Error) => e.message)) as string;
    expect(message).not.toContain('super-secret-value');
    expect(message).toContain('400');
  });

  it('上游首次网络失败、重试后成功 → 不算签发失败', async () => {
    const fetchImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('connect failed'))
      .mockResolvedValueOnce(okResponse(endpointBody()));
    const { svc } = build({ fetchImpl });

    const res = await svc.assetToken(1);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(res.url).toBe('https://assets.ion.cesium.com/1/');
  });

  it('上游抛异常时记一条日志，但日志里不得出现长期令牌', async () => {
    // 必须 spy 原型方法：服务内部自己 new 了一个 Logger 实例，
    // 去 spy 另一块自建的 Logger 对象会得到一个「永远通过」的空断言。
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, fetchMock } = build({
      fetchImpl: jest
        .fn()
        .mockRejectedValue(new Error(`connect failed header Bearer ${LONG_TOKEN}`)),
    });

    await expect(svc.assetToken(1)).rejects.toMatchObject({
      bizCode: BizCode.CESIUM_ION_ENDPOINT_FAILED,
      message: '无法连接 Cesium Ion 服务',
    });
    // 重试确实发生了（而不是只试一次就报错）
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 先确认真的记了日志，再断言内容不含令牌（否则本用例会因“没人说话”而假绿）
    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2);
    const logged = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).not.toContain(LONG_TOKEN);
  });
});
