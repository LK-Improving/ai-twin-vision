import { resolve } from 'node:path';

/** 应用配置类型，供 ConfigService 泛型使用 */
export interface AppConfig {
  env: string;
  name: string;
  port: number;
  apiPrefix: string;
  apiVersion: string;
  corsOrigins: string[];
  database: {
    host: string;
    port: number;
    username: string;
    password: string;
    database: string;
    poolMin: number;
    poolMax: number;
    logging: boolean;
    synchronize: boolean;
    /** 应用启动时是否自动执行待处理迁移（默认 false） */
    migrationsRun: boolean;
  };
  redis: {
    host: string;
    port: number;
    password?: string;
    db: number;
  };
  realtime: {
    mqttIngest: {
      enabled: boolean;
      defaultBrokerUrl: string;
      username?: string;
      password?: string;
      clientIdPrefix: string;
      /** 设备在线状态落库节流窗口（毫秒） */
      statusThrottleMs: number;
    };
    modbusIngest: {
      enabled: boolean;
      defaultHost: string;
      defaultPort: number;
      defaultPollIntervalMs: number;
      defaultTimeoutMs: number;
      reconnectMinMs: number;
      reconnectMaxMs: number;
    };
    opcuaIngest: {
      enabled: boolean;
      defaultEndpointUrl: string;
      defaultSamplingIntervalMs: number;
      defaultTimeoutMs: number;
      reconnectMinMs: number;
      reconnectMaxMs: number;
    };
    /** 大屏公开访问票据有效期（秒），用于 /screen/:token 的 WS 握手 */
    screenTicketTtlSec: number;
  };
  /**
   * Cesium Ion：长期 token **只存在于服务端**（对账表 D-14）。
   * 前端不得拿到它，只能用登录态/发布令牌换单资产短令牌。
   */
  cesiumIon: {
    token: string;
    apiBase: string;
    /** 短令牌在 Redis 里的缓存上限（秒）；实际 TTL 还会被令牌自身 exp 提前剪掉 */
    cacheTtlSec: number;
    /** 访问 Ion API 的硬超时（毫秒），避免上游卡住时挂住请求线程 */
    timeoutMs: number;
  };
  jwt: {
    accessSecret: string;
    accessExpiresIn: string;
    refreshSecret: string;
    refreshExpiresIn: string;
  };
  storage: {
    /** 支持 local（本地持久卷）与 s3（MinIO / S3 兼容对象存储，minio 别名自动归一化为 s3） */
    driver: 'local' | 's3';
    localDir: string;
    maxSize: number;
    minio: {
      endPoint: string;
      port: number;
      useSSL: boolean;
      accessKey: string;
      secretKey: string;
      bucket: string;
      region: string;
    };
  };
}

const toNumber = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && value !== undefined && value !== '' ? parsed : fallback;
};

const toBoolean = (value: string | undefined, fallback = false): boolean => {
  if (value === undefined || value === '') return fallback;
  return value === 'true' || value === '1';
};

const DEV_SECRET_MARKERS = [
  'dev_access_secret',
  'dev_refresh_secret',
  'please_change_in_prod',
  'change_me',
];

function normalizeMinioEndPoint(raw: string): string {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('/')) {
    throw new Error(
      `MINIO_ENDPOINT="${raw}" 格式错误：请仅填写主机名或 IP（不要包含 http://、https:// 或路径，端口请使用 MINIO_PORT，HTTPS 请设置 MINIO_USE_SSL=true）。`,
    );
  }
  return trimmed;
}

function assertStorageDriver(raw: string | undefined): 'local' | 's3' {
  const driver = (raw ?? 'local').trim().toLowerCase();
  if (driver === 'local') return 'local';
  if (driver === 's3' || driver === 'minio') return 's3';
  throw new Error(
    `不支持的存储模式 STORAGE_DRIVER="${raw}"：仅支持 local（本地持久卷）或 s3 / minio（S3 兼容对象存储），禁止静默降级。`,
  );
}

function assertProductionSafety(
  env: string,
  cfg: {
    synchronize: boolean;
    accessSecret: string;
    refreshSecret: string;
    storageDriver: 'local' | 's3';
    rawMinioEndPoint: string;
    rawMinioBucket: string;
    rawMinioAccessKey: string;
    rawMinioSecretKey: string;
  },
): void {
  if (env !== 'production') return;
  if (cfg.synchronize) {
    throw new Error(
      '生产环境严禁开启 DB_SYNCHRONIZE=true，请改用版本化迁移（DB_MIGRATIONS_RUN=true 或 pnpm db:migrate）。',
    );
  }
  const hasWeakMarker = (s: string) => {
    const lower = s.trim().toLowerCase();
    return DEV_SECRET_MARKERS.some((marker) => lower.includes(marker));
  };
  const isWeakJwt = (s: string) => !s || s.length < 16 || hasWeakMarker(s);
  if (isWeakJwt(cfg.accessSecret) || isWeakJwt(cfg.refreshSecret)) {
    throw new Error(
      '生产环境必须配置高强度 JWT_ACCESS_SECRET 与 JWT_REFRESH_SECRET（至少 16 位且不可使用开发默认占位符）。',
    );
  }
  if (cfg.storageDriver === 's3') {
    if (!cfg.rawMinioEndPoint || !cfg.rawMinioBucket) {
      throw new Error(
        '生产环境启用 STORAGE_DRIVER=s3 时必须显式配置非空的 MINIO_ENDPOINT 与 MINIO_BUCKET。',
      );
    }
    const isWeakS3Cred = (s: string) => {
      const lower = s.trim().toLowerCase();
      return !lower || lower === 'minioadmin' || hasWeakMarker(lower);
    };
    if (isWeakS3Cred(cfg.rawMinioAccessKey) || isWeakS3Cred(cfg.rawMinioSecretKey)) {
      throw new Error(
        '生产环境启用 STORAGE_DRIVER=s3 时必须配置非默认、非占位符的 MINIO_ACCESS_KEY 与 MINIO_SECRET_KEY。',
      );
    }
  }
}

/**
 * 配置工厂：集中读取环境变量，避免业务代码散落 process.env。
 * 多环境通过 .env.dev / .env.test / .env.prod 加载（详细设计 6.1）。
 */
export default (): AppConfig => {
  const env = process.env.NODE_ENV ?? 'development';
  const synchronize = toBoolean(process.env.DB_SYNCHRONIZE, false);
  const accessSecret = process.env.JWT_ACCESS_SECRET ?? 'dev_access_secret';
  const refreshSecret = process.env.JWT_REFRESH_SECRET ?? 'dev_refresh_secret';
  const storageDriver = assertStorageDriver(process.env.STORAGE_DRIVER);
  const rawMinioEndPoint = (process.env.MINIO_ENDPOINT ?? '').trim();
  const rawMinioBucket = (process.env.MINIO_BUCKET ?? '').trim();
  const rawMinioAccessKey = (process.env.MINIO_ACCESS_KEY ?? '').trim();
  const rawMinioSecretKey = (process.env.MINIO_SECRET_KEY ?? '').trim();
  const minioEndPoint = normalizeMinioEndPoint(rawMinioEndPoint || 'localhost');
  const minioBucket = rawMinioBucket || 'digital-twin';
  const minioAccessKey = rawMinioAccessKey || 'minioadmin';
  const minioSecretKey = rawMinioSecretKey || 'minioadmin';
  const minioRegion = (process.env.MINIO_REGION ?? 'us-east-1').trim() || 'us-east-1';

  assertProductionSafety(env, {
    synchronize,
    accessSecret,
    refreshSecret,
    storageDriver,
    rawMinioEndPoint,
    rawMinioBucket,
    rawMinioAccessKey,
    rawMinioSecretKey,
  });

  return {
    env,
    name: process.env.APP_NAME ?? 'digital-twin-platform',
    port: toNumber(process.env.API_PORT, 3000),
    apiPrefix: process.env.API_PREFIX ?? 'api',
    apiVersion: process.env.API_VERSION ?? 'v1',
    corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    database: {
      host: process.env.POSTGRES_HOST ?? 'localhost',
      port: toNumber(process.env.POSTGRES_PORT, 5432),
      username: process.env.POSTGRES_USER ?? 'postgres',
      password: process.env.POSTGRES_PASSWORD ?? 'root',
      database: process.env.POSTGRES_DB ?? 'digital_twin',
      poolMin: toNumber(process.env.DB_POOL_MIN, 5),
      poolMax: toNumber(process.env.DB_POOL_MAX, 20),
      logging: toBoolean(process.env.DB_LOGGING, false),
      synchronize,
      // 默认不在应用启动时自动跑迁移：避免“重启意外改库”。
      // 生产推荐显式打开（DB_MIGRATIONS_RUN=true）并配合部署前备份。
      migrationsRun: toBoolean(process.env.DB_MIGRATIONS_RUN, false),
    },
    redis: {
      host: process.env.REDIS_HOST ?? 'localhost',
      port: toNumber(process.env.REDIS_PORT, 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      db: toNumber(process.env.REDIS_DB, 0),
    },
    realtime: {
      mqttIngest: {
        enabled: toBoolean(process.env.MQTT_INGEST_ENABLED, true),
        defaultBrokerUrl: process.env.MQTT_INGEST_BROKER_URL ?? 'mqtt://localhost:1883',
        username: process.env.MQTT_INGEST_USERNAME || undefined,
        password: process.env.MQTT_INGEST_PASSWORD || undefined,
        clientIdPrefix: process.env.MQTT_INGEST_CLIENT_ID_PREFIX ?? 'dt-ingest',
        statusThrottleMs: toNumber(process.env.MQTT_STATUS_THROTTLE_MS, 30_000),
      },
      modbusIngest: {
        enabled: toBoolean(process.env.MODBUS_INGEST_ENABLED, true),
        defaultHost: process.env.MODBUS_DEFAULT_HOST ?? '127.0.0.1',
        defaultPort: toNumber(process.env.MODBUS_DEFAULT_PORT, 5020),
        defaultPollIntervalMs: toNumber(process.env.MODBUS_POLL_INTERVAL_MS, 2_000),
        defaultTimeoutMs: toNumber(process.env.MODBUS_TIMEOUT_MS, 3_000),
        reconnectMinMs: toNumber(process.env.MODBUS_RECONNECT_MIN_MS, 1_000),
        reconnectMaxMs: toNumber(process.env.MODBUS_RECONNECT_MAX_MS, 15_000),
      },
      opcuaIngest: {
        enabled: toBoolean(process.env.OPCUA_INGEST_ENABLED, true),
        defaultEndpointUrl:
          process.env.OPCUA_DEFAULT_ENDPOINT_URL ?? 'opc.tcp://127.0.0.1:4840/UA/DigitalTwinSim',
        defaultSamplingIntervalMs: toNumber(process.env.OPCUA_SAMPLING_INTERVAL_MS, 1_000),
        defaultTimeoutMs: toNumber(process.env.OPCUA_TIMEOUT_MS, 5_000),
        reconnectMinMs: toNumber(process.env.OPCUA_RECONNECT_MIN_MS, 1_000),
        reconnectMaxMs: toNumber(process.env.OPCUA_RECONNECT_MAX_MS, 15_000),
      },
      screenTicketTtlSec: toNumber(process.env.SCREEN_TICKET_TTL_SEC, 7_200),
    },
    cesiumIon: {
      // 空字符串 = 未配置；asset-token 接口会回 503，而不是“默默返回一个能用的令牌”
      token: process.env.CESIUM_ION_TOKEN ?? '',
      apiBase: process.env.CESIUM_ION_API_BASE ?? 'https://api.cesium.com/v1',
      cacheTtlSec: toNumber(process.env.CESIUM_ION_CACHE_TTL_SEC, 3_300),
      timeoutMs: toNumber(process.env.CESIUM_ION_TIMEOUT_MS, 8_000),
    },
    jwt: {
      accessSecret,
      accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN ?? '15m',
      refreshSecret,
      refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
    },
    storage: {
      driver: storageDriver,
      // 使用 path.resolve：同时支持相对路径（./uploads）与容器绝对挂载路径（/app/uploads）
      localDir: resolve(process.cwd(), process.env.LOCAL_STORAGE_DIR ?? 'uploads'),
      maxSize: toNumber(process.env.UPLOAD_MAX_SIZE, 500 * 1024 * 1024),
      minio: {
        endPoint: minioEndPoint,
        port: toNumber(process.env.MINIO_PORT, 9000),
        useSSL: toBoolean(process.env.MINIO_USE_SSL, false),
        accessKey: minioAccessKey,
        secretKey: minioSecretKey,
        bucket: minioBucket,
        region: minioRegion,
      },
    },
  };
};
