import { Logger } from '@nestjs/common';
import * as Minio from 'minio';
import {
  normalizeSafeStorageKey,
  type FileStorageAdapter,
  type StorageHealthResult,
  type StoredObjectMeta,
  type StoredObjectRange,
  type StoredObjectStream,
} from './file-storage.interface';

export interface S3StorageConfig {
  endPoint: string;
  port: number;
  useSSL: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region?: string;
}

/** 最小可测试客户端子集（与 minio.Client 兼容，便于 Jest 注入 mock） */
export interface S3ClientLike {
  bucketExists(bucketName: string): Promise<boolean>;
  makeBucket(bucketName: string, region?: string): Promise<void>;
  putObject(
    bucketName: string,
    objectName: string,
    stream: Buffer | NodeJS.ReadableStream | string,
    size?: number,
    metaData?: Record<string, string>,
  ): Promise<unknown>;
  statObject(
    bucketName: string,
    objectName: string,
  ): Promise<{
    size: number;
    etag?: string;
    metaData?: Record<string, string>;
  }>;
  getObject(bucketName: string, objectName: string): Promise<NodeJS.ReadableStream>;
  getPartialObject(
    bucketName: string,
    objectName: string,
    offset: number,
    length?: number,
  ): Promise<NodeJS.ReadableStream>;
  removeObject(bucketName: string, objectName: string): Promise<void>;
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; statusCode?: number; message?: string };
  if (e.statusCode === 404) return true;
  if (e.code === 'NotFound' || e.code === 'NoSuchKey' || e.code === 'NoSuchBucket') return true;
  return false;
}

function isBucketAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; statusCode?: number };
  return (
    e.code === 'BucketAlreadyOwnedByYou' || e.code === 'BucketAlreadyExists' || e.statusCode === 409
  );
}

/**
 * MinIO / S3 兼容对象存储适配器（STORAGE_DRIVER=s3 | minio）。
 */
export class S3FileStorage implements FileStorageAdapter {
  readonly type = 'S3' as const;
  private readonly logger = new Logger(S3FileStorage.name);
  private readonly bucket: string;
  private readonly region: string;
  private readonly client: S3ClientLike;

  constructor(cfg: S3StorageConfig, client?: S3ClientLike) {
    this.bucket = cfg.bucket;
    this.region = cfg.region || 'us-east-1';
    this.client =
      client ??
      (new Minio.Client({
        endPoint: cfg.endPoint,
        port: cfg.port,
        useSSL: cfg.useSSL,
        accessKey: cfg.accessKey,
        secretKey: cfg.secretKey,
        region: this.region,
      }) as unknown as S3ClientLike);
  }

  /** 启动期校验并自动建桶（容忍多副本并发首次建桶的 409 竞态）；对象存储不可达时直接 fail-fast */
  async init(): Promise<void> {
    const exists = await this.client.bucketExists(this.bucket);
    if (!exists) {
      try {
        await this.client.makeBucket(this.bucket, this.region);
        this.logger.log(`已自动创建对象存储 Bucket：${this.bucket} (${this.region})`);
      } catch (err) {
        if (isBucketAlreadyExistsError(err)) {
          this.logger.log(`对象存储 Bucket 已由并发节点创建：${this.bucket}`);
          return;
        }
        throw err;
      }
    } else {
      this.logger.log(`已连接对象存储 Bucket：${this.bucket}`);
    }
  }

  async putObject(
    key: string,
    body: Buffer | NodeJS.ReadableStream,
    contentType?: string,
    size?: number,
  ): Promise<void> {
    const safeKey = normalizeSafeStorageKey(key);
    const meta: Record<string, string> = {};
    if (contentType) meta['Content-Type'] = contentType;
    const objectSize = Buffer.isBuffer(body) ? body.length : size;
    await this.client.putObject(this.bucket, safeKey, body, objectSize, meta);
  }

  async statObject(key: string): Promise<StoredObjectMeta | null> {
    const safeKey = normalizeSafeStorageKey(key);
    try {
      const stat = await this.client.statObject(this.bucket, safeKey);
      const rawType = stat.metaData?.['content-type'] ?? stat.metaData?.['Content-Type'];
      return {
        size: stat.size,
        contentType: rawType,
        etag: stat.etag ? `"${stat.etag.replace(/^"+|"+$/g, '')}"` : undefined,
      };
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async getObjectStream(
    key: string,
    range?: StoredObjectRange,
    preloadedMeta?: StoredObjectMeta,
  ): Promise<StoredObjectStream | null> {
    const safeKey = normalizeSafeStorageKey(key);
    const meta = preloadedMeta ?? (await this.statObject(safeKey));
    if (!meta) return null;
    try {
      const stream = range
        ? await this.client.getPartialObject(
            this.bucket,
            safeKey,
            range.start,
            range.end !== undefined ? range.end - range.start + 1 : meta.size - range.start,
          )
        : await this.client.getObject(this.bucket, safeKey);
      return { stream, meta };
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    const safeKey = normalizeSafeStorageKey(key);
    try {
      await this.client.removeObject(this.bucket, safeKey);
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async ping(): Promise<StorageHealthResult> {
    const started = Date.now();
    try {
      const ok = await this.client.bucketExists(this.bucket);
      return {
        ok,
        driver: this.type,
        latencyMs: Date.now() - started,
        message: ok ? undefined : `Bucket "${this.bucket}" 不存在`,
      };
    } catch (err) {
      return {
        ok: false,
        driver: this.type,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
