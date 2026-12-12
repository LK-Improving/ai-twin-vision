import { Logger } from '@nestjs/common';
import compression from 'compression';
import type { NextFunction, Request, Response } from 'express';
import * as path from 'node:path';
import { BizCode } from '@dt/shared-types';
import { BizException } from '../../../common/exceptions/biz.exception';
import { normalizeSafeStorageKey } from './file-storage.interface';
import type { FileStorageService } from './file-storage.service';

const logger = new Logger('StaticStorageProxy');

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

/** 无需 Express 二次动态压缩的二进制/已压缩静态资产扩展名 */
const SKIP_COMPRESSION_EXTS = new Set([
  '.glb',
  '.fbx',
  '.drc',
  '.ktx2',
  '.b3dm',
  '.pnts',
  '.i3dm',
  '.cmpt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

export function resolveStaticContentType(filePath: string, fallback?: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_ASSET_MIME[ext] ?? fallback ?? 'application/octet-stream';
}

/**
 * 全局 compression 中间件过滤器：
 * - 跳过所有 HTTP 206 Partial Content / 含 Content-Range 的字节区间响应（避免违反 RFC 9110 Range 语义）；
 * - 跳过静态资源前缀下的二进制/已压缩模型贴图（避免对 GLB/PNG 等无收益二次压缩并保持精确 Content-Length）。
 */
export function createCompressionFilter(staticPrefix = '/static') {
  const normalizedPrefix = staticPrefix.replace(/\/+$/, '');
  return (req: Request, res: Response): boolean => {
    if (res.statusCode === 206 || res.getHeader('Content-Range')) {
      return false;
    }
    const pathname = (req.originalUrl || req.url || '').split('?')[0];
    if (pathname.startsWith(`${normalizedPrefix}/`)) {
      if (req.headers.range) return false;
      const ext = path.extname(pathname).toLowerCase();
      if (SKIP_COMPRESSION_EXTS.has(ext)) return false;
    }
    return compression.filter(req, res);
  };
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

/** 校验 If-None-Match（兼容 `*`、逗号多值与弱 ETag `W/` 前缀） */
export function matchesIfNoneMatch(header: string | undefined, etag: string | undefined): boolean {
  if (!header || !etag) return false;
  const stripWeak = (v: string) => v.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return header
    .split(',')
    .map((item) => item.trim())
    .some((token) => token === '*' || stripWeak(token) === target);
}

/**
 * 静态资源流式代理中间件（用于 STORAGE_DRIVER=s3 时托管 /static/...）。
 * 支持 GET / HEAD、If-None-Match 304、HTTP Range（206 Partial Content）、0 字节文件、
 * MIME 修正、防错误响应缓存毒化与流中断强断连接（res.destroy）。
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
      logger.error(`静态路径解析异常：${String(err)}`);
      res.status(500).json({ code: BizCode.INTERNAL_ERROR, message: '静态资源请求失败' });
      return;
    }

    try {
      const resolved = await storage.resolveObject(key);
      if (!resolved) {
        res.status(404).end();
        return;
      }
      const { meta } = resolved;
      const contentType = resolveStaticContentType(key, meta.contentType);

      // 条件缓存再验证（If-None-Match → 304 Not Modified），免去重传大体积模型
      if (matchesIfNoneMatch(req.headers['if-none-match'], meta.etag)) {
        if (meta.etag) res.setHeader('ETag', meta.etag);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.status(304).end();
        return;
      }

      if (req.method === 'HEAD') {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        if (meta.etag) res.setHeader('ETag', meta.etag);
        res.setHeader('Content-Length', String(meta.size));
        res.status(200).end();
        return;
      }

      const range = parseByteRange(req.headers.range, meta.size);
      if (range === 'invalid') {
        // 416 错误响应不写入 immutable 缓存头
        res.setHeader('Content-Range', `bytes */${meta.size}`);
        res.status(416).end();
        return;
      }

      // 0 字节文件直接返回空 200，不打开上游流
      if (meta.size === 0 && !range) {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        if (meta.etag) res.setHeader('ETag', meta.etag);
        res.setHeader('Content-Length', '0');
        res.status(200).end();
        return;
      }

      // 复用已解析元信息与来源，避免对 S3 重复发起第二次 HEAD 请求
      const obj = await storage.getObjectStream(key, range ?? undefined, resolved);
      if (!obj) {
        res.status(404).end();
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (obj.meta.etag) res.setHeader('ETag', obj.meta.etag);

      if (range) {
        res.status(206);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable, no-transform');
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${obj.meta.size}`);
        res.setHeader('Content-Length', String(range.end - range.start + 1));
      } else {
        res.status(200);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Content-Length', String(obj.meta.size));
      }

      const stream = obj.stream as NodeJS.ReadableStream & { destroy?: () => void };
      res.on('close', () => {
        if (!res.writableEnded) stream.destroy?.();
      });
      stream.on('error', (err: Error) => {
        logger.error(`静态资源流传输中断 [${key}]：${err.message}`);
        if (!res.headersSent) {
          res.removeHeader('Cache-Control');
          res.removeHeader('ETag');
          res.removeHeader('Content-Length');
          res.removeHeader('Content-Range');
          res.status(502).json({ code: BizCode.INTERNAL_ERROR, message: '对象存储读取失败' });
        } else {
          // 响应头已发出时必须强断连接而非 res.end()，防止截断内容变成合法 200 并被 immutable 缓存毒化
          res.destroy(err);
        }
      });
      stream.pipe(res);
    } catch (err) {
      logger.error(
        `静态资源代理异常 [${key}]：${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.headersSent) {
        res.status(502).json({ code: BizCode.INTERNAL_ERROR, message: '对象存储读取失败' });
      } else {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };
}
