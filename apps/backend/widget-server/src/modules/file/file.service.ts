import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository, type QueryDeepPartialEntity } from 'typeorm';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import {
  ALLOWED_UPLOAD_EXTENSIONS,
  BizCode,
  MAX_UPLOAD_SIZE,
  type FileItem,
  type ModelAssetItem,
  type PageResult,
} from '@dt/shared-types';
import { FileEntity, ModelAssetEntity } from './entities';
import { BizException } from '../../common/exceptions/biz.exception';
import { normalizePage } from '../../common/utils/page.util';
import { normalizeSafeStorageKey } from './storage/file-storage.interface';
import { FileStorageService } from './storage/file-storage.service';
import { resolveStaticContentType } from './storage/static-proxy';
import type {
  CompleteMultipartDto,
  CreateModelAssetDto,
  InitMultipartDto,
  ModelAssetQueryDto,
  UpdateModelAssetDto,
} from './dto/file.dto';

/** 默认分片大小 5MB */
const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;

/**
 * 归一化内容指纹：接受真实 md5(32) 或客户端弱指纹 sha256(64) 等 16–64 位十六进制串。
 * 非法或超长（前端曾误传 64 位 SHA-256 指纹，而列宽曾是 32，导致 22001 落库失败）
 * 一律回退为服务端真实 md5，保证写入永不越界。
 */
function normalizeDigest(raw: string | undefined | null, buffer: Buffer): string {
  const v = (raw ?? '').trim();
  if (/^[0-9a-f]{16,64}$/i.test(v)) return v.toLowerCase();
  return crypto.createHash('md5').update(buffer).digest('hex');
}

/** 是否为可安全用作存储路径令牌的十六进制指纹 */
function isHexFingerprint(v: string): boolean {
  return /^[0-9a-f]{16,64}$/i.test(v.trim());
}

interface UploadTaskMeta {
  uploadId: string;
  fileName: string;
  fileSize: number;
  md5: string;
  chunkSize: number;
  totalChunks: number;
  createdAt: number;
}

/**
 * 文件服务：支持本地持久卷（LOCAL）与 MinIO / S3 兼容对象存储（S3）双驱动。
 *
 * 关键流程：
 * 1. 秒传：md5 命中已存在文件则直接返回，不占用带宽。
 * 2. 分片上传：init → chunk（可乱序/断点续传）→ complete 合并并流式写入目标存储驱动。
 * 3. 安全：扩展名白名单 + 大小上限 + 路径穿越校验（详见详细设计 3.5）。
 */
@Injectable()
export class FileService {
  private readonly logger = new Logger(FileService.name);
  /** 本地临时根与分片目录（直传与分片均由 FileStorageService 写入最终存储介质） */
  private readonly rootDir: string;
  private readonly chunkDir: string;
  private readonly storage: FileStorageService;
  /** 内存中维护上传任务；生产可迁至 Redis（已具备 RedisService） */
  private readonly tasks = new Map<string, UploadTaskMeta>();
  /** 分片完成状态：uploadId → Set<index> */
  private readonly uploaded = new Map<string, Set<number>>();
  /** 正在合并的上传任务锁：防止同一 uploadId 并发 complete 互相覆写临时文件 */
  private readonly completing = new Set<string>();

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(FileEntity)
    private readonly fileRepo: Repository<FileEntity>,
    @InjectRepository(ModelAssetEntity)
    private readonly assetRepo: Repository<ModelAssetEntity>,
    @Optional() storage?: FileStorageService,
  ) {
    this.rootDir = path.resolve(
      process.cwd(),
      this.config.get<string>('storage.localDir', 'uploads'),
    );
    this.chunkDir = path.join(this.rootDir, '.chunks');
    this.storage = storage ?? new FileStorageService(config);
    void fsp.mkdir(this.chunkDir, { recursive: true });
  }

  // ---------- 上传 ----------

  /** 校验扩展名与大小，返回标准化扩展名（含点） */
  private assertAllowed(fileName: string, size: number): string {
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTENSIONS.includes(ext as (typeof ALLOWED_UPLOAD_EXTENSIONS)[number])) {
      throw new BizException(BizCode.FILE_TYPE_NOT_ALLOWED);
    }
    if (size > MAX_UPLOAD_SIZE) {
      throw new BizException(BizCode.FILE_TOO_LARGE);
    }
    return ext;
  }

  /** 生成相对存储根目录的干净路径：yyyy/MM/dd/<md5><ext>（与 LOCAL_STORAGE_DIR 挂载位置解耦） */
  private buildStoragePath(md5: string, ext: string): string {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${yyyy}/${mm}/${dd}/${md5}${ext}`;
  }

  /** 兼容历史入库的 uploads/ 前缀，归一化为相对 rootDir 的路径 */
  private normalizeRelativePath(storagePath: string): string {
    return storagePath
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/^uploads\//, '');
  }

  /** 写库失败时回收无人引用的孤儿对象（不误删被其他有效记录共享的内容寻址文件） */
  private async cleanupOrphanObject(storagePath: string): Promise<void> {
    try {
      const ref = await this.fileRepo.findOne({
        where: { storagePath, deletedAt: IsNull() },
      });
      if (!ref) {
        await this.storage.deleteObject(storagePath);
      }
    } catch (err) {
      this.logger.warn(
        `孤儿对象清理失败 [${storagePath}]：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 将分片安全合并至临时文件并返回真实内容 MD5 与字节数（完整处理写流错误与背压） */
  private async mergeChunksToTempFile(
    uploadTaskDir: string,
    totalChunks: number,
    mergedTmp: string,
  ): Promise<{ realMd5: string; mergedSize: number }> {
    const hash = crypto.createHash('md5');
    let mergedSize = 0;
    const write = fs.createWriteStream(mergedTmp);
    let streamErr: Error | null = null;
    const onError = (err: Error) => {
      streamErr = err;
    };
    write.on('error', onError);

    try {
      for (let i = 0; i < totalChunks; i += 1) {
        if (streamErr) throw streamErr;
        const buf = await fsp.readFile(path.join(uploadTaskDir, String(i)));
        hash.update(buf);
        mergedSize += buf.length;
        if (!write.write(buf)) {
          await new Promise<void>((resolve, reject) => {
            if (streamErr) {
              reject(streamErr);
              return;
            }
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onErr = (err: Error) => {
              cleanup();
              reject(err);
            };
            const onClose = () => {
              cleanup();
              reject(streamErr ?? new Error('合并写入流提前关闭'));
            };
            const cleanup = () => {
              write.off('drain', onDrain);
              write.off('error', onErr);
              write.off('close', onClose);
            };
            write.once('drain', onDrain);
            write.once('error', onErr);
            write.once('close', onClose);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        if (streamErr) {
          reject(streamErr);
          return;
        }
        write.once('error', reject);
        write.end(() => {
          write.off('error', reject);
          resolve();
        });
      });
      return { realMd5: hash.digest('hex'), mergedSize };
    } catch (err) {
      write.destroy();
      await fsp.rm(mergedTmp, { force: true }).catch(() => {});
      throw err;
    } finally {
      write.off('error', onError);
    }
  }

  /** 单文件直传 */
  async upload(
    tenantId: string,
    userId: string,
    file: { originalname: string; size: number; buffer: Buffer; mimetype: string },
    md5?: string,
  ): Promise<FileItem> {
    this.assertAllowed(file.originalname, file.size);
    const ext = path.extname(file.originalname).toLowerCase();
    const digest = normalizeDigest(md5, file.buffer);
    // 物理存储路径始终基于服务端真实内容 MD5（内容寻址），杜绝跨租户伪造 md5 覆写他人对象
    const contentMd5 = crypto.createHash('md5').update(file.buffer).digest('hex');

    // 秒传命中
    const existed = await this.fileRepo.findOne({
      where: { tenantId, md5: digest, deletedAt: null as never },
    });
    if (existed) return this.toFileItem(existed);

    const storagePath = normalizeSafeStorageKey(this.buildStoragePath(contentMd5, ext));
    const contentType = resolveStaticContentType(storagePath, file.mimetype);
    await this.storage.putObject(storagePath, file.buffer, contentType, file.size);

    try {
      const saved = await this.fileRepo.save(
        this.fileRepo.create({
          tenantId,
          fileName: file.originalname,
          fileType: (file.mimetype || ext.replace('.', '')).slice(0, 50),
          fileSize: String(file.size),
          storagePath,
          storageType: this.storage.type,
          md5: digest,
          creatorId: userId,
        }),
      );
      return this.toFileItem(saved);
    } catch (err) {
      await this.cleanupOrphanObject(storagePath);
      throw err;
    }
  }

  /** 初始化分片上传：命中 md5 则直接秒传 */
  async initMultipart(
    tenantId: string,
    dto: InitMultipartDto,
  ): Promise<{
    uploadId: string;
    uploadedChunks: number[];
    chunkSize: number;
    totalChunks: number;
    existed: FileItem | null;
  }> {
    this.assertAllowed(dto.fileName, dto.fileSize);

    const existed = await this.fileRepo.findOne({
      where: { tenantId, md5: dto.md5, deletedAt: null as never },
    });
    if (existed) {
      return {
        uploadId: '',
        uploadedChunks: [],
        chunkSize: 0,
        totalChunks: 0,
        existed: this.toFileItem(existed),
      };
    }

    const chunkSize = dto.chunkSize ?? DEFAULT_CHUNK_SIZE;
    const totalChunks = Math.ceil(dto.fileSize / chunkSize);
    const uploadId = crypto.randomUUID();
    this.tasks.set(uploadId, {
      uploadId,
      fileName: dto.fileName,
      fileSize: dto.fileSize,
      md5: dto.md5,
      chunkSize,
      totalChunks,
      createdAt: Date.now(),
    });
    this.uploaded.set(uploadId, new Set());
    await fsp.mkdir(path.join(this.chunkDir, uploadId), { recursive: true });

    return { uploadId, uploadedChunks: [], chunkSize, totalChunks, existed: null };
  }

  /** 写入单个分片，返回序号 */
  async uploadChunk(
    uploadId: string,
    index: number,
    chunk: { buffer: Buffer },
  ): Promise<{ index: number }> {
    const task = this.tasks.get(uploadId);
    if (!task) throw new BizException(BizCode.FILE_NOT_FOUND, '上传任务不存在或已过期');
    if (index < 0 || index >= task.totalChunks) {
      throw new BizException(BizCode.COMMON_PARAM_INVALID, '分片序号越界');
    }
    const dir = path.join(this.chunkDir, uploadId);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, String(index)), chunk.buffer);
    this.uploaded.get(uploadId)?.add(index);
    return { index };
  }

  /** 合并分片为完整文件并落库 */
  async completeMultipart(
    tenantId: string,
    userId: string,
    dto: CompleteMultipartDto,
  ): Promise<FileItem> {
    const task = this.tasks.get(dto.uploadId);
    if (!task) throw new BizException(BizCode.FILE_NOT_FOUND, '上传任务不存在或已过期');
    if (this.completing.has(dto.uploadId)) {
      throw new BizException(BizCode.COMMON_PARAM_INVALID, '分片正在合并中，请勿重复提交');
    }

    // 复验最终文件名扩展名，防止 init 与 complete 偷换扩展名绕过白名单
    const ext = this.assertAllowed(dto.fileName, task.fileSize);

    const done = this.uploaded.get(dto.uploadId) ?? new Set<number>();
    const missing: number[] = [];
    for (let i = 0; i < task.totalChunks; i += 1) {
      if (!done.has(i)) missing.push(i);
    }
    if (missing.length > 0) {
      throw new BizException(
        BizCode.COMMON_PARAM_INVALID,
        `分片缺失：${missing.slice(0, 10).join(',')}`,
      );
    }

    this.completing.add(dto.uploadId);
    const uploadTaskDir = path.join(this.chunkDir, dto.uploadId);
    const mergedTmp = path.join(uploadTaskDir, `__merged_${crypto.randomUUID()}.tmp`);

    try {
      const { realMd5, mergedSize } = await this.mergeChunksToTempFile(
        uploadTaskDir,
        task.totalChunks,
        mergedTmp,
      );
      // 复验真实合并后体积上限
      this.assertAllowed(dto.fileName, mergedSize);

      // 物理存储路径始终基于真实内容 MD5（内容寻址），杜绝跨租户伪造 md5 覆盖他人对象
      const storagePath = normalizeSafeStorageKey(this.buildStoragePath(realMd5, ext));
      const contentType = resolveStaticContentType(storagePath);

      let readStream: fs.ReadStream | null = null;
      try {
        if (mergedSize === 0) {
          // 0 字节文件直接传空 Buffer，规避 minio SDK size===0 不关闭传入 ReadStream 的 fd 泄漏
          await this.storage.putObject(storagePath, Buffer.alloc(0), contentType, 0);
        } else {
          readStream = fs.createReadStream(mergedTmp);
          await this.storage.putObject(storagePath, readStream, contentType, mergedSize);
        }
      } finally {
        if (readStream && !readStream.destroyed) {
          await new Promise<void>((resolve) => {
            readStream!.once('close', resolve);
            readStream!.destroy();
          });
        }
        await fsp.rm(mergedTmp, { force: true }).catch(() => {});
      }

      const provided = (dto.md5 || task.md5 || '').trim();
      let saved: FileEntity;
      try {
        saved = await this.fileRepo.save(
          this.fileRepo.create({
            tenantId,
            fileName: dto.fileName,
            fileType: (ext.replace('.', '') || 'bin').slice(0, 50),
            fileSize: String(mergedSize),
            storagePath,
            storageType: this.storage.type,
            md5: isHexFingerprint(provided) ? provided.toLowerCase() : realMd5,
            creatorId: userId,
          }),
        );
      } catch (err) {
        // 写库失败回滚孤儿对象，保留分片目录供客户端重试
        await this.cleanupOrphanObject(storagePath);
        throw err;
      }

      // 仅写库成功后才清理分片目录与任务态
      await fsp.rm(uploadTaskDir, { recursive: true, force: true }).catch(() => {});
      this.tasks.delete(dto.uploadId);
      this.uploaded.delete(dto.uploadId);
      return this.toFileItem(saved);
    } finally {
      this.completing.delete(dto.uploadId);
    }
  }

  /** 删除文件（软删除，物理文件保留以便审计追溯） */
  async remove(tenantId: string, id: string): Promise<void> {
    const file = await this.fileRepo.findOne({ where: { id, tenantId } });
    if (!file) throw new BizException(BizCode.FILE_NOT_FOUND);
    await this.fileRepo.softDelete({ id });
  }

  // ---------- 模型资产 ----------

  async paginateAssets(
    tenantId: string,
    query: ModelAssetQueryDto,
  ): Promise<PageResult<ModelAssetItem>> {
    const { page, limit, skip } = normalizePage(query);
    const qb = this.assetRepo
      .createQueryBuilder('asset')
      .where('asset.deleted_at IS NULL')
      .andWhere('asset.tenant_id = :tenantId', { tenantId });

    if (query.assetType) {
      qb.andWhere('asset.asset_type = :assetType', { assetType: query.assetType });
    } else if (query.assetTypes) {
      const types = Array.from(
        new Set(
          query.assetTypes
            .split(',')
            .map((item) => item.trim().toUpperCase())
            .filter((item) => item.length > 0),
        ),
      );
      if (types.length > 0)
        qb.andWhere('asset.asset_type IN (:...assetTypes)', { assetTypes: types });
    }
    if (query.keyword) {
      qb.andWhere('asset.asset_name ILIKE :kw', { kw: `%${query.keyword}%` });
    }

    const [rows, total] = await qb
      .orderBy('asset.created_at', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    // 资产 url 必须对齐到真实文件（/static/yyyy/MM/dd/<digest><ext>），
    // 否则 GLTFLoader 按 /static/model/:id 取会 404。一次性按 fileId 批量取回。
    const fileMap = await this.loadAssetFileMap(rows.map((r) => r.fileId));
    return {
      total,
      page,
      limit,
      dataList: rows.map((r) => this.toAssetItem(r, fileMap.get(r.fileId))),
    };
  }

  async createAsset(
    tenantId: string,
    userId: string,
    dto: CreateModelAssetDto,
  ): Promise<ModelAssetItem> {
    const file = await this.fileRepo.findOne({ where: { id: dto.fileId, tenantId } });
    if (!file) throw new BizException(BizCode.FILE_NOT_FOUND);

    const saved = await this.assetRepo.save(
      this.assetRepo.create({
        tenantId,
        assetName: dto.assetName,
        assetType: dto.assetType,
        fileId: file.id,
        thumbnail: dto.thumbnailUrl ?? null,
        lodLevels: dto.lodLevels ?? null,
        boundingBox: dto.boundingBox ?? null,
        polygonCount: dto.polygonCount ?? null,
        textureCount: dto.textureCount ?? null,
        creatorId: userId,
      }),
    );
    return this.toAssetItem(saved, file);
  }

  async removeAsset(tenantId: string, id: string): Promise<void> {
    const asset = await this.assetRepo.findOne({ where: { id, tenantId } });
    if (!asset) throw new BizException(BizCode.FILE_NOT_FOUND);
    await this.assetRepo.softDelete({ id });
  }

  /**
   * 补录已有资产的名称、缩略图、包围盒、面数、贴图数或 LOD。
   * 用带租户和软删条件的部分 UPDATE，只写 dto 里明确出现的字段（含 0），
   * 避免读改写把并发请求刚更新的列盖回去。空 dto 只读回。
   */
  async updateAsset(
    tenantId: string,
    id: string,
    dto: UpdateModelAssetDto,
  ): Promise<ModelAssetItem> {
    const patch: {
      assetName?: string;
      thumbnail?: string;
      lodLevels?: Record<string, string>;
      boundingBox?: Record<string, unknown>;
      polygonCount?: number;
      textureCount?: number;
      updatedAt?: Date;
    } = {};
    if (dto.assetName !== undefined) patch.assetName = dto.assetName;
    if (dto.thumbnailUrl !== undefined) {
      const thumbnailUrl = dto.thumbnailUrl.trim();
      await this.assertOwnedPng(tenantId, thumbnailUrl);
      patch.thumbnail = thumbnailUrl;
    }
    if (dto.lodLevels !== undefined) {
      this.assertLodLevels(dto.lodLevels);
      patch.lodLevels = dto.lodLevels;
    }
    if (dto.boundingBox !== undefined) {
      const axes = ['x', 'y', 'z'] as const;
      for (const axis of axes) {
        if (!(dto.boundingBox.min[axis] <= dto.boundingBox.max[axis])) {
          throw new BizException(BizCode.COMMON_PARAM_INVALID, '包围盒 min 不能大于 max');
        }
      }
      patch.boundingBox = {
        min: { ...dto.boundingBox.min },
        max: { ...dto.boundingBox.max },
      };
    }
    if (dto.polygonCount !== undefined) patch.polygonCount = dto.polygonCount;
    if (dto.textureCount !== undefined) patch.textureCount = dto.textureCount;

    if (Object.keys(patch).length > 0) {
      patch.updatedAt = new Date();
      const result = await this.assetRepo
        .createQueryBuilder()
        .update(ModelAssetEntity)
        .set(patch as QueryDeepPartialEntity<ModelAssetEntity>)
        .where('id = :id', { id })
        .andWhere('tenant_id = :tenantId', { tenantId })
        .andWhere('deleted_at IS NULL')
        .execute();
      if (!result.affected) throw new BizException(BizCode.FILE_NOT_FOUND);
    }

    const asset = await this.findActiveAsset(tenantId, id);
    if (!asset) throw new BizException(BizCode.FILE_NOT_FOUND);
    const file = await this.fileRepo.findOne({
      where: { id: asset.fileId, tenantId, deletedAt: IsNull() },
    });
    return this.toAssetItem(asset, file);
  }

  /** 查询本租户未软删的单个模型资产（含真实文件静态 URL），不存在返回 null。 */
  async findModelAssetById(tenantId: string, id: string): Promise<ModelAssetItem | null> {
    const asset = await this.findActiveAsset(tenantId, id);
    if (!asset) return null;
    const file = await this.fileRepo.findOne({
      where: { id: asset.fileId, tenantId, deletedAt: IsNull() },
    });
    return this.toAssetItem(asset, file);
  }

  /** 只命中当前租户且未软删的资产。 */
  private async findActiveAsset(tenantId: string, id: string): Promise<ModelAssetEntity | null> {
    return this.assetRepo
      .createQueryBuilder('asset')
      .where('asset.id = :id', { id })
      .andWhere('asset.tenant_id = :tenantId', { tenantId })
      .andWhere('asset.deleted_at IS NULL')
      .getOne();
  }

  /** 缩略图必须来自本租户未删除的 PNG 上传记录，拒绝外链与路径穿越。 */
  private async assertOwnedPng(tenantId: string, thumbnailUrl: string): Promise<void> {
    const prefix = (process.env.UPLOAD_URL_PREFIX ?? '/static').replace(/\/+$/, '');
    const value = thumbnailUrl.trim();
    const invalid = new BizException(
      BizCode.COMMON_PARAM_INVALID,
      '缩略图必须是本租户已上传的 PNG',
    );
    if (!value.startsWith(`${prefix}/`) || /[?#\\]/.test(value) || value.includes('..')) {
      throw invalid;
    }
    const rel = value.slice(prefix.length + 1);
    const segments = rel.split('/');
    if (
      !rel.toLowerCase().endsWith('.png') ||
      segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
    ) {
      throw invalid;
    }
    const file = await this.fileRepo.findOne({
      where: [
        { tenantId, storagePath: rel, deletedAt: IsNull() },
        { tenantId, storagePath: `uploads/${rel}`, deletedAt: IsNull() },
      ],
    });
    const fileType = (file?.fileType ?? '').toLowerCase();
    const fileName = (file?.fileName ?? '').toLowerCase();
    if (!file || (!fileType.includes('png') && !fileName.endsWith('.png'))) {
      throw invalid;
    }
  }

  private assertLodLevels(levels: Record<string, string>): void {
    const entries = Object.entries(levels);
    if (entries.length > 12) {
      throw new BizException(BizCode.COMMON_PARAM_INVALID, 'LOD 配置过多');
    }
    for (const [key, value] of entries) {
      if (
        !/^[A-Za-z0-9_-]{1,32}$/.test(key) ||
        typeof value !== 'string' ||
        value.length === 0 ||
        value.length > 1000 ||
        value.includes('..')
      ) {
        throw new BizException(BizCode.COMMON_PARAM_INVALID, 'LOD 配置不合法');
      }
    }
  }

  // ---------- 内部工具 ----------

  private toFileItem(entity: FileEntity): FileItem {
    const prefix = process.env.UPLOAD_URL_PREFIX ?? '/static';
    const url = `${prefix}/${this.normalizeRelativePath(entity.storagePath)}`;
    return {
      id: entity.id,
      fileName: entity.fileName,
      fileType: entity.fileType,
      fileSize: Number(entity.fileSize),
      storagePath: entity.storagePath,
      storageType: entity.storageType,
      md5: entity.md5,
      url,
      creatorId: entity.creatorId,
      createdAt: entity.createdAt.toISOString(),
    };
  }

  private toAssetItem(entity: ModelAssetEntity, file?: FileEntity | null): ModelAssetItem {
    const prefix = process.env.UPLOAD_URL_PREFIX ?? '/static';
    // 关键：资产 url 必须指向真实文件落盘路径（与 toFileItem 一致），
    // 后端 useStaticAssets 才能按 /static/<storagePath> 直接流式返回 GLB。
    // 文件未挂载时回落到 /model/:id（前端基本用不到，仅防御）。
    const url = file
      ? `${prefix}/${this.normalizeRelativePath(file.storagePath)}`
      : `${prefix}/model/${entity.id}`;
    return {
      id: entity.id,
      assetName: entity.assetName,
      assetType: entity.assetType,
      fileId: entity.fileId,
      url,
      thumbnailUrl: entity.thumbnail,
      lodLevels: entity.lodLevels,
      boundingBox: entity.boundingBox as ModelAssetItem['boundingBox'],
      polygonCount: entity.polygonCount,
      textureCount: entity.textureCount,
      creatorId: entity.creatorId,
      createdAt: entity.createdAt.toISOString(),
      updatedAt: entity.updatedAt.toISOString(),
    };
  }

  /** 批量取回资产关联文件的落盘路径，供 toAssetItem 拼真实 url（避免 N+1） */
  private async loadAssetFileMap(fileIds: string[]): Promise<Map<string, FileEntity>> {
    const map = new Map<string, FileEntity>();
    const uniq = Array.from(new Set(fileIds.filter(Boolean)));
    if (uniq.length === 0) return map;
    const files = await this.fileRepo.find({ where: { id: In(uniq) } });
    for (const f of files) map.set(f.id, f);
    return map;
  }
}
