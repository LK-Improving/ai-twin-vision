import { Controller, Get, Optional } from '@nestjs/common';
import { HealthCheck, HealthCheckService, TypeOrmHealthIndicator } from '@nestjs/terminus';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { RedisService } from '../../redis/redis.service';
import { FileStorageService } from '../file/storage/file-storage.service';

/**
 * 健康检查（详细设计 3.6：可观测性）。
 * /health 对外公开，供容器探针与前端顶栏状态灯使用。
 */
@ApiTags('系统运维')
@Controller({ path: 'health', version: '1' })
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly db: TypeOrmHealthIndicator,
    private readonly redis: RedisService,
    @Optional() private readonly storage?: FileStorageService,
  ) {}

  @Get()
  @Public()
  @HealthCheck()
  @ApiOperation({ summary: '健康检查（数据库 + Redis + 文件存储）' })
  check() {
    const checks = [
      () => this.db.pingCheck('database', { timeout: 3000 }),
      async () => {
        const res = await this.redis.ping();
        return {
          redis: {
            status: res.ok ? ('up' as const) : ('down' as const),
            latency: res.latency,
            message: res.message,
          },
        };
      },
    ];
    if (this.storage) {
      const storage = this.storage;
      checks.push(async () => {
        const res = await storage.ping();
        return {
          storage: {
            status: res.ok ? ('up' as const) : ('down' as const),
            driver: res.driver,
            latency: res.latencyMs,
            message: res.message,
          },
        };
      });
    }
    return this.health.check(checks);
  }
}
