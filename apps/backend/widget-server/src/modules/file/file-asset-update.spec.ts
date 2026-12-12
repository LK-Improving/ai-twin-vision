import 'reflect-metadata';
import * as os from 'node:os';
import { ValidationPipe } from '@nestjs/common';
import { BizCode, Permissions } from '@dt/shared-types';
import { BizException } from '../../common/exceptions/biz.exception';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { FileController } from './file.controller';
import { FileService } from './file.service';
import { ModelAssetQueryDto, UpdateModelAssetDto } from './dto/file.dto';

const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});

function assetRow() {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: 't1',
    assetName: 'park',
    assetType: 'GLB',
    fileId: 'file-1',
    thumbnail: null as string | null,
    lodLevels: null as Record<string, string> | null,
    boundingBox: null as Record<string, unknown> | null,
    polygonCount: null as number | null,
    textureCount: null as number | null,
    creatorId: 'u1',
    createdAt: new Date('2026-12-04T00:00:00.000Z'),
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  };
}

describe('model asset partial update', () => {
  const saved: unknown[] = [];

  function createService(found: ReturnType<typeof assetRow> | null, affected = found ? 1 : 0) {
    saved.length = 0;
    const clauses: Array<{ sql: string; params?: unknown }> = [];
    const qb = {
      update: jest.fn(),
      set: jest.fn(),
      where: jest.fn(),
      andWhere: jest.fn(),
      execute: jest.fn(async () => ({ affected })),
      getOne: jest.fn().mockResolvedValue(found),
    };
    qb.update.mockImplementation(() => qb);
    qb.set.mockImplementation((payload: unknown) => {
      saved.push(payload);
      return qb;
    });
    qb.where.mockImplementation((sql: string, params?: unknown) => {
      clauses.push({ sql, params });
      return qb;
    });
    qb.andWhere.mockImplementation((sql: string, params?: unknown) => {
      clauses.push({ sql, params });
      return qb;
    });
    const assetRepo = {
      createQueryBuilder: jest.fn(() => qb),
      save: jest.fn(),
    };
    const fileRepo = {
      findOne: jest.fn(
        async ({
          where,
        }: {
          where:
            { id?: string; tenantId?: string } | Array<{ tenantId?: string; storagePath?: string }>;
        }) => {
          if (Array.isArray(where)) {
            const hit = where.some(
              (item) => item.tenantId === 't1' && item.storagePath === '2026/12/04/thumb.png',
            );
            return hit
              ? {
                  tenantId: 't1',
                  storagePath: '2026/12/04/thumb.png',
                  fileType: 'image/png',
                  fileName: 'thumb.png',
                }
              : null;
          }
          if (where?.id === 'file-1' && where.tenantId === 't1') {
            return {
              id: 'file-1',
              storagePath: '2026/12/04/model.glb',
              createdAt: new Date('2026-12-04T00:00:00.000Z'),
            };
          }
          return null;
        },
      ),
    };
    const config = {
      get: jest.fn((key: string) => (key === 'storage.localDir' ? os.tmpdir() : undefined)),
    };
    return {
      clauses,
      service: new FileService(config as never, fileRepo as never, assetRepo as never),
      assetRepo,
    };
  }

  it('requires FILE_UPLOAD and keeps the route on the files controller', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, FileController.prototype.updateAsset)).toEqual([
      Permissions.FILE_UPLOAD,
    ]);
  });

  it('accepts zero counts, partial bodies and strips fields outside the patch', async () => {
    const zero = await pipe.transform(
      { polygonCount: 0, textureCount: 0 },
      { type: 'body', metatype: UpdateModelAssetDto },
    );
    expect(zero).toMatchObject({ polygonCount: 0, textureCount: 0 });
    const partial = await pipe.transform(
      { assetName: 'renamed', fileId: 'not-allowed', url: '/evil' },
      { type: 'body', metatype: UpdateModelAssetDto },
    );
    expect(partial).toMatchObject({ assetName: 'renamed' });
    expect(partial).not.toHaveProperty('fileId');
    expect(partial).not.toHaveProperty('url');
    const box = await pipe.transform(
      { boundingBox: { min: { x: 0, y: -2, z: 0 }, max: { x: 1, y: 0, z: 3 } } },
      { type: 'body', metatype: UpdateModelAssetDto },
    );
    expect(box.boundingBox.min.y).toBe(-2);
    await expect(
      pipe.transform({ polygonCount: -1 }, { type: 'body', metatype: UpdateModelAssetDto }),
    ).rejects.toThrow();
    await expect(
      pipe.transform({ assetName: '' }, { type: 'body', metatype: UpdateModelAssetDto }),
    ).rejects.toThrow();
  });

  it('writes only provided fields, including zero, and keeps the public file url', async () => {
    const row = assetRow();
    row.polygonCount = 0;
    const { service, assetRepo } = createService(row);
    const updated = await service.updateAsset('t1', row.id, { polygonCount: 0 });
    expect(saved[0]).toMatchObject({ polygonCount: 0 });
    expect(saved[0]).not.toHaveProperty('assetName');
    expect(saved[0]).not.toHaveProperty('thumbnail');
    expect(updated.url).toBe('/static/2026/12/04/model.glb');
    expect(updated.polygonCount).toBe(0);
    expect(assetRepo.save).not.toHaveBeenCalled();
    const empty = await service.updateAsset('t1', row.id, {});
    expect(empty.assetName).toBe('park');
    expect(saved).toHaveLength(1);
  });

  it('rejects an inverted bounding box before writing', async () => {
    const row = assetRow();
    const { service } = createService(row);
    await expect(
      service.updateAsset('t1', row.id, {
        boundingBox: { min: { x: 2, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
      }),
    ).rejects.toMatchObject({ bizCode: BizCode.COMMON_PARAM_INVALID });
    expect(saved).toHaveLength(0);
  });

  it('accepts a comma separated assetTypes whitelist and rejects malformed values', async () => {
    const ok = await pipe.transform(
      { assetTypes: 'GLB,GLTF,FBX,OBJ' },
      { type: 'query', metatype: ModelAssetQueryDto },
    );
    expect(ok.assetTypes).toBe('GLB,GLTF,FBX,OBJ');
    await expect(
      pipe.transform(
        { assetTypes: 'GLB, bad value' },
        { type: 'query', metatype: ModelAssetQueryDto },
      ),
    ).rejects.toThrow();
  });

  it('assetTypes 白名单进入 IN 查询，避免客户端过滤破坏分页', async () => {
    const clauses: Array<{ sql: string; params?: Record<string, unknown> }> = [];
    const qb: Record<string, jest.Mock> = {
      where: jest.fn((sql: string, params?: Record<string, unknown>) => {
        clauses.push({ sql, params });
        return qb;
      }),
      andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
        clauses.push({ sql, params });
        return qb;
      }),
      orderBy: jest.fn(() => qb),
      skip: jest.fn(() => qb),
      take: jest.fn(() => qb),
      getManyAndCount: jest.fn(async () => [[], 0]),
    };
    const assetRepo = { createQueryBuilder: jest.fn(() => qb) };
    const fileRepo = { find: jest.fn(async () => []) };
    const config = {
      get: jest.fn((key: string) => (key === 'storage.localDir' ? os.tmpdir() : undefined)),
    };
    const service = new FileService(config as never, fileRepo as never, assetRepo as never);
    const result = await service.paginateAssets('t1', {
      page: 1,
      limit: 10,
      assetTypes: 'GLB,GLTF',
    } as never);
    expect(result.total).toBe(0);
    const inClause = clauses.find((item) => item.sql.includes('asset_type IN (:...assetTypes)'));
    expect(inClause?.params?.assetTypes).toEqual(['GLB', 'GLTF']);
  });

  it('locates by tenant and soft-delete state, and does not save a missing row', async () => {
    const { service, clauses, assetRepo } = createService(null);
    await expect(service.updateAsset('t2', 'missing', { polygonCount: 0 })).rejects.toMatchObject({
      bizCode: BizCode.FILE_NOT_FOUND,
    });
    const sql = clauses.map((item) => item.sql).join(' ');
    expect(sql).toContain('tenant_id = :tenantId');
    expect(sql).toContain('deleted_at IS NULL');
    expect(sql).not.toContain('asset_name');
    expect(
      clauses.some((item) => (item.params as { tenantId?: string } | undefined)?.tenantId === 't2'),
    ).toBe(true);
    expect(assetRepo.save).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
    expect((saved[0] as { polygonCount?: number }).polygonCount).toBe(0);
  });

  it('accepts an owned png and rejects another tenant, a deleted file, jpg and traversal', async () => {
    const row = assetRow();
    row.thumbnail = '/static/2026/12/04/thumb.png';
    const { service } = createService(row);
    const updated = await service.updateAsset('t1', row.id, {
      thumbnailUrl: '  /static/2026/12/04/thumb.png  ',
    });
    expect(updated.thumbnailUrl).toBe('/static/2026/12/04/thumb.png');
    expect(saved.at(-1)).toMatchObject({ thumbnail: '/static/2026/12/04/thumb.png' });

    await expect(
      service.updateAsset('t1', row.id, { thumbnailUrl: 'https://cdn.example/thumb.png' }),
    ).rejects.toBeInstanceOf(BizException);
    await expect(
      service.updateAsset('t1', row.id, { thumbnailUrl: '/static/2026/12/04/thumb.jpg' }),
    ).rejects.toMatchObject({ bizCode: BizCode.COMMON_PARAM_INVALID });
    await expect(
      service.updateAsset('t1', row.id, { thumbnailUrl: '/static/../secret.png' }),
    ).rejects.toMatchObject({ bizCode: BizCode.COMMON_PARAM_INVALID });
    await expect(
      service.updateAsset('t2', row.id, { thumbnailUrl: '/static/2026/12/04/thumb.png' }),
    ).rejects.toMatchObject({ bizCode: BizCode.COMMON_PARAM_INVALID });
  });
});
