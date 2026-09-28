# API 接口协议

> 归属：迭代 6.3 交付件（基准文档 4.1 要求的「API 接口协议文档」）。
> 真相源优先级：运行中的 Swagger（`/api/docs`）＝ 入库的 `openapi.json`（二者由 `pnpm openapi:check` 保证一致）
> ＞ `packages/shared-types` 的 DTO/错误码 ＞ 本文件。
> **本文件只写 Swagger 表达不出来的语义**（握手、续期时序、房间模型、幂等、错误码到 HTTP 状态的回落规则）。
> 端点逐条清单不在这里复制，否则一定出现「文档说 A、代码是 B」的双态漂移。

## 1. 契约文件与再生成

| 产物                                  | 说明                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `openapi.json`（同目录）              | OpenAPI 3.0.0，54 条路径 / 77 个操作，由脚本生成，勿手改                       |
| `http://localhost:3001/api/docs`      | 运行期 Swagger UI（端口取 `API_PORT`，默认 3001）                              |
| `http://localhost:3001/api/docs-json` | 运行期契约原文；与入库文件已逐字节对齐（本次实测 `whole doc identical: true`） |
| `pnpm openapi:export`                 | 重新导出契约文件（内含 `nest build`）                                          |
| `pnpm openapi:check`                  | 校验契约文件与代码是否一致，不一致 exit 1（可当 CI 门禁）                      |

导出走 NestJS 的 `preview` 模式，**不实例化 Provider**，所以不需要 PostgreSQL/Redis/MQTT 在跑。
文档定义（标题、版本、Bearer 方案）与运行期共用
`apps/backend/widget-server/src/config/swagger.ts` 一处登记。

> **为什么导出命令里带一个 `nest build`**：`nest-cli.json` 开了 `@nestjs/swagger` 的 CLI 插件
> （`classValidatorShim` + `introspectComments`），`minLength` / `pattern` / 响应体 schema
> 这些约束是 **build 阶段改写 AST 注进去的**。本脚本最初用 ts-node 直跑源码，导出了
> 一份“能跑但降级”的契约（75 个操作里 50 个缺校验字段）——改从 `dist/` 跑之后才与线上一致。
> 任何“从源码生成文档”的新脚本都要注意同一个坑。

## 2. 基础约定

- **前缀与版本**：全局前缀 `api` + URI 版本控制，实际路径形如 `/api/v1/scenes`。
  业务前缀与版本号来自 `API_PREFIX` / `API_VERSION`（默认 `api` / `v1`）。
- **统一响应**：`{ code, message, data, timestamp, traceId? }`（`TransformInterceptor` 包裹）。
  - 成功：`code = 200`，业务数据在 `data`；前端 axios 拦截器已解包，业务层直接拿到 `data`。
  - 无返回体的接口（删除、登出等）：`data = null`，**不是缺字段**。
  - 已是 `{ code, timestamp }` 形状的值原样透传，不二次包裹。
- **请求头**：`Authorization: Bearer <accessToken>`、`X-Device-Id`（设备指纹，参与 Refresh 绑定）、
  `X-Trace-Id`（链路 ID：缺省时服务端生成 UUID，并回写响应头 `X-Trace-Id` 与响应体 `traceId`）。
  注意：“回写链路 ID 的入站头是 `X-Trace-Id`”，而 CORS 白名单里允许的是 `X-Request-Id`（无人使用），
  两者对不上，见 §9。
- **分页**：查询参数 `page` / `limit` / `sort` / `keyword`；`sort` 支持 `-createdAt` 降序、
  `createdAt` 升序，缺省 `createdAt DESC`。默认 `page=1`、`limit=20`、`limit` 上限 `200`。
  响应结构 `PageResult`：`{ total, page, limit, dataList }`；**空结果返回 `dataList: []`**，不用 null 表示空。
- **静态资源**：上传目录经 `/static` 暴露（`UPLOAD_URL_PREFIX` 决定前缀），响应
  `Cache-Control: public, max-age=31536000, immutable`，并按扩展名补正模型 MIME
  （`.glb`→`model/gltf-binary`、`.wasm`→`application/wasm` 等，缺了会让 GLTFLoader 与流式实例化失败）。
- **跨域**：白名单取 `CORS_ORIGINS`，允许携带凭据；生产由 Nginx 同源反代，不依赖 CORS。

## 3. 认证、鉴权与令牌

### 3.1 双 Token

| 令牌    | 时长（默认） | 密钥                 | 载荷要点                             |
| ------- | ------------ | -------------------- | ------------------------------------ |
| Access  | 15m          | `JWT_ACCESS_SECRET`  | `sub`/`username`/`tenantId`/`roles`  |
| Refresh | 7d           | `JWT_REFRESH_SECRET` | `sub`/`jti`（轮换与吊销）/`deviceId` |

- 两把密钥**必须不同**：同一枚签名跨密钥被接受等于鉴权失效（`token.service.spec` 有对应用例）。
- 刷新采用**轮换**：旧 `jti` 用后即废；若拿一枚摘要对不上的旧 Refresh 来换，视为泄漏，
  **吊销该用户全部会话**。
- `POST /auth/logout`：带 `deviceId` 时**只吊销该设备**的会话，不带才全端吊销；
  `PUT /auth/password`：改密后固定全端吊销（需重新登录）。
- 携带 `deviceId` 登录时，指纹写入 Refresh；指纹不匹配的刷新请求按无效处理（`REFRESH_TOKEN_INVALID`）。

### 3.2 免鉴权端点（`@Public()`）

只有这几条，其余一律要求 Bearer：

- `POST /api/v1/auth/login`、`POST /api/v1/auth/refresh`
- `GET /api/v1/health`（容器探针与前端顶栏状态灯用；`data` 是 `@nestjs/terminus` 的检查结果）
- `GET /api/v1/public/screens/{token}`、`POST /api/v1/public/screens/{token}/ws-ticket`、
  `POST /api/v1/public/screens/{token}/ion-asset-token`（后者多一道资产白名单校验，见 §3.5）

> 注意：OpenAPI 里「没有 `security` 字段」表示**未声明**，与「显式免鉴权」不等价，
> 以本清单为准。给契约补 `@ApiSecurity` 标注列在 §9 待办。

### 3.3 前端无感续期时序

`access` 过期 → 请求收到 401 → 拦截器用**单例 refreshing Promise** 发起一次 `/auth/refresh`
（并发请求挂在同一个 Promise 上，不各自刷新）→ 刷新成功后带新令牌**重放原请求**，
并打 `X-Retry: 1`；刷新接口自身 401 不再续期；刷新失败才清登录态跳 `/login?redirect=…`。

另有 `ensureFreshToken(leewaySec=60)`：供 HTTP 之外的通道（WebSocket 握手）复用，
令牌尚有余量时直接返回缓存值、不打扰服务端，临近过期才续一次。

### 3.4 RBAC

- 全局挂载 `JwtAuthGuard` → `PermissionGuard`；`@Public()` 跳过认证，`@Permissions(...)` 声明所需权限点。
- 语义：`some`（命中任一即可）、超级管理员放行、**接口未声明权限点则只要求已登录**。
- 数据隔离在 Service 层按 `tenantId` 收窄，不依赖前端传参。

### 3.5 Cesium Ion 资产 endpoint（长期令牌不下发）

| 接口                                                  | 鉴权               | 语义                                                                 |
| ----------------------------------------------------- | ------------------ | -------------------------------------------------------------------- |
| `POST /api/v1/cesium-ion/asset-token`                 | 登录态（Bearer）   | 编辑器与登录预览用；请求体 `{ assetId }`，返回该资产的短期 endpoint  |
| `POST /api/v1/public/screens/{token}/ion-asset-token` | 发布令牌（免登录） | **额外校验 `assetId` 属于该场景引用的 ION 图层**，否则 403 / `50022` |

两条都是 POST，Nest 默认回 **201**（响应体 `code` 仍为 200）。

返回体 `IonAssetEndpointResult`——**字段按资产类型有无，不是全部都有**：

| 字段                  | 何时存在                    | 说明                                      |
| --------------------- | --------------------------- | ----------------------------------------- |
| `assetId`             | 总是                        | 请求的资产 ID                             |
| `type`                | 总是                        | ion 的资源类型，如 `TERRAIN` / `IMAGERY`  |
| `externalType`        | 第三方托管资产              | 如 `BING`；此时**没有** url/accessToken   |
| `url` / `accessToken` | 自建资产                    | 资产服务基址 + 该资产的短期令牌（约 1h）  |
| `options`             | 第三方托管资产              | `{ key, url, mapStyle }`，由 ion 签发     |
| `expiresAt`           | 有 accessToken 且能解出 exp | ISO 时间；BING 类为 null                  |
| `attributions`        | 有署名时                    | ion 的 `[{ html }]` 数组已合并成一段 HTML |
| `cached`              | 总是                        | 是否命中服务端 Redis                      |

三条实现约束（都是真跑出来的，不是设计时想得到的）：

1. **短期 `accessToken` 只能用于访问 `url`**：拿它再去请求
   `api.cesium.com/v1/assets/{id}/endpoint` 会被拒（实测 401，header 与 query 两种带法都不行）。
   而 Cesium 的 `IonImageryProvider.fromAssetId(assetId, { accessToken })` 内部正是这么做的，
   所以**不能走那条 API**；渲染层拿整份 endpoint 自己分派 provider
   （`externalType === 'BING'` → `BingMapsImageryProvider`；有 `url`+`accessToken` →
   `TileMapServiceImageryProvider` 带 Authorization 头）。
2. Redis 热缓存 `cesium-ion:asset-token:<assetId>`，TTL 取「`CESIUM_ION_CACHE_TTL_SEC`」与
   「令牌 `exp` 留出 120s 余量」的较小值；**算出来 ≤ 0 就不写缓存**（Redis 对 0/空 TTL 当永不过期）。
3. 上游**网络层失败**会重试一次（实测本机到 api.cesium.com 首次连接偶发 1s 内
   `ERR_SOCKET_CONNECTION_TIMEOUT`、紧接着就通）；上游已回 4xx/5xx 不重试。

错误语义：未配置长期令牌 → `503` + `50020`；连不上上游 → `502` + `50021`（message「无法连接 Cesium Ion 服务」）；
上游回 **401/403** → message 直接点出「令牌被上游拒绝」并提示确认 token 未被重新生成，日志带上游错误码
（只接受 `[A-Z][A-Z_]{0,31}`，不可控文本不回显）。前端吞下后返回 `undefined`，渲染层**直接跳过该图层**
（原来的 `VITE_CESIUM_TOKEN` 回退已于 2026-09-28 删除：它会把长期令牌泄进前端产物，而且
`Cesium.Ion.defaultAccessToken` 自带非空默认值，拿它取资产只会得到一个难读的上游 401），
**不会因为底图令牌失败而整屏白屏**。

**验证状态（2026-09-28 真跑）**：自建资产 asset 1 换到 endpoint，用回传的 accessToken 取
`layer.json` 得 **200**（quantized-mesh-1.0、920KB、maxzoom 19）；BING 类 asset 2 透传 options
且不假造 accessToken；清缓存后首次 `cached=false`、再次 `cached=true`；免登录路由白名单内 201 /
白名单外 403；全部响应不含长期令牌。

**浏览器真出图（2026-09-28）**：无登录态打开 `/screen/:token`，`ion-asset-token` 回 201，
紧接着 Bing 元数据与 4 张瓦片全部 2xx，无“已跳过图层”告警、无未捕获异常，截图里地球影像清晰可见。
⚠ 这条路径是 **BING 托管分支**；自建 TMS 分支至今没有真实资产跑过（该账号 imagery 资产全是 BING），
不得当作“两条分支都已验”。详见迭代清单 2.2 实施记录。

## 4. 错误码与 HTTP 状态

业务码分段（定义见 `packages/shared-types/src/common/error-code.ts`）：

| 区间        | 归属                     |
| ----------- | ------------------------ |
| 10000-19999 | 通用与鉴权               |
| 20000-29999 | 场景                     |
| 30000-39999 | 组件与模板               |
| 31000-31999 | 对话式生成（AI）         |
| 40000-49999 | 数据源、设备、告警、脚本 |
| 50000-59999 | 文件与系统管理           |
| 50020-50029 | Cesium Ion 资产令牌      |

`toHttpStatus()` 的回落规则（决定 HTTP status，响应体 `code` 仍是业务码）：

- 令牌过期/无效/账密错误/账号禁用 → **401**（前端拦截器据此触发续期，必须是 401）
- 权限不足、租户到期 → **403**
- 各类 `*_NOT_FOUND` → **404**
- AI 配额超限 → **429**；AI 描述/DSL 非法 → **400**；LLM 与生成失败 → **500**
- Ion：未配置长期令牌 → **503**（`50020`）；上游签发失败 → **502**（`50021`）；
  资产不在该大屏白名单 → **403**（`50022`）。这三条已用真实服务逐个跨过（见迭代清单 2.2）。
- 其余业务错误 → **400**（不是 200，业务语义看 `code`）
- `ValidationPipe` 失败：`code = 10001`，`message` 取第一条，`data` 为全部校验消息数组
- 数据库异常：`23505`→`10004 名称已存在`、`23503`→`10003 存在关联数据`，非生产环境回带
  `data.dbCode` / `data.dbDetail`，生产不外泄 SQL 明文

## 5. 端点分组索引

全量清单看 `openapi.json` 或 `/api/docs`（下表数字与之一致，合计 54 路径 / 77 操作）：

| Tag                 | 路径 | 操作 | 职责与关键端点                                                                   |
| ------------------- | ---- | ---- | -------------------------------------------------------------------------------- |
| 用户认证            | 5    | 5    | 登录/刷新/登出/`GET auth/profile`（含 roles+permissions）/改密                   |
| 系统管理 - 用户     | 4    | 6    | 用户 CRUD、分配角色、管理员重置密码                                              |
| 系统管理 - 角色权限 | 3    | 5    | 角色 CRUD 与 `GET permissions/tree`（菜单+按钮）                                 |
| 场景管理            | 6    | 10   | CRUD、`publish`（生成版本快照）、`clone`、`versions`、`versions/{no}/rollback`   |
| 大屏公开访问        | 3    | 3    | 按发布令牌读快照 + 换 WS 票据 + 换 Ion 资产短期令牌（白名单内），均免登录        |
| 组件与模板          | 5    | 10   | 组件 CRUD（被引用禁删）、模板 CRUD 与 `instantiate`                              |
| 文件与资产          | 7    | 8    | 直传、分片三段、删除；`model-assets` 登记 3D 资产                                |
| 数据源与数据映射    | 6    | 10   | 数据源 CRUD（详情脱敏）、`test` 连通性、`query` 运行时代理、映射 CRUD            |
| IoT 设备            | 8    | 11   | 设备 CRUD、属性定义/最新值、遥测时序、`telemetry/history` 降采样、批量写入、心跳 |
| 告警规则            | 2    | 4    | 规则列表/新建/更新/删除（按租户）                                                |
| 系统日志            | 1    | 1    | `GET operation-logs` 分页查询                                                    |
| 系统运维            | 1    | 1    | `GET health`（DB + Redis，公开）                                                 |
| 对话式生成          | 2    | 2    | `POST ai/scene/generate`（L1 同步）、`GET ai/scene/tasks/{taskId}`               |
| Cesium Ion          | 1    | 1    | `POST cesium-ion/asset-token`（长期令牌不下发，见 §3.5）                         |

## 6. 文件与资产

- 直传 `POST files/upload`（`multipart/form-data`，字段 `file` + 可选 `md5`），建议 < 10MB。
- 分片：`multipart/init` → `multipart/chunk`（可乱序、可断点续传）→ `multipart/complete`。
  `init` 返回 `{ uploadId, uploadedChunks, chunkSize, totalChunks, existed }`；
  **`existed` 非空即秒传命中**，客户端应直接结束，不再传分片。默认分片 5MB
  （后端 `DEFAULT_CHUNK_SIZE`，前端资产页同值并以此判定 > 10MB 走分片）。
- 约束：扩展名白名单（模型/3D Tiles/贴图/GIS/zip，见 `ALLOWED_UPLOAD_EXTENSIONS`）、
  单文件上限 500MB、路径做穿越校验、存储路径按 `md5` 命名（内容寻址，配合 `immutable` 缓存）。
- 删除只删元数据与文件本体，不动已发布场景里的历史 URL——发布快照可能仍引用旧地址。

## 7. 实时通道（Socket.IO）

- **端点**：`path: '/socket.io'`，`transports: ['websocket','polling']`。开发环境经 Vite 代理，
  生产由 Nginx 反代到同一后端进程。
- **握手**：`io({ auth: { token } })`，服务端用 **Access 密钥**验签；缺令牌或验签失败 →
  先 `emit('error', { message })` 再 `disconnect(true)`。令牌只在握手时校验，**已建立的连接不会因过期被踢**，
  但断线后会拿旧令牌重连，所以客户端在过期前主动刷新 `socket.auth`。
- **两种身份**：
  - 登录用户：`payload.sub/tenantId/roles`，可订阅本租户任意设备/场景。
  - 大屏票据：`scope = 'screen'`，由 `POST public/screens/{token}/ws-ticket` 换取，
    **只读、绑定单一 sceneId、短时效**（`SCREEN_TICKET_TTL_SEC`，默认 7200s）；
    订阅时忽略请求体里的 `sceneId`，强制用票据内的那枚，避免一枚令牌窃听同租户其他场景。
- **房间**：`t:{tenantId}:device:{deviceId}` 与 `t:{tenantId}:scene:{sceneId}`（租户前缀即隔离边界）。
- **事件表**：

| 方向  | 事件名            | 负载                       | 说明                                           |
| ----- | ----------------- | -------------------------- | ---------------------------------------------- |
| C → S | `subscribe`       | `{ deviceIds?, sceneId? }` | 返回值 `{ event:'subscribed', data }` 作为确认 |
| C → S | `unsubscribe`     | `{ deviceIds?, sceneId? }` | 无返回体                                       |
| C → S | `ping`            | —                          | 枚举里有，**服务端未注册处理器**（见 §9）      |
| S → C | `subscribed`      | `{ deviceIds, sceneId }`   | 订阅结果                                       |
| S → C | `telemetry`       | `TelemetryPushPayload`     | 一次可带多个属性点                             |
| S → C | `device:status`   | `DeviceStatusPayload`      | 上下线（`status` 0 离线 / 1 在线）             |
| S → C | `alert:triggered` | `AlertTriggeredPayload`    | 含 `status` 0 触发 / 2 恢复，以及可选三维表现  |
| S → C | `error`           | `{ message }`              | 鉴权失败等，随后断开                           |

- **限额与完成语义**：单次 `subscribe` 的 `deviceIds` 截断到前 200 个；订阅是幂等的 join room，
  没有「订阅完成」回调之外的确认帧（除 `subscribed` 应答）。
- **客户端重连**：`reconnection: true`，退避 1s → 上限 15s；`connect` 成功后 `replaySubscriptions()`
  重放本地记录的 `subscribedDevices` 与 `sceneId`；`connect_error` 时先换令牌，交给 Socket.IO 自己重试，
  **不手动 `connect()`**（避免重复建连）。`close()` 会清空订阅表与所有监听，页面卸载时调用。

## 8. 幂等与副作用（改造前必读）

- `POST scenes/{id}/publish`：**幂等于令牌**——首次发布生成 `publishToken`，之后重新发布保持不变，
  已分享链接不失效（由 e2e 用例钉住）。版本号 `versionNo` 递增，非幂等。
- `PUT scenes/{id}` 全量覆盖（`components`/`layout` 整体替换），`PATCH` 才是局部更新；
  批量保存走 PUT，改名/换封面走 PATCH。
- 删除类接口多为软删除（用户、场景），带引用保护：组件被场景引用时返回 `30003` 拒绝删除。
- 数据库种子 `pnpm db:seed` 幂等，可重复执行（CI 里跑两遍验证）。

## 9. 已知偏差与待确认

| 项                                | 现状与建议                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Swagger 安全方案名                | 已修：注册名改为 `bearer`，与无参 `@ApiBearerAuth()` 生成的引用一致。此前 security 指向不存在的 `access-token`，Swagger UI 点 Authorize 后试调受保护接口不会带 Authorization 头。                                                                                                                                                                       |
| `openapi:check` 未进 CI           | 脚本与反向用例已在本地验证（内容被改 → exit 1）。接入 `quality` job 待批准；接时需放在 build 之后。                                                                                                                                                                                                                                                     |
| 导出入口必须是编译产物            | 已修：`openapi:export` = `nest build && node dist/scripts/export-openapi.js`。ts-node 直跑源码会绕过 Swagger CLI 插件，导出缺校验字段的降级契约（实测 75 个操作里 50 个与线上不一致）。                                                                                                                                                                 |
| 免鉴权端点在契约里不可辨识        | 未给 `@Public` 路由显式声明 `security: []`，见 §3.2。                                                                                                                                                                                                                                                                                                   |
| `RealtimeClientEvent.PING` 无实现 | 枚举声明了 `ping`，`RealtimeGateway` **没有对应的 `@SubscribeMessage`**；客户端若发该事件不会有任何回应。要么补处理器，要么从枚举里删除（不得保留虚标）。                                                                                                                                                                                               |
| CORS 允许头与实际不一致           | `main.ts` 的 `allowedHeaders` 含 `X-Request-Id`（全仓无处发送），却不含链路头 `X-Trace-Id`；跨域部署时客户端无法传入自定义 traceId。建议把 `X-Trace-Id` 加入白名单并移除 `X-Request-Id`。                                                                                                                                                               |
| 部署层的实时/静态路径缺口         | `docker/nginx/nginx.conf`（即 `frontend.Dockerfile` 用的那份）只代理 `/api/` 与 `/ws`：**没有 `/socket.io`、也没有 `/static` 的 location**。按该配置上线时，Socket.IO 握手会落到 SPA fallback（`try_files … /index.html`）、上传的模型 URL 会去 nginx 根目录找文件。`/ws` 注释写的是 Yjs 协同，而后端并无该路径（迭代 2.1 未实现）。归迭代 4.1/6 修正。 |
| OpenAPI 不含 Socket.IO            | 实时通道只在本文 §7 与 `shared-types/dto/realtime.ts`，无机器可读格式。                                                                                                                                                                                                                                                                                 |
| `X-Device-Id` 未出现在参数表      | 由拦截器注入、后端从 header 读取，Swagger 未登记为显式参数。                                                                                                                                                                                                                                                                                            |
| AI 生成端点为 L1 同步             | `tasks/{taskId}` 对 L1 任务直接返回 DONE；异步任务队列未实现，勿按轮询语义消费。                                                                                                                                                                                                                                                                        |
| Ion 链路剩余项                    | 上游那一跃已真跑通（layer.json 200、Redis 缓存 false→true、白名单内 201 / 外 403）。`VITE_CESIUM_TOKEN` 及其回退分支已于 2026-09-28 删除（含 .env.example 与 env.d.ts）。浏览器已真出图（见 §3.5）。仍剩两项：                                                                                                                                          |
|                                   | “长期令牌不下发”现在是无条件的（前端已拿不到任何长期令牌）；                                                                                                                                                                                                                                                                                            |
|                                   | 剩余两项：① 地形与 3D Tiles 还没接 endpoint 分派（本次只改了影像）；② 自建 TMS 影像分支没被任何真实资产跑过（浏览器验证走的是 BING 分支）。                                                                                                                                                                                                             |
