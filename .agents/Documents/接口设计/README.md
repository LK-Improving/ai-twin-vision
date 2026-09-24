# 接口设计产物

存放 NestJS Swagger/共享 DTO 衍生的 REST、上传、JWT、Socket.IO、数据库和设备协议契约。

## 本目录清单

| 文件             | 性质                                                                       | 再生成方式                                 |
| ---------------- | -------------------------------------------------------------------------- | ------------------------------------------ |
| `openapi.json`   | OpenAPI 3.0 契约（生成物，勿手改）                                         | `pnpm openapi:export`（内含 `nest build`） |
| `API接口协议.md` | Swagger 表达不了的语义：鉴权时序、错误回落、上传分片、Socket.IO 事件与幂等 | 手写，改接口时同步核对 §9 待确认项         |

一致性由 `pnpm openapi:check` 兜底：不依赖数据库（跑在 `preview` 模式），但**必须先编译**——
契约里的 `minLength`/`pattern` 等校验字段是 `@nestjs/swagger` CLI 插件在 build 阶段注入的，
用 ts-node 直跑源码导出的是降级契约；不一致则 exit 1。

## 约定

- 端点逐条清单只放在 `openapi.json`，Markdown 里不复制，避免双态漂移。
- 新增/修改接口的顺序：Controller + DTO（`packages/shared-types`）→ `pnpm openapi:export` → 需要新语义时才补 `API接口协议.md`。
- 该 JSON 已进 `.prettierignore`（Prettier 会折叠短数组，重排后 `openapi:check` 常红）。
