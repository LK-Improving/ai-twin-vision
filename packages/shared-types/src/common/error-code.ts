/**
 * 错误码规范（详细设计文档 4.1.4）
 * 2xx 成功 / 4xx 客户端错误 / 5xx 服务端错误
 * 业务错误码分段：
 *   10000-19999 通用业务
 *   20000-29999 场景模块
 *   30000-39999 组件模块
 *   40000-49999 数据模块
 *   50000-59999 系统模块
 */
export enum BizCode {
  // ---------- HTTP 语义码 ----------
  SUCCESS = 200,
  BAD_REQUEST = 400,
  UNAUTHORIZED = 401,
  FORBIDDEN = 403,
  NOT_FOUND = 404,
  CONFLICT = 409,
  PAYLOAD_TOO_LARGE = 413,
  UNSUPPORTED_MEDIA_TYPE = 415,
  TOO_MANY_REQUESTS = 429,
  INTERNAL_ERROR = 500,
  SERVICE_UNAVAILABLE = 503,

  // ---------- 10000-19999 通用业务 ----------
  COMMON_PARAM_INVALID = 10001,
  COMMON_RESOURCE_NOT_FOUND = 10002,
  COMMON_OPERATION_FAILED = 10003,
  COMMON_DUPLICATE_NAME = 10004,
  TOKEN_EXPIRED = 10010,
  TOKEN_INVALID = 10011,
  REFRESH_TOKEN_INVALID = 10012,
  ACCOUNT_DISABLED = 10013,
  ACCOUNT_OR_PASSWORD_ERROR = 10014,
  OLD_PASSWORD_MISMATCH = 10015,
  PERMISSION_DENIED = 10016,
  TENANT_EXPIRED = 10017,

  // ---------- 20000-29999 场景模块 ----------
  SCENE_NOT_FOUND = 20001,
  SCENE_VALIDATE_FAILED = 20002,
  SCENE_NAME_DUPLICATE = 20003,
  SCENE_PUBLISH_FAILED = 20004,
  SCENE_VERSION_NOT_FOUND = 20005,
  SCENE_LOCKED_BY_OTHER = 20006,
  SCENE_CLONE_FAILED = 20007,

  // ---------- 30000-39999 组件模块 ----------
  COMPONENT_NOT_FOUND = 30001,
  COMPONENT_SCHEMA_INVALID = 30002,
  COMPONENT_IN_USE = 30003,
  COMPONENT_TYPE_UNSUPPORTED = 30004,
  TEMPLATE_NOT_FOUND = 30010,

  // ---------- 40000-49999 数据模块 ----------
  DATA_SOURCE_NOT_FOUND = 40001,
  DATA_SOURCE_CONNECT_FAILED = 40002,
  DATA_MAPPING_INVALID = 40003,
  DEVICE_NOT_FOUND = 40010,
  DEVICE_OFFLINE = 40011,
  ALERT_RULE_INVALID = 40012,
  /** 点位未开放写控制、协议不支持写操作或写入值超出安全范围 */
  DEVICE_WRITE_NOT_ALLOWED = 40013,
  /** 设备指令下发失败或被设备端拒绝 */
  DEVICE_COMMAND_FAILED = 40014,
  /** 设备指令下发超时未收到回执 */
  DEVICE_COMMAND_TIMEOUT = 40015,
  SCRIPT_EXECUTE_FAILED = 40020,

  // ---------- 31000-31999 对话式生成（AI 场景）模块 ----------
  AI_PROMPT_INVALID = 31001,
  AI_LLM_FAILED = 31002,
  AI_DSL_INVALID = 31003,
  AI_GENERATE_FAILED = 31004,
  AI_QUOTA_EXCEEDED = 31005,
  AI_TASK_NOT_FOUND = 31006,

  // ---------- 50000-59999 系统模块 ----------
  FILE_TYPE_NOT_ALLOWED = 50001,
  FILE_TOO_LARGE = 50002,
  FILE_UPLOAD_FAILED = 50003,
  FILE_NOT_FOUND = 50004,
  STORAGE_UNAVAILABLE = 50005,
  USER_NOT_FOUND = 50010,
  USERNAME_DUPLICATE = 50011,
  ROLE_NOT_FOUND = 50012,
  ROLE_IN_USE = 50013,
  SYSTEM_ROLE_READONLY = 50014,

  // ---------- 50020-50029 Cesium Ion 资产令牌 ----------
  /** 服务端未配置长期 token：前端应降级为「不加载 ION 图层」而不是报错阻断大屏 */
  CESIUM_ION_NOT_CONFIGURED = 50020,
  /** 向 Ion 要 endpoint 失败（网络/上游 4xx、5xx） */
  CESIUM_ION_ENDPOINT_FAILED = 50021,
  /** 请求的 assetId 不在该已发布大屏实际引用的 ION 图层里（防把签发接口当开放代理） */
  CESIUM_ION_ASSET_NOT_ALLOWED = 50022,
}

/** 错误码 → 默认中文提示 */
export const BIZ_CODE_MESSAGE: Record<number, string> = {
  [BizCode.SUCCESS]: 'success',
  [BizCode.BAD_REQUEST]: '请求参数错误',
  [BizCode.UNAUTHORIZED]: '未认证或令牌已失效',
  [BizCode.FORBIDDEN]: '权限不足',
  [BizCode.NOT_FOUND]: '资源不存在',
  [BizCode.CONFLICT]: '资源冲突',
  [BizCode.PAYLOAD_TOO_LARGE]: '请求体过大',
  [BizCode.UNSUPPORTED_MEDIA_TYPE]: '不支持的媒体类型',
  [BizCode.TOO_MANY_REQUESTS]: '请求过于频繁，请稍后再试',
  [BizCode.INTERNAL_ERROR]: '服务器内部错误',
  [BizCode.SERVICE_UNAVAILABLE]: '服务暂不可用',

  [BizCode.COMMON_PARAM_INVALID]: '参数校验失败',
  [BizCode.COMMON_RESOURCE_NOT_FOUND]: '资源不存在',
  [BizCode.COMMON_OPERATION_FAILED]: '操作失败',
  [BizCode.COMMON_DUPLICATE_NAME]: '名称已存在',
  [BizCode.TOKEN_EXPIRED]: '访问令牌已过期',
  [BizCode.TOKEN_INVALID]: '访问令牌无效',
  [BizCode.REFRESH_TOKEN_INVALID]: '刷新令牌无效或已过期',
  [BizCode.ACCOUNT_DISABLED]: '账号已被禁用',
  [BizCode.ACCOUNT_OR_PASSWORD_ERROR]: '用户名或密码错误',
  [BizCode.OLD_PASSWORD_MISMATCH]: '原密码不正确',
  [BizCode.PERMISSION_DENIED]: '无权执行该操作',
  [BizCode.TENANT_EXPIRED]: '租户服务已到期',

  [BizCode.SCENE_NOT_FOUND]: '场景不存在',
  [BizCode.SCENE_VALIDATE_FAILED]: '场景存在未解决的校验错误',
  [BizCode.SCENE_NAME_DUPLICATE]: '场景名称已存在',
  [BizCode.SCENE_PUBLISH_FAILED]: '场景发布失败',
  [BizCode.SCENE_VERSION_NOT_FOUND]: '场景版本不存在',
  [BizCode.SCENE_LOCKED_BY_OTHER]: '场景正被其他成员编辑',
  [BizCode.SCENE_CLONE_FAILED]: '场景克隆失败',

  [BizCode.COMPONENT_NOT_FOUND]: '组件不存在',
  [BizCode.COMPONENT_SCHEMA_INVALID]: '组件配置 Schema 非法',
  [BizCode.COMPONENT_IN_USE]: '组件已被场景引用，无法删除',
  [BizCode.COMPONENT_TYPE_UNSUPPORTED]: '不支持的组件类型',
  [BizCode.TEMPLATE_NOT_FOUND]: '模板不存在',

  [BizCode.AI_PROMPT_INVALID]: '生成描述为空或超出长度限制',
  [BizCode.AI_LLM_FAILED]: 'AI 解析失败，请稍后重试',
  [BizCode.AI_DSL_INVALID]: '场景描述解析结果不合法',
  [BizCode.AI_GENERATE_FAILED]: '三维场景生成失败',
  [BizCode.AI_QUOTA_EXCEEDED]: '生成次数超出配额',
  [BizCode.AI_TASK_NOT_FOUND]: '生成任务不存在',

  [BizCode.DATA_SOURCE_NOT_FOUND]: '数据源不存在',
  [BizCode.DATA_SOURCE_CONNECT_FAILED]: '数据源连通性测试失败',
  [BizCode.DATA_MAPPING_INVALID]: '数据映射规则非法',
  [BizCode.DEVICE_NOT_FOUND]: '设备不存在',
  [BizCode.DEVICE_OFFLINE]: '设备离线',
  [BizCode.ALERT_RULE_INVALID]: '告警规则非法',
  [BizCode.DEVICE_WRITE_NOT_ALLOWED]: '该设备点位未开放写控制或写入值超出允许范围',
  [BizCode.DEVICE_COMMAND_FAILED]: '设备控制指令下发失败',
  [BizCode.DEVICE_COMMAND_TIMEOUT]: '设备控制指令等待回执超时',
  [BizCode.SCRIPT_EXECUTE_FAILED]: '脚本执行失败',

  [BizCode.FILE_TYPE_NOT_ALLOWED]: '不允许的文件类型',
  [BizCode.FILE_TOO_LARGE]: '文件超出大小限制',
  [BizCode.FILE_UPLOAD_FAILED]: '文件上传失败',
  [BizCode.FILE_NOT_FOUND]: '文件不存在',
  [BizCode.STORAGE_UNAVAILABLE]: '对象存储不可用',
  [BizCode.USER_NOT_FOUND]: '用户不存在',
  [BizCode.USERNAME_DUPLICATE]: '用户名已存在',
  [BizCode.ROLE_NOT_FOUND]: '角色不存在',
  [BizCode.ROLE_IN_USE]: '角色已分配用户，无法删除',
  [BizCode.SYSTEM_ROLE_READONLY]: '系统内置角色不可修改',

  [BizCode.CESIUM_ION_NOT_CONFIGURED]: '服务端未配置 Cesium Ion 令牌',
  [BizCode.CESIUM_ION_ENDPOINT_FAILED]: 'Cesium Ion 资产令牌签发失败',
  [BizCode.CESIUM_ION_ASSET_NOT_ALLOWED]: '该资产不属于此大屏引用的 Ion 图层',
};

/** 获取错误码对应的默认文案 */
export function resolveBizMessage(code: number, fallback = '操作失败'): string {
  return BIZ_CODE_MESSAGE[code] ?? fallback;
}

/** 业务码映射到 HTTP 状态码（供 Exception Filter 使用） */
export function toHttpStatus(code: number): number {
  if (code >= 100 && code < 600) return code;
  // 认证/权限类业务码需要回落到 401/403，前端拦截器依赖
  if (
    code === BizCode.TOKEN_EXPIRED ||
    code === BizCode.TOKEN_INVALID ||
    code === BizCode.REFRESH_TOKEN_INVALID ||
    code === BizCode.ACCOUNT_OR_PASSWORD_ERROR ||
    code === BizCode.ACCOUNT_DISABLED
  ) {
    return 401;
  }
  if (code === BizCode.PERMISSION_DENIED || code === BizCode.TENANT_EXPIRED) {
    return 403;
  }
  // Ion 资产白名单不命中或禁止写控制均属于调用方越权尝试，保留 403
  if (code === BizCode.CESIUM_ION_ASSET_NOT_ALLOWED || code === BizCode.DEVICE_WRITE_NOT_ALLOWED) {
    return 403;
  }
  // 未配置 = 能力不具备（503）；上游签发/设备下发失败 = 网关类错误（502）；设备指令超时 = 504
  if (code === BizCode.CESIUM_ION_NOT_CONFIGURED) {
    return 503;
  }
  if (code === BizCode.CESIUM_ION_ENDPOINT_FAILED || code === BizCode.DEVICE_COMMAND_FAILED) {
    return 502;
  }
  if (code === BizCode.DEVICE_COMMAND_TIMEOUT) {
    return 504;
  }
  if (
    code === BizCode.SCENE_NOT_FOUND ||
    code === BizCode.COMPONENT_NOT_FOUND ||
    code === BizCode.DATA_SOURCE_NOT_FOUND ||
    code === BizCode.DEVICE_NOT_FOUND ||
    code === BizCode.FILE_NOT_FOUND ||
    code === BizCode.USER_NOT_FOUND ||
    code === BizCode.TEMPLATE_NOT_FOUND ||
    code === BizCode.SCENE_VERSION_NOT_FOUND ||
    code === BizCode.ROLE_NOT_FOUND ||
    code === BizCode.COMMON_RESOURCE_NOT_FOUND ||
    code === BizCode.AI_TASK_NOT_FOUND
  ) {
    return 404;
  }
  if (code === BizCode.AI_QUOTA_EXCEEDED) {
    return 429;
  }
  if (code === BizCode.AI_PROMPT_INVALID || code === BizCode.AI_DSL_INVALID) {
    return 400;
  }
  if (code === BizCode.AI_LLM_FAILED || code === BizCode.AI_GENERATE_FAILED) {
    return 500;
  }
  // 其余业务错误统一回落 400：响应体的 code 才是业务语义的载体，
  // HTTP 状态只表达传输层类别（BizException 直接用它作为 status，不返 200）。
  return 400;
}
