import { BizCode } from '@dt/shared-types';
import { BizException } from '../../../common/exceptions/biz.exception';

/** 持久化至 biz_file.storage_type 的驱动标识 */
export type StorageTypeCode = 'LOCAL' | 'S3';

export interface StoredObjectMeta {
  size: number;
  contentType?: string;
  etag?: string;
}

export interface StoredObjectRange {
  start: number;
  end?: number;
}

export interface StoredObjectStream {
  stream: NodeJS.ReadableStream;
  meta: StoredObjectMeta;
}

export interface StorageHealthResult {
  ok: boolean;
  driver: StorageTypeCode;
  latencyMs: number;
  message?: string;
}

/**
 * 统一文件存储适配器契约：
 * - LocalFileStorage：本地持久卷实现（STORAGE_DRIVER=local）
 * - S3FileStorage：MinIO / S3 兼容对象存储实现（STORAGE_DRIVER=s3 | minio）
 */
export interface FileStorageAdapter {
  readonly type: StorageTypeCode;
  init(): Promise<void>;
  putObject(
    key: string,
    body: Buffer | NodeJS.ReadableStream,
    contentType?: string,
    size?: number,
  ): Promise<void>;
  statObject(key: string): Promise<StoredObjectMeta | null>;
  getObjectStream(
    key: string,
    range?: StoredObjectRange,
    preloadedMeta?: StoredObjectMeta,
  ): Promise<StoredObjectStream | null>;
  deleteObject(key: string): Promise<void>;
  ping(): Promise<StorageHealthResult>;
}

/**
 * 归一化并校验对象存储路径：
 * - 统一转为正斜杠并兼容历史入库的 `uploads/` 前缀；
 * - 拒绝空路径、`.`、`..`、控制字符、查询串与反斜杠穿越。
 */
export function normalizeSafeStorageKey(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^uploads\//, '');
  if (!cleaned || /[?#\0]/.test(cleaned)) {
    throw new BizException(BizCode.FILE_NOT_FOUND, '非法文件路径');
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    throw new BizException(BizCode.FILE_NOT_FOUND, '非法文件路径');
  }
  return segments.join('/');
}
