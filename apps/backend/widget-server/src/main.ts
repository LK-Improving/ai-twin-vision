import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule } from '@nestjs/swagger';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import helmet from 'helmet';
import * as path from 'node:path';
import { AppModule } from './app.module';
import { createSwaggerBuilder } from './config/swagger';
import { FileStorageService } from './modules/file/storage/file-storage.service';
import {
  STATIC_ASSET_MIME,
  createCompressionFilter,
  createStaticStorageMiddleware,
} from './modules/file/storage/static-proxy';

/**
 * 应用启动入口。
 *
 * 关键中间件：
 * - helmet：注入安全响应头（CSP 交由部署层按静态资源策略调整）
 * - compression：gzip 压缩，大屏场景 JSON 体积可观
 * - 全局前缀 api/v1 + URI 版本控制
 * - /static：托管上传目录（3D 模型、贴图、3D Tiles 切片）
 */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // 关闭 Nest 默认日志中的冗余上下文，交由 winston 统一输出
    bufferLogs: true,
  });

  const config = app.get(ConfigService);
  const port = Number(config.get<number>('port') ?? 3000);
  const apiPrefix = config.get<string>('apiPrefix') ?? 'api';
  const apiVersion = config.get<string>('apiVersion') ?? 'v1';
  const corsOrigins = config.get<string[]>('corsOrigins') ?? ['http://localhost:5173'];
  const storageDriver = config.get<'local' | 's3'>('storage.driver') ?? 'local';
  const storageDir = config.get<string>('storage.localDir') ?? path.join(process.cwd(), 'uploads');
  // 与 FileService.toFileItem 返回的 url 前缀保持一致
  const staticPrefix = process.env.UPLOAD_URL_PREFIX ?? '/static';

  app.use(helmet({ crossOriginResourcePolicy: false }));
  // 跨域配置置于 /static 之前，确保跨域直连静态模型/贴图与 Range 预检均正确携带 CORS 头
  app.enableCors({
    origin: corsOrigins.length > 0 ? corsOrigins : true,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Device-Id', 'X-Request-Id', 'Range'],
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'ETag'],
  });
  app.use(compression({ filter: createCompressionFilter(staticPrefix) }));

  // 上传的模型/贴图通过 /static 暴露，供预览页与发布大屏直接加载：
  // - local 模式走 Express 静态目录直出；
  // - s3 模式走统一流式代理（支持 Range/HEAD/304，并自动兜底回读本地历史文件）。
  if (storageDriver === 's3') {
    const fileStorage = app.get(FileStorageService);
    app.use(staticPrefix, createStaticStorageMiddleware(fileStorage));
  } else {
    app.useStaticAssets(storageDir, {
      prefix: `${staticPrefix}/`,
      index: false,
      fallthrough: true,
      setHeaders: (res, filePath) => {
        const mime = STATIC_ASSET_MIME[path.extname(filePath).toLowerCase()];
        if (mime) res.setHeader('Content-Type', mime);
        // 文件名带 md5，内容不可变，可长期缓存
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    });
  }

  // URI 版本控制：/api/v1/xxx
  app.setGlobalPrefix(apiPrefix);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: apiVersion });

  // 全局校验管道（AppModule 已注册 APP_PIPE，此处显式声明保证顺序清晰）
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // 优雅停机：K8s 滚动更新时先摘流量再关闭连接
  app.enableShutdownHooks();

  // Swagger 文档：生产环境可通过 ENABLE_SWAGGER=false 关闭
  // 文档定义与 openapi.json 导出共用 config/swagger.ts，避免线上文档与入库契约漂移
  if (process.env.ENABLE_SWAGGER !== 'false') {
    const document = SwaggerModule.createDocument(app, createSwaggerBuilder().build());
    SwaggerModule.setup(`${apiPrefix}/docs`, app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
  }

  await app.listen(port, '0.0.0.0');

  const url = await app.getUrl();
  // eslint-disable-next-line no-console
  console.log(`服务已启动：${url}/${apiPrefix}/${apiVersion}`);
  if (process.env.ENABLE_SWAGGER !== 'false') {
    // eslint-disable-next-line no-console
    console.log(`接口文档：${url}/${apiPrefix}/docs`);
  }
}

void bootstrap();
