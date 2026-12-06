import type { NextFunction, Request, Response } from 'express';
import * as path from 'node:path';
import { BizException } from '../../../common/exceptions/biz.exception';
import { normalizeSafeStorageKey } from './file-storage.interface';
import type { FileStorageService } from './file-storage.service';

/**
 * 静态资源扩展名 → Content-Type 映射。
 * 供本地静态托管与 S3/MinIO 流式代理共用，确保 GLB/GLTF/WASM/KTX2/PNG 等返回精准 MIME。
 */
export const STATIC_ASSET_MIME: Record<string, string> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.fbx': 'application/octet-stream',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.drc': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.hdr': 'image/vnd.radiance',
  '.b3dm': 'application/octet-stream',
  '.pnts': 'application/octet-stream',
  '.i3dm': 'application/octet-stream',
  '.cmpt': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

export function resolveStaticContentType(filePath: string, fallback?: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_ASSET_MIME[ext] ?? fallback ?? 'application/octet-stream';
}

interface ParsedRange {
  start: number;
  end: number;
}

/** 解析单区间 HTTP Range 头（bytes=start-end / bytes=start- / bytes=-suffix） */
export function parseByteRange(
  header: string | undefined,
  totalSize: number,
): ParsedRange | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';
  if (totalSize <= 0) return 'invalid';

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(totalSize - suffix, 0);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize) {
      return 'invalid';
    }
    end = Math.min(end, totalSize - 1);
    if (end < start) return 'invalid';
  }
  return { start, end };
}

/**
 * 静态资源流式代理中间件（用于 STORAGE_DRIVER=s3 时托管 /static/...）。
 * 支持 GET / HEAD、HTTP Range（206 Partial Content）、MIME 修正、强缓存与路径穿越防护。
 */
export function createStaticStorageMiddleware(storage: FileStorageService) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(req.path);
    } catch {
      res.status(400).end();
      return;
    }

    let key: string;
    try {
      key = normalizeSafeStorageKey(decoded);
    } catch (err) {
      if (err instanceof BizException) {
        res.status(404).end();
        return;
      }
      next(err);
      return;
    }

    try {
      const meta = await storage.statObject(key);
      if (!meta) {
        res.status(404).end();
        return;
      }

      const contentType = resolveStaticContentType(key, meta.contentType);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      if (meta.etag) res.setHeader('ETag', meta.etag);

      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(meta.size));
        res.status(200).end();
        return;
      }

      const range = parseByteRange(req.headers.range, meta.size);
      if (range === 'invalid') {
        res.setHeader('Content-Range', `bytes */${meta.size}`);
        res.status(416).end();
        return;
      }

      const obj = await storage.getObjectStream(key, range ?? undefined);
      if (!obj) {
        res.status(404).end();
        return;
      }

      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${meta.size}`);
        res.setHeader('Content-Length', String(range.end - range.start + 1));
      } else {
        res.status(200);
        res.setHeader('Content-Length', String(meta.size));
      }

      const stream = obj.stream as NodeJS.ReadableStream & { destroy?: () => void };
      res.on('close', () => {
        if (!res.writableEnded) stream.destroy?.();
      });
      stream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  };
}
