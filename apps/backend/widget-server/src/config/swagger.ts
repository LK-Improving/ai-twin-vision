import { DocumentBuilder } from '@nestjs/swagger';

/**
 * Swagger 文档定义的**单一真相源**。
 *
 * 运行期挂载（main.ts 的 /api/docs）与离线导出（src/scripts/export-openapi.ts）
 * 必须读同一份配置：否则入库的 openapi.json 会与线上文档说的是两套话。
 */
export const SWAGGER_META = {
  title: '企业级数字孪生低代码平台 API',
  description: '场景编排、组件管理、数据接入与系统管理的后端接口文档',
  version: '1.0',
} as const;

/**
 * Bearer 安全方案名。**必须保持 @nestjs/swagger 的默认名**：
 * 各 Controller 写的是无参 `@ApiBearerAuth()`，它生成的 operation.security 引用名就是 `bearer`；
 * 早先这里注册成 `access-token`，导出的契约里 security 指向了一个不存在的方案
 * （Swagger UI 点 Authorize 后试调受保护接口不会带上 Authorization 头）。已在导出时校正。
 */
export const SWAGGER_AUTH_SCHEME = 'bearer';

/** 返回未 build 的构造器，便于调用方按场景追加扩展（如导出时补充 server 列表） */
export function createSwaggerBuilder(baseUrl?: string): DocumentBuilder {
  const builder = new DocumentBuilder()
    .setTitle(SWAGGER_META.title)
    .setDescription(SWAGGER_META.description)
    .setVersion(SWAGGER_META.version)
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Access Token' },
      SWAGGER_AUTH_SCHEME,
    );
  if (baseUrl) builder.addServer(baseUrl);
  return builder;
}
