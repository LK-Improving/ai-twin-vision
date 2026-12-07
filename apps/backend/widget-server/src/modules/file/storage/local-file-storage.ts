import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { BizCode } from '@dt/shared-types';
import { BizException } from '../../../common/exceptions/biz.exception';
import {
  normalizeSafeStorageKey,
  type FileStorageAdapter,
  type StorageHealthResult,
  type StoredObjectMeta,
  type StoredObjectRange,
  type StoredObjectStream,
} from './file-storage.interface';

/**
 * 本地持久卷存储适配器（STORAGE_DRIVER=local）。
 */
export class LocalFileStorage implements FileStorageAdapter {
  readonly type = 'LOCAL' as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  getRootDir(): string {
    return this.rootDir;
  }

  /** 防止路径穿越：解析后必须严格位于 rootDir 内 */
  resolveSafe(key: string): string {
    const safeKey = normalizeSafeStorageKey(key);
    const abs = path.resolve(this.rootDir, safeKey);
    const rootWithSep = this.rootDir.endsWith(path.sep)
      ? this.rootDir
      : `${this.rootDir}${path.sep}`;
    if (abs !== this.rootDir && !abs.startsWith(rootWithSep)) {
      throw new BizException(BizCode.FILE_NOT_FOUND, '非法文件路径');
    }
    return abs;
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.rootDir, { recursive: true });
  }

  async putObject(
    key: string,
    body: Buffer | NodeJS.ReadableStream,
    _contentType?: string,
    _size?: number,
  ): Promise<void> {
    const abs = this.resolveSafe(key);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    // 原子写入：先落同目录临时文件再 rename，避免写入中途失败残留半成品文件
    const tmp = `${abs}.${crypto.randomUUID()}.tmp`;
    try {
      if (Buffer.isBuffer(body)) {
        await fsp.writeFile(tmp, body);
      } else {
        await pipeline(body, fs.createWriteStream(tmp));
      }
      await fsp.rename(tmp, abs);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async statObject(key: string): Promise<StoredObjectMeta | null> {
    const abs = this.resolveSafe(key);
    try {
      const stat = await fsp.stat(abs);
      if (!stat.isFile()) return null;
      return {
        size: stat.size,
        etag: `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async getObjectStream(
    key: string,
    range?: StoredObjectRange,
    preloadedMeta?: StoredObjectMeta,
  ): Promise<StoredObjectStream | null> {
    const meta = preloadedMeta ?? (await this.statObject(key));
    if (!meta) return null;
    const abs = this.resolveSafe(key);
    const stream = range
      ? fs.createReadStream(abs, {
          start: range.start,
          end: range.end !== undefined ? range.end : Math.max(meta.size - 1, 0),
        })
      : fs.createReadStream(abs);
    return { stream, meta };
  }

  async deleteObject(key: string): Promise<void> {
    const abs = this.resolveSafe(key);
    await fsp.rm(abs, { force: true });
  }

  async ping(): Promise<StorageHealthResult> {
    const started = Date.now();
    try {
      await fsp.access(this.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      return { ok: true, driver: this.type, latencyMs: Date.now() - started };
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
