import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FileEntity, ModelAssetEntity } from './entities';
import { FileService } from './file.service';
import { FileController, ModelAssetController } from './file.controller';
import { FileStorageService } from './storage/file-storage.service';

/**
 * 文件与资产模块（需求模块四：模型与资产管理）。
 * 提供直传、分片上传（断点续传/秒传）、双驱动对象存储（LOCAL / S3）与 3D 模型资产登记。
 */
@Module({
  imports: [TypeOrmModule.forFeature([FileEntity, ModelAssetEntity])],
  controllers: [FileController, ModelAssetController],
  providers: [FileStorageService, FileService],
  exports: [FileStorageService, FileService],
})
export class FileModule {}
