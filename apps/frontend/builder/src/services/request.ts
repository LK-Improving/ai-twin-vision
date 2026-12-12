import axios, {
  type AxiosError,
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import {
  BIZ_CODE_MESSAGE,
  BizCode,
  resolveBizMessage,
  type ApiResponse,
  type TokenPair,
} from '@dt/shared-types';
import {
  clearAuth,
  getAccessToken,
  getDeviceId,
  getExpiresIn,
  getRefreshToken,
  getTokenIssuedAt,
  setTokens,
} from '@/utils/storage';
import { useToast } from '@/composables/useToast';
import { createMockAdapter } from '@/services/mock';

/**
 * 业务错误：携带后端业务码，便于调用方按 code 分支。
 */
export class ApiError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

const instance: AxiosInstance = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api/v1',
  timeout: 30000,
});

/* ---------------- 请求拦截：注入令牌与设备指纹 ---------------- */
instance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = getAccessToken();
  config.headers = config.headers ?? {};
  if (token) {
    (config.headers as Record<string, string>).Authorization = `Bearer ${token}`;
  }
  (config.headers as Record<string, string>)['X-Device-Id'] = getDeviceId();
  return config;
});

/* ---------------- 无感续期（单例 refreshing Promise + 重放） ---------------- */
let refreshing: Promise<boolean> | null = null;

function isRefreshRequest(config?: InternalAxiosRequestConfig): boolean {
  return config?.url?.includes('/auth/refresh') ?? false;
}

function doRefresh(): Promise<boolean> {
  const refreshToken = getRefreshToken();
  const deviceId = getDeviceId();
  // 直连实例，绕过解包包装；响应拦截会把 ApiResponse 解包为 TokenPair
  return (
    instance.post('/auth/refresh', { refreshToken, deviceId }) as unknown as Promise<TokenPair>
  ).then((pair) => {
    setTokens({
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      expiresIn: pair.expiresIn,
    });
    return true;
  });
}

/**
 * 确保拿到一枚"仍然有效"的 Access Token。
 *
 * 供 HTTP 之外的通道复用（如 WebSocket 握手）：令牌未临近过期时直接返回缓存值，
 * 不发起网络请求；临近过期才走一次续期，并复用 refreshing 单例避免并发重复刷新。
 *
 * @param leewaySec 提前多少秒判定为"即将过期"，默认 60s
 * @returns 有效令牌；未登录或续期失败时返回空串
 */
export function ensureFreshToken(leewaySec = 60): Promise<string> {
  const refreshToken = getRefreshToken();
  if (!refreshToken) return Promise.resolve(getAccessToken());

  const expiresIn = getExpiresIn();
  const issuedAt = getTokenIssuedAt();
  const remainMs = issuedAt > 0 ? issuedAt + expiresIn * 1000 - Date.now() : 0;
  // 尚有余量（或无法判断签发时间时保守认为有效）→ 直接复用，不打扰服务端
  if (remainMs > leewaySec * 1000) return Promise.resolve(getAccessToken());

  if (!refreshing) {
    // 复用 refreshing 单例，与 HTTP 401 续期互斥；无论成败都复位，
    // 并保持 rejection 语义一致（失败不在此处跳转到登录页，交由调用方决定）
    refreshing = doRefresh().finally(() => {
      refreshing = null;
    });
  }
  return refreshing.then(() => getAccessToken()).catch(() => '');
}

function redirectLogin(): void {
  clearAuth();
  const current = window.location.pathname + window.location.search;
  if (!current.includes('/login')) {
    window.location.href = `/login?redirect=${encodeURIComponent(current)}`;
  }
}

const SERVER_ERROR = '服务器开小差了，请稍后重试';

// 31004 也会包装第三方原始异常；只允许已核实的固定服务端提示穿透。
const safeAiGenerationMessages = new Set([
  '视觉模型未配置，请配置 VISION_API_URL、VISION_API_KEY 和 VISION_MODEL',
  '真实模型未配置，请在服务端配置 LLM_API_URL、LLM_API_KEY 和 LLM_MODEL',
  '真实模型服务地址配置无效',
  '真实模型请求失败，请检查服务端配置和模型服务',
  '真实模型响应过大',
  '真实模型响应格式无效',
  '真实模型请求超时',
  '真实模型请求失败或响应格式无效',
  '真实模型规划内容不符合安全约束',
  '真实模型建筑规划不符合安全约束',
  '真实模型指标规划不符合安全约束',
]);

function responseError(body: unknown, status?: number): ApiError {
  const response = body && typeof body === 'object' ? (body as Partial<ApiResponse>) : undefined;
  const code =
    typeof response?.code === 'number' ? response.code : (status ?? BizCode.INTERNAL_ERROR);
  const message = typeof response?.message === 'string' ? response.message.trim() : '';
  const knownBusiness =
    code >= 10000 && Object.prototype.hasOwnProperty.call(BIZ_CODE_MESSAGE, code);
  if (knownBusiness) {
    const safeMessage =
      code !== BizCode.AI_GENERATE_FAILED || safeAiGenerationMessages.has(message);
    return new ApiError(code, (safeMessage && message) || resolveBizMessage(code));
  }
  if ((status !== undefined && status >= 500) || (code >= 500 && code < 600)) {
    return new ApiError(code, SERVER_ERROR);
  }
  // 标准 HTTP 4xx 文案可用于参数校验；未知业务码不透传原文。
  if (code >= 400 && code < 500 && Object.prototype.hasOwnProperty.call(BIZ_CODE_MESSAGE, code)) {
    return new ApiError(code, message || resolveBizMessage(code));
  }
  return new ApiError(code, '操作失败');
}

function toApiError(error: AxiosError<ApiResponse>): ApiError {
  if (!error.response) {
    if (
      error.code === 'ECONNABORTED' ||
      error.code === 'ETIMEDOUT' ||
      /timeout/i.test(error.message)
    ) {
      return new ApiError(BizCode.INTERNAL_ERROR, '请求超时，请稍后重试');
    }
    return new ApiError(BizCode.INTERNAL_ERROR, '网络异常，无法连接服务器');
  }
  return responseError(error.response.data, error.response.status);
}

function showErrorToast(error: ApiError): void {
  const toast = useToast();
  if (error.code === BizCode.FORBIDDEN) {
    toast.warning('权限不足，请联系管理员');
  } else {
    toast.error(error.message);
  }
}

/* ---------------- 响应拦截：解包 + 错误归一 ---------------- */
instance.interceptors.response.use(
  (response: AxiosResponse<ApiResponse>) => {
    const body = response.data;
    // 标准 ApiResponse：成功解包 data，业务错误 reject
    if (body && typeof body === 'object' && 'code' in body) {
      if (body.code === BizCode.SUCCESS) {
        return body.data as unknown as AxiosResponse;
      }
      const apiError = responseError(body, response.status);
      showErrorToast(apiError);
      return Promise.reject(apiError);
    }
    // 非标准响应原样透传
    return response;
  },
  (error: AxiosError<ApiResponse>) => {
    const status = error.response?.status;
    const config = error.config as InternalAxiosRequestConfig | undefined;

    // 401 无感续期（刷新接口自身 401 不再重试）
    if (status === 401 && config && !isRefreshRequest(config)) {
      const refreshToken = getRefreshToken();
      if (!refreshToken) {
        redirectLogin();
        return Promise.reject(toApiError(error));
      }
      if (!refreshing) {
        refreshing = doRefresh().catch((e) => {
          refreshing = null;
          redirectLogin();
          throw e;
        });
      }
      return refreshing.then(() => {
        const token = getAccessToken();
        config.headers = config.headers ?? {};
        (config.headers as Record<string, string>).Authorization = `Bearer ${token}`;
        // 标记重试，避免刷新接口再次触发续期
        (config.headers as Record<string, string>)['X-Retry'] = '1';
        return instance(config);
      }) as Promise<never>;
    }

    const apiError = toApiError(error);
    showErrorToast(apiError);
    return Promise.reject(apiError);
  },
);

/* ---------------- 统一封装（业务层直接拿到 data，类型即 T） ---------------- */
export const http = {
  get<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<T> {
    return instance.get(url, config) as unknown as Promise<T>;
  },
  post<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    return instance.post(url, data, config) as unknown as Promise<T>;
  },
  put<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    return instance.put(url, data, config) as unknown as Promise<T>;
  },
  patch<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    return instance.patch(url, data, config) as unknown as Promise<T>;
  },
  del<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<T> {
    return instance.delete(url, config) as unknown as Promise<T>;
  },
  /**
   * 文件上传：支持进度回调。
   * @param onProgress 0-100 百分比
   */
  upload<T = unknown>(
    url: string,
    formData: FormData,
    options?: {
      onProgress?: (percent: number) => void;
      method?: 'post' | 'put';
      config?: AxiosRequestConfig;
    },
  ): Promise<T> {
    const method = options?.method ?? 'post';
    const reqConfig: AxiosRequestConfig = {
      url,
      method,
      data: formData,
      headers: {
        ...(options?.config?.headers ?? {}),
        'Content-Type': 'multipart/form-data',
      },
      onUploadProgress: (e) => {
        if (options?.onProgress && e.total) {
          options.onProgress(Math.round((e.loaded / e.total) * 100));
        }
      },
    };
    return instance(reqConfig) as unknown as Promise<T>;
  },
};

/** 在启用 Mock 时安装本地适配器（main.ts 调用） */
export function setupRequestAdapter(): void {
  if (import.meta.env.VITE_USE_MOCK === 'true') {
    instance.defaults.adapter = createMockAdapter();
  }
}
