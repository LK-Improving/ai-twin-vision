import path from 'node:path';
import configuration from './configuration';

describe('configuration 存储模式与生产安全校验', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.STORAGE_DRIVER;
    delete process.env.LOCAL_STORAGE_DIR;
    delete process.env.NODE_ENV;
    delete process.env.DB_SYNCHRONIZE;
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.JWT_REFRESH_SECRET;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('默认启用 local 存储模式，且支持绝对路径 LOCAL_STORAGE_DIR', () => {
    process.env.LOCAL_STORAGE_DIR = path.resolve('/var/lib/dt/uploads');
    const cfg = configuration();
    expect(cfg.storage.driver).toBe('local');
    expect(cfg.storage.localDir).toBe(path.resolve('/var/lib/dt/uploads'));
  });

  it.each([
    ['s3', 's3'],
    ['S3', 's3'],
    ['minio', 's3'],
  ])('支持对象存储模式 STORAGE_DRIVER=%s 并归一化为 %s', (raw, expected) => {
    process.env.STORAGE_DRIVER = raw;
    const cfg = configuration();
    expect(cfg.storage.driver).toBe(expected);
    expect(cfg.storage.minio.region).toBe('us-east-1');
  });

  it.each(['oss', 'cos', 'invalid'])(
    '未知存储模式 STORAGE_DRIVER=%s 启动即 fail-fast',
    (driver) => {
      process.env.STORAGE_DRIVER = driver;
      expect(() => configuration()).toThrow(/不支持的存储模式/);
    },
  );

  it('生产模式启用 STORAGE_DRIVER=s3 时校验显式配置、禁止占位符与协议前缀', () => {
    process.env.NODE_ENV = 'production';
    process.env.STORAGE_DRIVER = 's3';
    process.env.JWT_ACCESS_SECRET = 'prod_strong_access_secret_0123456789';
    process.env.JWT_REFRESH_SECRET = 'prod_strong_refresh_secret_0123456789';
    delete process.env.MINIO_ENDPOINT;
    delete process.env.MINIO_BUCKET;
    process.env.MINIO_ACCESS_KEY = 'prod_s3_access_key';
    process.env.MINIO_SECRET_KEY = 'prod_s3_secret_key_strong';
    // 未显式配置 MINIO_ENDPOINT / MINIO_BUCKET 时不可用默认值蒙混过关
    expect(() => configuration()).toThrow(/MINIO_ENDPOINT/);

    process.env.MINIO_ENDPOINT = 'http://minio:9000';
    process.env.MINIO_BUCKET = 'prod-bucket';
    expect(() => configuration()).toThrow(/格式错误/);

    process.env.MINIO_ENDPOINT = 'minio.internal';
    process.env.MINIO_ACCESS_KEY = 'CHANGE_ME_S3_ACCESS_KEY';
    process.env.MINIO_SECRET_KEY = 'CHANGE_ME_S3_SECRET_KEY';
    expect(() => configuration()).toThrow(/MINIO_ACCESS_KEY/);

    process.env.MINIO_ACCESS_KEY = 'minioadmin';
    process.env.MINIO_SECRET_KEY = 'minioadmin';
    expect(() => configuration()).toThrow(/MINIO_ACCESS_KEY/);

    process.env.MINIO_ACCESS_KEY = 'prod_s3_access_key';
    process.env.MINIO_SECRET_KEY = 'prod_s3_secret_key_strong';
    const cfg = configuration();
    expect(cfg.storage.driver).toBe('s3');
    expect(cfg.storage.minio.endPoint).toBe('minio.internal');
    expect(cfg.storage.minio.bucket).toBe('prod-bucket');
  });

  it('生产模式禁止 DB_SYNCHRONIZE=true', () => {
    process.env.NODE_ENV = 'production';
    process.env.DB_SYNCHRONIZE = 'true';
    process.env.JWT_ACCESS_SECRET = 'prod_strong_access_secret_0123456789';
    process.env.JWT_REFRESH_SECRET = 'prod_strong_refresh_secret_0123456789';
    expect(() => configuration()).toThrow(/DB_SYNCHRONIZE/);
  });

  it('生产模式禁止使用开发默认占位 JWT 密钥', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_ACCESS_SECRET = 'dev_access_secret_please_change_in_prod';
    process.env.JWT_REFRESH_SECRET = 'prod_strong_refresh_secret_0123456789';
    expect(() => configuration()).toThrow(/JWT_ACCESS_SECRET/);
  });

  it('生产模式配置强密钥与 local 存储时正常通过', () => {
    process.env.NODE_ENV = 'production';
    process.env.STORAGE_DRIVER = 'local';
    process.env.JWT_ACCESS_SECRET = 'prod_strong_access_secret_0123456789';
    process.env.JWT_REFRESH_SECRET = 'prod_strong_refresh_secret_0123456789';
    const cfg = configuration();
    expect(cfg.env).toBe('production');
    expect(cfg.storage.driver).toBe('local');
  });
});
