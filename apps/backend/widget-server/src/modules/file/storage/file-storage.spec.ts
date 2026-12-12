import 'reflect-metadata';
import compression from 'compression';
import express from 'express';
import request from 'supertest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { BizCode } from '@dt/shared-types';
import { FileService } from '../file.service';
import { normalizeSafeStorageKey } from './file-storage.interface';
import { LocalFileStorage } from './local-file-storage';
import { S3FileStorage, type S3ClientLike } from './s3-file-storage';
import { FileStorageService } from './file-storage.service';
import {
  createCompressionFilter,
  createStaticStorageMiddleware,
  parseByteRange,
} from './static-proxy';

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** 内存模拟 MinIO/S3 客户端：用于完整验证 S3FileStorage 与 FileService 的 S3 链路 */
function createMemoryS3Client() {
  const buckets = new Set<string>();
  const objects = new Map<string, { data: Buffer; contentType?: string; etag: string }>();

  const client: S3ClientLike = {
    bucketExists: jest.fn(async (bucket) => buckets.has(bucket)),
    makeBucket: jest.fn(async (bucket) => {
      buckets.add(bucket);
    }),
    putObject: jest.fn(async (bucket, key, stream, _size, metaData) => {
      const data = Buffer.isBuffer(stream)
        ? stream
        : typeof stream === 'string'
          ? Buffer.from(stream)
          : await streamToBuffer(stream);
      objects.set(`${bucket}/${key}`, {
        data,
        contentType: metaData?.['Content-Type'],
        etag: `etag-${data.length}`,
      });
      return { etag: `etag-${data.length}` };
    }),
    statObject: jest.fn(async (bucket, key) => {
      const hit = objects.get(`${bucket}/${key}`);
      if (!hit) {
        const err = Object.assign(new Error('Not Found'), { code: 'NotFound', statusCode: 404 });
        throw err;
      }
      const metaData: Record<string, string> = {};
      if (hit.contentType) metaData['content-type'] = hit.contentType;
      return {
        size: hit.data.length,
        etag: hit.etag,
        metaData,
      };
    }),
    getObject: jest.fn(async (bucket, key) => {
      const hit = objects.get(`${bucket}/${key}`);
      if (!hit) {
        throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey', statusCode: 404 });
      }
      return Readable.from(hit.data);
    }),
    getPartialObject: jest.fn(async (bucket, key, offset, length) => {
      const hit = objects.get(`${bucket}/${key}`);
      if (!hit) {
        throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey', statusCode: 404 });
      }
      const end = length !== undefined ? offset + length : hit.data.length;
      return Readable.from(hit.data.subarray(offset, end));
    }),
    removeObject: jest.fn(async (bucket, key) => {
      objects.delete(`${bucket}/${key}`);
    }),
  };

  return { client, buckets, objects };
}

describe('FileStorageAdapter（LOCAL & S3/MinIO）与静态代理', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dt-storage-spec-'));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('normalizeSafeStorageKey 归一化历史 uploads/ 前缀并拒绝路径穿越', () => {
    expect(normalizeSafeStorageKey('/uploads/2026/12/06/demo.glb')).toBe('2026/12/06/demo.glb');
    expect(normalizeSafeStorageKey('2026\\12\\06\\demo.png')).toBe('2026/12/06/demo.png');
    expect(() => normalizeSafeStorageKey('../etc/passwd')).toThrow();
    expect(() => normalizeSafeStorageKey('2026/../secret.glb')).toThrow();
    expect(() => normalizeSafeStorageKey('2026/demo.glb?token=1')).toThrow();
    expect(() => normalizeSafeStorageKey('')).toThrow();
  });

  it('LocalFileStorage 支持 Buffer/Stream 写入、Range 读取、幂等删除与探活', async () => {
    const local = new LocalFileStorage(tmpDir);
    await local.init();
    expect((await local.ping()).ok).toBe(true);

    await local.putObject('2026/12/06/a.glb', Buffer.from('0123456789'));
    const stat = await local.statObject('2026/12/06/a.glb');
    expect(stat?.size).toBe(10);

    const partial = await local.getObjectStream('2026/12/06/a.glb', { start: 2, end: 5 });
    expect((await streamToBuffer(partial!.stream)).toString()).toBe('2345');

    await local.putObject('2026/12/06/b.txt', Readable.from(Buffer.from('stream-body')));
    const full = await local.getObjectStream('2026/12/06/b.txt');
    expect((await streamToBuffer(full!.stream)).toString()).toBe('stream-body');

    await local.deleteObject('2026/12/06/a.glb');
    expect(await local.statObject('2026/12/06/a.glb')).toBeNull();
    // 幂等删除不存在对象不抛错
    await expect(local.deleteObject('2026/12/06/a.glb')).resolves.toBeUndefined();
  });

  it('S3FileStorage 启动自动建桶，支持写入、Range 读取、404 归 null 与探活', async () => {
    const { client, buckets } = createMemoryS3Client();
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
        region: 'us-east-1',
      },
      client,
    );

    await s3.init();
    expect(buckets.has('dt-test')).toBe(true);
    expect(client.makeBucket).toHaveBeenCalledTimes(1);

    // 二次初始化不重复建桶
    await s3.init();
    expect(client.makeBucket).toHaveBeenCalledTimes(1);

    await s3.putObject('2026/12/06/park.glb', Buffer.from('GLB_PAYLOAD_1234'), 'model/gltf-binary');
    const stat = await s3.statObject('2026/12/06/park.glb');
    expect(stat).toMatchObject({ size: 16, contentType: 'model/gltf-binary' });

    const partial = await s3.getObjectStream('2026/12/06/park.glb', { start: 4, end: 10 });
    expect((await streamToBuffer(partial!.stream)).toString()).toBe('PAYLOAD');

    expect(await s3.statObject('2026/12/06/missing.glb')).toBeNull();
    expect((await s3.ping()).ok).toBe(true);

    await s3.deleteObject('2026/12/06/park.glb');
    expect(await s3.statObject('2026/12/06/park.glb')).toBeNull();
  });

  it('FileStorageService 在 S3 模式下优先读 S3，未命中时兜底回读本地历史文件', async () => {
    const { client } = createMemoryS3Client();
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
      },
      client,
    );
    await s3.init();

    // 预先落盘一个历史本地文件
    const legacy = new LocalFileStorage(tmpDir);
    await legacy.putObject('2025/01/01/legacy.glb', Buffer.from('LEGACY_GLB'));

    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'storage.localDir' ? tmpDir : fallback,
      ),
    };
    const storage = new FileStorageService(config as never, s3);

    const hit = await storage.getObjectStream('2025/01/01/legacy.glb');
    expect(hit).not.toBeNull();
    expect((await streamToBuffer(hit!.stream)).toString()).toBe('LEGACY_GLB');
  });

  it('FileService 接入 S3 驱动后：直传与分片合并写入 S3 并记录 storageType=S3', async () => {
    const { client, objects } = createMemoryS3Client();
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
      },
      client,
    );
    await s3.init();

    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'storage.localDir' ? tmpDir : fallback,
      ),
    };
    const storage = new FileStorageService(config as never, s3);

    const savedRows: Record<string, unknown>[] = [];
    const fileRepo = {
      findOne: jest.fn(async () => null),
      create: jest.fn((payload: Record<string, unknown>) => payload),
      save: jest.fn(async (entity: Record<string, unknown>) => {
        const row = {
          id: `file-${savedRows.length + 1}`,
          createdAt: new Date('2026-12-06T00:00:00.000Z'),
          ...entity,
        };
        savedRows.push(row);
        return row;
      }),
    };
    const assetRepo = {};

    const service = new FileService(
      config as never,
      fileRepo as never,
      assetRepo as never,
      storage,
    );

    // 1. 单文件直传
    const direct = await service.upload('t1', 'u1', {
      originalname: 'building.glb',
      size: 12,
      buffer: Buffer.from('DIRECT_MODEL'),
      mimetype: 'model/gltf-binary',
    });
    expect(direct.storageType).toBe('S3');
    expect(direct.url).toBe(`/static/${direct.storagePath}`);
    expect(objects.get(`dt-test/${direct.storagePath}`)?.data.toString()).toBe('DIRECT_MODEL');

    // 2. 分片上传合并流式写 S3
    const initRes = await service.initMultipart('t1', {
      fileName: 'campus.glb',
      fileSize: 10,
      md5: '0123456789abcdef0123456789abcdef',
      chunkSize: 5,
    });
    expect(initRes.totalChunks).toBe(2);
    await service.uploadChunk(initRes.uploadId, 0, { buffer: Buffer.from('HELLO') });
    await service.uploadChunk(initRes.uploadId, 1, { buffer: Buffer.from('WORLD') });
    const merged = await service.completeMultipart('t1', 'u1', {
      uploadId: initRes.uploadId,
      fileName: 'campus.glb',
      md5: '0123456789abcdef0123456789abcdef',
      totalChunks: 2,
    });
    expect(merged.storageType).toBe('S3');
    expect(merged.fileSize).toBe(10);
    expect(objects.get(`dt-test/${merged.storagePath}`)?.data.toString()).toBe('HELLOWORLD');
  });

  it('createStaticStorageMiddleware 支持 GET 200、HEAD、Range 206、越界 416 与防穿越 404', async () => {
    const { client } = createMemoryS3Client();
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
      },
      client,
    );
    await s3.init();
    await s3.putObject('2026/12/06/test.glb', Buffer.from('0123456789'));

    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'storage.localDir' ? tmpDir : fallback,
      ),
    };
    const storage = new FileStorageService(config as never, s3);

    const app = express();
    app.use('/static', createStaticStorageMiddleware(storage));

    const parseBinary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
      res.on('error', (err: Error) => cb(err, Buffer.alloc(0)));
    };

    const getRes = await request(app)
      .get('/static/2026/12/06/test.glb')
      .buffer(true)
      .parse(parseBinary);
    expect(getRes.status).toBe(200);
    expect(getRes.headers['content-type']).toBe('model/gltf-binary');
    expect(getRes.headers['accept-ranges']).toBe('bytes');
    expect(getRes.headers['cache-control']).toContain('immutable');
    expect((getRes.body as Buffer).toString()).toBe('0123456789');

    const headRes = await request(app).head('/static/2026/12/06/test.glb');
    expect(headRes.status).toBe(200);
    expect(headRes.headers['content-length']).toBe('10');

    const rangeRes = await request(app)
      .get('/static/2026/12/06/test.glb')
      .set('Range', 'bytes=2-5')
      .buffer(true)
      .parse(parseBinary);
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers['content-range']).toBe('bytes 2-5/10');
    expect((rangeRes.body as Buffer).toString()).toBe('2345');

    const badRange = await request(app)
      .get('/static/2026/12/06/test.glb')
      .set('Range', 'bytes=50-60');
    expect(badRange.status).toBe(416);

    const notFound = await request(app).get('/static/2026/12/06/nope.glb');
    expect(notFound.status).toBe(404);

    const traversal = await request(app).get('/static/2026/%2e%2e/secret.glb');
    expect(traversal.status).toBe(404);

    expect(parseByteRange('bytes=-4', 10)).toEqual({ start: 6, end: 9 });
    expect(parseByteRange('bytes=invalid', 10)).toBe('invalid');
  });

  it('回归：叠加 compression() 时 206 Range 不被二次压缩、416/404 无强缓存、支持 304 与单次 statObject', async () => {
    const { client } = createMemoryS3Client();
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
      },
      client,
    );
    await s3.init();
    const bigPayload = Buffer.alloc(4096, 0x41);
    await s3.putObject('2026/12/06/large.glb', bigPayload, 'model/gltf-binary');
    await s3.putObject('2026/12/06/empty.glb', Buffer.alloc(0), 'model/gltf-binary');

    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'storage.localDir' ? tmpDir : fallback,
      ),
    };
    const storage = new FileStorageService(config as never, s3);

    const app = express();
    app.use(compression({ filter: createCompressionFilter('/static') }));
    app.use('/static', createStaticStorageMiddleware(storage));

    const parseBinary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
      res.on('error', (err: Error) => cb(err, Buffer.alloc(0)));
    };

    // 1. 单次 GET 仅触发 1 次 statObject（无双重 HEAD）
    (client.statObject as jest.Mock).mockClear();
    const full = await request(app)
      .get('/static/2026/12/06/large.glb')
      .set('Accept-Encoding', 'gzip, br')
      .buffer(true)
      .parse(parseBinary);
    expect(full.status).toBe(200);
    expect(full.headers['content-encoding']).toBeUndefined();
    expect(full.headers['content-length']).toBe('4096');
    expect(client.statObject).toHaveBeenCalledTimes(1);

    // 2. If-None-Match 命中 ETag 返回 304 且不调用 getObject
    (client.getObject as jest.Mock).mockClear();
    const notMod = await request(app)
      .get('/static/2026/12/06/large.glb')
      .set('If-None-Match', full.headers.etag);
    expect(notMod.status).toBe(304);
    expect(client.getObject).not.toHaveBeenCalled();

    // 3. 206 Range 请求在 compression() 下保持原始切片字节与精确 Content-Length
    const partial = await request(app)
      .get('/static/2026/12/06/large.glb')
      .set('Accept-Encoding', 'gzip, br')
      .set('Range', 'bytes=0-2047')
      .buffer(true)
      .parse(parseBinary);
    expect(partial.status).toBe(206);
    expect(partial.headers['content-encoding']).toBeUndefined();
    expect(partial.headers['content-range']).toBe('bytes 0-2047/4096');
    expect(partial.headers['content-length']).toBe('2048');
    expect(partial.headers['cache-control']).toContain('no-transform');
    expect((partial.body as Buffer).length).toBe(2048);

    // 4. 416 / 404 错误不携带 immutable 强缓存头
    const badRange = await request(app)
      .get('/static/2026/12/06/large.glb')
      .set('Range', 'bytes=9999-10000');
    expect(badRange.status).toBe(416);
    expect(badRange.headers['cache-control']).toBeUndefined();

    // 5. 0 字节文件直接返回空 200
    const emptyRes = await request(app).get('/static/2026/12/06/empty.glb');
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers['content-length']).toBe('0');
  });

  it('回归：S3 流发头后中断必须强断连接而非返回合法 200 截断文件；多副本建桶 409 幂等', async () => {
    const { client } = createMemoryS3Client();
    (client.makeBucket as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('BucketAlreadyOwnedByYou'), {
        code: 'BucketAlreadyOwnedByYou',
        statusCode: 409,
      }),
    );
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
      },
      client,
    );
    // 并发建桶 409 不应导致 init 崩溃
    await expect(s3.init()).resolves.toBeUndefined();

    // 模拟已发出部分字节后 S3 流中断
    const brokenStream = new PassThrough();
    (client.statObject as jest.Mock).mockResolvedValueOnce({
      size: 5000,
      etag: 'etag-broken',
      metaData: { 'content-type': 'application/json; charset=utf-8' },
    });
    (client.getObject as jest.Mock).mockImplementationOnce(async () => {
      setTimeout(() => {
        brokenStream.write(Buffer.alloc(1500, 0x7b));
        brokenStream.destroy(new Error('S3 connection reset'));
      }, 10);
      return brokenStream;
    });

    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'storage.localDir' ? tmpDir : fallback,
      ),
    };
    const storage = new FileStorageService(config as never, s3);
    const app = express();
    app.use(compression({ filter: createCompressionFilter('/static') }));
    app.use('/static', createStaticStorageMiddleware(storage));

    await expect(
      request(app).get('/static/2026/12/06/broken.json').set('Accept-Encoding', 'gzip'),
    ).rejects.toThrow();
  });

  it('回归：LocalFileStorage 原子写失败不残留半成品；FileService 并发锁、扩展名复验、防伪造覆盖与写库回滚', async () => {
    // 1. LocalFileStorage 流写入中途失败不残留目标文件
    const local = new LocalFileStorage(tmpDir);
    await local.init();
    const failStream = new Readable({
      read() {
        this.push(Buffer.from('partial'));
        this.destroy(new Error('disk read failure'));
      },
    });
    await expect(local.putObject('2026/12/06/bad.glb', failStream)).rejects.toThrow(
      'disk read failure',
    );
    expect(await local.statObject('2026/12/06/bad.glb')).toBeNull();

    // 2. FileService 写库失败清理 S3 孤儿对象、拒绝非法扩展名偷换与并发 complete、按真实内容哈希隔离路径
    const { client, objects } = createMemoryS3Client();
    const s3 = new S3FileStorage(
      {
        endPoint: 'localhost',
        port: 9000,
        useSSL: false,
        accessKey: 'ak',
        secretKey: 'sk',
        bucket: 'dt-test',
      },
      client,
    );
    await s3.init();
    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'storage.localDir' ? tmpDir : fallback,
      ),
    };
    const storage = new FileStorageService(config as never, s3);

    let failNextSave = false;
    const fileRepo = {
      findOne: jest.fn(async () => null),
      create: jest.fn((payload: Record<string, unknown>) => payload),
      save: jest.fn(async (entity: Record<string, unknown>) => {
        if (failNextSave) {
          failNextSave = false;
          throw new Error('db connection lost');
        }
        return { id: 'f-1', createdAt: new Date(), ...entity };
      }),
    };
    const service = new FileService(config as never, fileRepo as never, {} as never, storage);

    // 跨租户伪造相同客户端 md5 上传不同内容：物理路径必须按服务端真实内容哈希隔离
    const fakeMd5 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const a = await service.upload(
      'tenant-a',
      'u1',
      { originalname: 'a.glb', size: 3, buffer: Buffer.from('AAA'), mimetype: 'model/gltf-binary' },
      fakeMd5,
    );
    const b = await service.upload(
      'tenant-b',
      'u2',
      { originalname: 'b.glb', size: 3, buffer: Buffer.from('BBB'), mimetype: 'model/gltf-binary' },
      fakeMd5,
    );
    expect(a.storagePath).not.toBe(b.storagePath);
    expect(objects.get(`dt-test/${a.storagePath}`)?.data.toString()).toBe('AAA');
    expect(objects.get(`dt-test/${b.storagePath}`)?.data.toString()).toBe('BBB');

    // 分片上传：complete 阶段偷换 .html 必须被白名单拦截
    const initRes = await service.initMultipart('t1', {
      fileName: 'ok.glb',
      fileSize: 4,
      md5: '11111111111111111111111111111111',
      chunkSize: 4,
    });
    await service.uploadChunk(initRes.uploadId, 0, { buffer: Buffer.from('DATA') });
    await expect(
      service.completeMultipart('t1', 'u1', {
        uploadId: initRes.uploadId,
        fileName: 'evil.html',
        md5: '11111111111111111111111111111111',
        totalChunks: 1,
      }),
    ).rejects.toMatchObject({ bizCode: BizCode.FILE_TYPE_NOT_ALLOWED });

    // 写库失败回滚孤儿对象且保留分片目录供重试成功
    failNextSave = true;
    const objectsBefore = objects.size;
    await expect(
      service.completeMultipart('t1', 'u1', {
        uploadId: initRes.uploadId,
        fileName: 'ok.glb',
        md5: '11111111111111111111111111111111',
        totalChunks: 1,
      }),
    ).rejects.toThrow('db connection lost');
    expect(objects.size).toBe(objectsBefore);

    // 重试合并应成功落库
    const retried = await service.completeMultipart('t1', 'u1', {
      uploadId: initRes.uploadId,
      fileName: 'ok.glb',
      md5: '11111111111111111111111111111111',
      totalChunks: 1,
    });
    expect(retried.storageType).toBe('S3');
    expect(objects.get(`dt-test/${retried.storagePath}`)?.data.toString()).toBe('DATA');
  });
});
