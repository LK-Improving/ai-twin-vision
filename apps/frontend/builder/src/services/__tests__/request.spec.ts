// @vitest-environment jsdom
import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosInstance,
  type InternalAxiosRequestConfig,
} from 'axios';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BizCode } from '@dt/shared-types';

const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

let instance: AxiosInstance;
let http: typeof import('@/services/request').http;
let ApiError: typeof import('@/services/request').ApiError;

beforeAll(async () => {
  const create = axios.create.bind(axios);
  vi.spyOn(axios, 'create').mockImplementation((config) => {
    instance = create(config);
    return instance;
  });
  ({ http, ApiError } = await import('@/services/request'));
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

function reply(status: number, data: unknown) {
  instance.defaults.adapter = async (config) => {
    const response = {
      status,
      statusText: 'unsafe status text',
      data,
      headers: new AxiosHeaders(),
      config,
    };
    if (status >= 400)
      throw new AxiosError(
        'unsafe transport details',
        'ERR_BAD_RESPONSE',
        config,
        undefined,
        response,
      );
    return response;
  };
}

describe('HTTP 错误归一化', () => {
  it.each([200, 500])('参考图启动的已知业务错误显示安全配置提示 (HTTP %i)', async (status) => {
    const message = '视觉模型未配置，请配置 VISION_API_URL、VISION_API_KEY 和 VISION_MODEL';
    reply(status, { code: BizCode.AI_GENERATE_FAILED, message });
    const error = await http.post('/ai/scene/tasks/reference-image').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: BizCode.AI_GENERATE_FAILED, message });
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it('参考图 multipart API 将安全错误传给调用方', async () => {
    const { startAiSceneReferenceTaskApi } = await import('@/services/api/scene');
    const message = '视觉模型未配置，请配置 VISION_API_URL、VISION_API_KEY 和 VISION_MODEL';
    reply(500, { code: BizCode.AI_GENERATE_FAILED, message });
    const image = new File(['image'], 'reference.png', { type: 'image/png' });
    const request = { prompt: '测试' } as Parameters<typeof startAiSceneReferenceTaskApi>[0];
    await expect(startAiSceneReferenceTaskApi(request, image)).rejects.toMatchObject({
      code: BizCode.AI_GENERATE_FAILED,
      message,
    });
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it('业务错误使用服务端提示，缺失提示回退已知默认值', async () => {
    reply(400, { code: BizCode.SCENE_NAME_DUPLICATE, message: '场景名称冲突，请修改名称' });
    await expect(http.get('/test')).rejects.toMatchObject({
      code: BizCode.SCENE_NAME_DUPLICATE,
      message: '场景名称冲突，请修改名称',
    });
    expect(toast.error).toHaveBeenLastCalledWith('场景名称冲突，请修改名称');
    reply(200, { code: BizCode.AI_QUOTA_EXCEEDED });
    await expect(http.get('/test')).rejects.toMatchObject({ message: '生成次数超出配额' });
  });

  it('不泄露未知业务码、异常 500 和带未知上游细节的生成错误', async () => {
    for (const [status, code] of [
      [400, 98765],
      [500, 500],
      [500, BizCode.AI_GENERATE_FAILED],
    ] as const) {
      reply(status, { code, message: 'secret upstream details' });
      const error = await http.get('/test').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as Error).message).not.toContain('secret');
      expect(toast.error.mock.lastCall?.[0]).not.toContain('secret');
    }
  });

  it('HTTP 5xx 无可信业务错误时显示服务器错误，403 保留权限提示', async () => {
    reply(502, 'gateway secret');
    await expect(http.get('/test')).rejects.toMatchObject({
      code: 502,
      message: '服务器开小差了，请稍后重试',
    });
    expect(toast.error).toHaveBeenLastCalledWith('服务器开小差了，请稍后重试');
    reply(403, { code: 403, message: 'Forbidden' });
    await expect(http.get('/test')).rejects.toBeInstanceOf(ApiError);
    expect(toast.warning).toHaveBeenCalledWith('权限不足，请联系管理员');
  });

  it.each([
    ['ECONNABORTED', '请求超时，请稍后重试'],
    ['ERR_NETWORK', '网络异常，无法连接服务器'],
  ])('保留 %s 提示', async (code, message) => {
    instance.defaults.adapter = async (config) => {
      throw new AxiosError('unsafe', code, config);
    };
    await expect(http.get('/test')).rejects.toMatchObject({ message });
    expect(toast.error).toHaveBeenLastCalledWith(message);
  });

  it('成功解包并保持非标准响应透传', async () => {
    reply(200, { code: 200, data: { ok: true } });
    await expect(http.get('/test')).resolves.toEqual({ ok: true });
    reply(200, { raw: true });
    await expect(http.get('/test')).resolves.toMatchObject({ data: { raw: true } });
  });

  it('401 后续期并重放请求', async () => {
    const storage = await import('@/utils/storage');
    vi.spyOn(storage, 'getRefreshToken').mockReturnValue('refresh');
    vi.spyOn(storage, 'getAccessToken').mockReturnValue('access');
    vi.spyOn(storage, 'setTokens').mockImplementation(() => {});
    let count = 0;
    instance.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url === '/auth/refresh')
        return {
          status: 200,
          statusText: 'OK',
          data: {
            code: 200,
            data: { accessToken: 'new', refreshToken: 'new-refresh', expiresIn: 3600 },
          },
          headers: new AxiosHeaders(),
          config,
        };
      count++;
      if (count === 1)
        throw new AxiosError('unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
          status: 401,
          statusText: 'Unauthorized',
          data: { code: 401 },
          headers: new AxiosHeaders(),
          config,
        });
      return {
        status: 200,
        statusText: 'OK',
        data: { code: 200, data: 'ok' },
        headers: new AxiosHeaders(),
        config,
      };
    };
    await expect(http.get('/test')).resolves.toBe('ok');
    expect(count).toBe(2);
  });
});
