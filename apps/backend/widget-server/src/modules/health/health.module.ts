import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { RedisModule } from '../../redis/redis.module';
import { FileModule } from '../file/file.module';
import { HealthController } from './health.controller';

/** 健康检查模块：聚合数据库、Redis 与文件存储（LOCAL / S3）的存活探测 */
@Module({
  imports: [TerminusModule, RedisModule, FileModule],
  controllers: [HealthController],
})
export class HealthModule {}
