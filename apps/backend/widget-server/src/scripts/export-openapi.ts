/**
 * 离线导出 OpenAPI 3.0 契约（迭代 6.3：文档承诺「API 接口协议文档」的落地件）。
 *
 * 用法（根目录）：
 *   pnpm openapi:export   # 写出入库文件
 *   pnpm openapi:check    # 只校验入库文件是否过期
 * 两个命令都会先 `nest build`，**必须跑编译产物、不能直跑 ts-node**：
 * nest-cli.json 开了 @nestjs/swagger 的 CLI 插件（classValidatorShim + introspectComments），
 * `minLength` / `pattern` / 响应体 schema 这些约束是 **build 阶段改写 AST 注进去的**。
 * 本文件用 ts-node 直跑源码时实测导出过一份缺这些字段的降级契约（75 个操作里 50 个与线上不一致），
 * 所以导出入口固定在 dist 产物上。
 *
 * 三个刻意的设计决定：
 * 1. 用 NestJS 的 `preview` 模式建应用：只扫描 Controller/DTO 元数据、**不实例化 Provider**，
 *    因此导出无需 PostgreSQL / Redis / MQTT 在跑，CI 里也能直接执行；
 * 2. 文档定义读 `src/config/swagger.ts`（与 /api/docs 运行期同一份），
 *    避免「线上 Swagger 说 A、仓库里的 openapi.json 说 B」；
 * 3. 输出**不含时间戳**：同样的代码必然导出同样的字节，`--check` 才能当硬门禁。
 */
import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config as loadEnvFile } from 'dotenv';
import { NestFactory } from '@nestjs/core';
import { VersioningType } from '@nestjs/common';
import { SwaggerModule } from '@nestjs/swagger';

import { AppModule } from '../app.module';
import configuration from '../config/configuration';
import { createSwaggerBuilder } from '../config/swagger';

/**
 * 入库位置：治理规范约定接口产物放 `.agents/Documents/接口设计/`。
 * 本文件无论从 src/scripts 还是编译后的 dist/scripts 执行，到仓库根都是向上 5 层，路径不分叉。
 */
const ROOT_DIR = resolve(__dirname, '../../../../../');
const OUTPUT_FILE = join(ROOT_DIR, '.agents', 'Documents', '接口设计', 'openapi.json');

/** 与 app.module.ts 相同的 env 文件选择约定（.env.dev / .env.test / .env.prod） */
const ENV_FILE_ALIAS: Record<string, string> = {
  development: 'dev',
  production: 'prod',
  test: 'test',
};

function loadEnv(): void {
  const alias = ENV_FILE_ALIAS[process.env.NODE_ENV ?? ''] ?? 'dev';
  const file = join(ROOT_DIR, `.env.${alias}`);
  if (existsSync(file)) loadEnvFile({ path: file, quiet: true });
}

async function buildDocument(): Promise<string> {
  loadEnv();
  // preview 模式（由 Nest 官方为离线生成契约提供）：Controller 元数据齐备，但不会连库、不会起 MQTT 订阅
  const app = await NestFactory.create(AppModule, {
    preview: true,
    logger: ['error', 'warn'],
  });
  const cfg = configuration();

  // 必须与 main.ts 一致，否则导出的 path 前缀和线上对不上
  app.setGlobalPrefix(cfg.apiPrefix);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: cfg.apiVersion });

  const document = SwaggerModule.createDocument(app, createSwaggerBuilder().build());
  await app.close();

  // 固定 2 空格逐层展开 + 尾换行：输出字节只由代码决定。本文件已进 .prettierignore，
  // 因为 Prettier 会把短数组/对象折行，一旦 lint-staged 重排生成物，--check 会常红。
  return `${JSON.stringify(document, null, 2)}\n`;
}

function countOperations(doc: unknown): { paths: number; operations: number } {
  const paths = (doc as { paths?: Record<string, Record<string, unknown>> })?.paths ?? {};
  const httpMethods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
  let operations = 0;
  for (const item of Object.values(paths)) {
    operations += Object.keys(item).filter((key) => httpMethods.includes(key)).length;
  }
  return { paths: Object.keys(paths).length, operations };
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check');
  const json = await buildDocument();
  const doc = JSON.parse(json) as unknown;
  const { paths, operations } = countOperations(doc);

  const previous = existsSync(OUTPUT_FILE) ? readFileSync(OUTPUT_FILE, 'utf-8') : null;

  if (checkOnly) {
    if (previous === json) {
      console.info(`[openapi] 契约文件与代码一致（${paths} 条路径 / ${operations} 个操作）`);
      return;
    }
    const before = previous ? countOperations(JSON.parse(previous)) : { paths: 0, operations: 0 };
    console.error(
      `[openapi] 契约已过期：入库 ${before.paths} 条路径 / ${before.operations} 个操作，` +
        `代码实际 ${paths} 条 / ${operations} 个。请运行 pnpm openapi:export 后一并提交。`,
    );
    process.exit(1);
  }

  mkdirSync(dirname(OUTPUT_FILE), { recursive: true });
  const changed = previous !== json;
  writeFileSync(OUTPUT_FILE, json, 'utf-8');
  console.info(
    `[openapi] 已导出 ${paths} 条路径 / ${operations} 个操作 → ${OUTPUT_FILE.replace(ROOT_DIR + '\\', '')}` +
      `（${changed ? '内容有变化' : '内容无变化'}）`,
  );
}

main().catch((error: unknown) => {
  console.error('[openapi] 导出失败：', error);
  process.exit(1);
});
