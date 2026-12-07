import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as path from 'node:path';
import type {
  FileStorageAdapter,
  StorageHealthResult,
  StorageTypeCode,
  StoredObjectMeta,
  StoredObjectRange,
  StoredObjectStream,
} from './file-storage.interface';
import { LocalFileStorage } from './local-file-storage';
import { S3FileStorage } from './s3-file-storage';

/** 可选自定义存储适配器 DI Token（默认缺省，由 ConfigService 决定 local / s3） */
export const FILE_STORAGE_ADAPTER = Symbol('FILE_STORAGE_ADAPTER');

/**
 * 统一文件存储服务门面（NestJS Provider）。
 *
 * - 根据 `storage.driver` 装配 LocalFileStorage 或 S3FileStorage；
 * - 启动期自动执行 `adapter.init()`（本地建目录 / S3 探活并自动建桶）；
 * - 切至 S3 模式后，读取静态资源时优先读对象存储，未命中时兜底回读本地持久卷历史文件，
 *   保证从 local 平滑迁移至 s3 后既有场景与模型资产零断链。
 */
@Injectable()
export class FileStorageService implements OnModuleInit {
  private readonly logger = new Logger(FileStorageService.name);
  private readonly adapter: FileStorageAdapter;
  private readonly localFallback: LocalFileStorage | null;

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(FILE_STORAGE_ADAPTER) customAdapter?: FileStorageAdapter,
  ) {
    const localDir = path.resolve(
      process.cwd(),
      this.config.get<string>('storage.localDir', 'uploads'),
    );
    if (customAdapter) {
      this.adapter = customAdapter;
      this.localFallback = customAdapter.type === 'S3' ? new LocalFileStorage(localDir) : null;
      return;
    }

    const driver = this.config.get<'local' | 's3'>('storage.driver', 'local');
    if (driver === 's3') {
      const minio = this.config.get<{
        endPoint: string;
        port: number;
        useSSL: boolean;
        accessKey: string;
        secretKey: string;
        bucket: string;
        region?: string;
      }>('storage.minio');
      this.adapter = new S3FileStorage({
        endPoint: minio?.endPoint ?? 'localhost',
        port: minio?.port ?? 9000,
        useSSL: minio?.useSSL ?? false,
        accessKey: minio?.accessKey ?? 'minioadmin',
        secretKey: minio?.secretKey ?? 'minioadmin',
        bucket: minio?.bucket ?? 'digital-twin',
        region: minio?.region ?? 'us-east-1',
      });
      this.localFallback = new LocalFileStorage(localDir);
    } else {
      this.adapter = new LocalFileStorage(localDir);
      this.localFallback = null;
    }
  }

  get type(): StorageTypeCode {
    return this.adapter.type;
  }

  async onModuleInit(): Promise<void> {
    await this.adapter.init();
    this.logger.log(`文件存储驱动已就绪：${this.adapter.type}`);
  }

  putObject(
    key: string,
    body: Buffer | NodeJS.ReadableStream,
    contentType?: string,
    size?: number,
  ): Promise<void> {
    return this.adapter.putObject(key, body, contentType, size);
  }

  /** 定位对象元信息并记录命中来源（primary 或 local fallback），避免后续拉流二次 HEAD */
  async resolveObject(
    key: string,
  ): Promise<{ meta: StoredObjectMeta; source: 'primary' | 'fallback' } | null> {
    const primary = await this.adapter.statObject(key);
    if (primary) return { meta: primary, source: 'primary' };
    if (this.localFallback) {
      const fallback = await this.localFallback.statObject(key);
      if (fallback) return { meta: fallback, source: 'fallback' };
    }
    return null;
  }

  async statObject(key: string): Promise<StoredObjectMeta | null> {
    const resolved = await this.resolveObject(key);
    return resolved?.meta ?? null;
  }

  async getObjectStream(
    key: string,
    range?: StoredObjectRange,
    preloaded?: { meta: StoredObjectMeta; source: 'primary' | 'fallback' },
  ): Promise<StoredObjectStream | null> {
    if (preloaded) {
      const target =
        preloaded.source === 'fallback' && this.localFallback ? this.localFallback : this.adapter;
      return target.getObjectStream(key, range, preloaded.meta);
    }
    const resolved = await this.resolveObject(key);
    if (!resolved) return null;
    const target =
      resolved.source === 'fallback' && this.localFallback ? this.localFallback : this.adapter;
    return target.getObjectStream(key, range, resolved.meta);
  }

  deleteObject(key: string): Promise<void> {
    return this.adapter.deleteObject(key);
  }

  ping(): Promise<StorageHealthResult> {
    return this.adapter.ping();
  }
}
