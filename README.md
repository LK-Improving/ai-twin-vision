# 企业级数字孪生低代码平台

Cesium（宏观 GIS）+ Three.js（微观精细模型）双引擎融合的数字孪生可视化低代码平台。
通过拖拽编排即可搭建三维大屏，支持数据源接入、IoT 设备绑定、事件编排与版本发布。

## 技术栈

| 层次     | 选型                                                             |
| -------- | ---------------------------------------------------------------- |
| 包管理   | pnpm workspace（Monorepo：2 个应用 + 6 个包）                    |
| 前端     | Vue 3.4 + TypeScript 5.5 + Vite 5 + TailwindCSS 3 + Pinia        |
| 三维引擎 | Cesium 1.121（GIS/3D Tiles）+ Three.js 0.168（GLTF/PBR/特效）    |
| 图表     | ECharts 5.5                                                      |
| 后端     | NestJS 10 + TypeORM 0.3 + PostgreSQL 15（TimescaleDB）+ Redis 7  |
| 实时     | Socket.IO（设备遥测/上下线/告警推送，房间按租户隔离）            |
| IoT      | MQTT 客户端（Broker = Mosquitto，驱动层预留其他协议）            |
| 认证     | JWT 双 Token（access 15min / refresh 7d）+ RBAC                  |
| 文件存储 | 本地磁盘为默认驱动；MinIO 已进编排但应用侧 `s3` 驱动**尚未接线** |
| 部署     | Docker Compose（开发）+ Nginx（镜像内反代配置）                  |

> 基准文档里的 **OpenLayers（2D 地图）、Caddy、PM2、Yjs 协同编辑、WebAssembly** 当前未落地
> （OpenLayers 与 Yjs 已于 2026-09-23 拍板要补做）；**Cesium Ion** 已做到“服务端保管 + 只发短期 endpoint”
> 并真跑上游通过（2026-09-28），但仍没有独立服务，且地形/3D Tiles 的 Ion 入口待接。每一项的「承诺 → 现实 → 决定」
> 逐条列在 [文档承诺与实现裁剪对账](.agents/Documents/需求分析/文档承诺与实现裁剪对账.md)，
> 另可参考 [核心模块详细设计（含 DSL）](.agents/Documents/需求分析/核心模块详细设计-编排引擎与DSL.md)，不允许双态漂移。

## 目录结构

```
.
├── packages/
│   ├── shared-types/        前后端共享契约（ApiResponse / DTO / 错误码 / 枚举）；唯一真构建（tsc → dist）
│   ├── rendering-engine/    双引擎渲染内核（TwinViewer / 坐标转换 / LOD / 拾取 / 性能监控）
│   ├── widgets/             低代码组件库（17 个内置组件 + WidgetRenderer + 注册表）
│   ├── layout-engine/       布局中台：坐标换算/吸附/八向缩放（core 纯函数 + Vue 适配层）
│   ├── data-processor/      数据中台：脚本沙箱（协议/守卫/Worker/能力分发/门面）
│   └── code-editor/         CodeMirror 6 封装的脚本编辑器
├── apps/
│   ├── frontend/builder/    Vue3 编辑器应用（登录 / 场景 / 组件 / 资产 / 数据 / 系统 / 预览 / 大屏）
│   └── backend/widget-server/  NestJS 单网关服务（12 个模块）
├── e2e/                     Playwright 端到端用例（16 条 / 5 文件）
├── docker/                  开发编排（Postgres + Redis + MinIO；Mosquitto 属 iot profile）
│                            与 backend.Dockerfile / frontend.Dockerfile / nginx.conf / iot-simulator.mjs
├── scripts/                 体积棘轮、迁移漂移检查、一次性模型/场景生成脚本
├── .agents/Documents/       文档产物（需求分析 / 接口设计 / UI设计 / 联调验收）
└── docs/                    基准架构文档与迭代清单
```

> 五个中台/引擎包的 `main` 都指向 `src/index.ts`（**源码直连**，`build` 是 echo 占位），
> 只有 `shared-types` 产出 `dist`。与基准文档 4.2「多个**独立发布**的 NPM 包」仍有距离，见对账表 D-04。

## 服务拓扑

**当前形态：一个后端进程（`widget-server`）承载全部业务，模块化单体 + 演进式拆分。**

- 12 个 NestJS 模块 / 17 个 Controller 同进程部署：`auth`、`user`、`scene`（含 `public/screens`）、
  `component`（含 `templates`）、`file`（含 `model-assets`）、`data`（含 `data-mappings`）、
  `iot`（含 `alert-rules`）、`gateway`（Socket.IO）、`log`、`health`、`ai`、`cesium-ion`。
- 前端只有一个应用 `@dt/builder`，编辑/预览/发布大屏是同一应用的不同路由，**没有独立的 viewer 服务**。
- 基础设施三件套 + 可选 Broker：TimescaleDB、Redis、MinIO、Mosquitto（`iot` profile）。
- 拆分的先决条件已备好（按模块边界写、全局前缀与版本控制统一、契约集中在 `shared-types`），
  但**未拆**：没有服务注册、没有跨进程 RPC、没有按服务独立部署清单。

基准文档 6.2 与 7.3.5 描述的是 `builder-server` / `cesium-ion-server` / `widgets-server` / `y-websocket-base-server`
**四个微服务**。本仓库与之的对应关系：

| 文档里的服务                  | 本仓库现实                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `apps/backend/builder-server` | `apps/backend/widget-server`（命名以代码为准，文档侧待改，见 D-01/D-02）                                                          |
| `widgets-server`              | `widget-server` 内的 `component` / `file` 模块                                                                                    |
| `cesium-ion-server`           | **该服务不存在**：前端影像的 Ion 通道已接（`IonImageryProvider.fromAssetId`），但后端无 token 代理，token 直接进浏览器（见 D-14） |
| `y-websocket-base-server`     | **未实现**（无 yjs 依赖；nginx 的 `/ws` 注释是虚标）                                                                              |

## 快速开始

> 前置：Node `>= 20`（`packageManager` 钉 pnpm 10.22）、Docker。以下命令都在仓库根执行。

### 1. 准备环境变量

```bash
cp .env.example .env.dev     # .env.dev 已列入 .gitignore，不会入库
```

- **只有 `.env.example` 入库**，且只放占位符；真实密钥（JWT secret、数据库口令、第三方 Key）
  一律只写本地 `.env.dev`（迭代 8.3）。
- L3 第三方生成服务（Tripo3D 文本生 3D、高斯泼溅、高德地球、LLM 规划器）**要演示才填**：
  URL 与 Key 同时非空才启用，否则自动降级为程序化生成，不报错。
- Cesium Ion：`CESIUM_ION_TOKEN` **只填在服务端 env**（留空则 ION 图层不加载，不报错）。
  前端只拿后端签发的单资产短期 endpoint；原来的 `VITE_CESIUM_TOKEN` 已删除（它会把长期令牌
  泄进前端产物），渲染层拿不到 endpoint 就跳过该图层并告警。
- **端口冲突时的约定：改 env，不改 compose**（迭代 8.4）。`docker compose --env-file .env.dev`
  与后端读的是同一份 env，所以宿主端口映射与连接配置会同步错位。本机 5432/6379 被占用时的写法：

```bash
POSTGRES_PORT=5433   # 原生 PostgreSQL 服务占了 5432
REDIS_PORT=6380      # 已有 local-redis 容器占了 6379
```

### 2. 起基础设施

```bash
pnpm infra:up        # PostgreSQL(TimescaleDB) + Redis + MinIO
pnpm infra:up:iot    # 上面三个 + Mosquitto（做 IoT 遥测演示才需要）
```

`MQTT_INGEST_ENABLED=true` 时后端会去连 Broker；没有 Broker 不阻塞启动，但设备遥测链路是死的。

### 3. 安装依赖

```bash
pnpm install
pnpm build:pkg                # 先产出 shared-types/dist：包的 main 指向它，缺了会 TS2307
```

### 4. 初始化数据库

结构演进以 **migration 为唯一通道**（迭代 8.2），`01_schema.sql` 是已冻结的基线快照：

```bash
pnpm db:migrate               # 建表/升级（写入 sys_migrations 版本记录，可 revert）
pnpm db:seed                  # 演示数据（幂等，可重复执行）
pnpm db:status                # 查看已应用/待应用迁移
pnpm db:check-drift           # 改了 entity 忘加 migration 时会拦下（净变更为 0 才通过）
```

> 用 `pnpm infra:up` 拉起时，**空卷**首次启动会自己执行 `docker-entrypoint-initdb.d` 里的基线 SQL；
> 该路径不会写 `sys_migrations` 版本记录，所以起服后仍要跑一次 `pnpm db:migrate` 补登版本
> （幂等，不覆盖已有数据）。之后新增结构变更一律靠 `pnpm db:migrate`。
> `pnpm --filter @dt/widget-server schema:init` 仅用于「不用 docker initdb 的空库」一次性引导，不作为升级路径。

演示账号：

| 账号      | 密码      | 角色       |
| --------- | --------- | ---------- |
| admin     | Admin@123 | 超级管理员 |
| developer | Dev@123   | 开发者     |
| viewer    | View@123  | 访客       |

### 5. 启动开发服务

```bash
pnpm dev                      # 前后端并行
# 或分别启动
pnpm dev:api                  # http://localhost:3001/api/v1（接口文档 /api/docs）
pnpm dev:web                  # http://localhost:5173
```

### 6. 一条命令跑通演示链路（可选）

`./demo.sh`（Windows 用 `demo.bat`）按「起 Mosquitto → 构建契约 → 起后端 → 等健康检查 → 起前端 →
起 IoT 模拟器」串好，Ctrl-C 统一清理子进程。它**不负责**启停 PostgreSQL/Redis（假定本机已就绪），
数据库需已完成第 4 步。

## 常用命令

| 命令                                         | 说明                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`                             | 全量 TypeScript 类型检查                                                                           |
| `pnpm lint` / `pnpm lint:fix`                | 逐个子项目 + 根级配置 ESLint 检查 / 修复                                                           |
| `pnpm lint:style`                            | Stylelint：只管 CSS 语义问题，格式归 Prettier                                                      |
| `pnpm lint:spell`                            | cspell 拼写检查（代码与配置；中文文档正文不纳入）                                                  |
| `pnpm format`                                | Prettier 格式化                                                                                    |
| `pnpm build`                                 | 全量构建                                                                                           |
| `pnpm test`                                  | 跑全部单测（当前 149 个用例；`widgets` 无 `test` 脚本、`code-editor` 靠 `--passWithNoTests` 空跑） |
| `pnpm test:e2e`                              | Playwright 端到端冒烟（需先起服务，见下节）                                                        |
| `pnpm iot:sim`                               | IoT 设备模拟器：持续上报 TRANS-001 遥测（需先 `infra:up:iot`）                                     |
| `pnpm openapi:export` / `pnpm openapi:check` | 导出 / 校验入库的 OpenAPI 契约（不连数据库，见「接口文档」）                                       |
| `pnpm infra:down`                            | 停止基础设施                                                                                       |
| `node scripts/ci-size-report.mjs --update`   | 用当前实测值刷新前端产物体积预算                                                                   |

## CI 流水线

定义在 `.github/workflows/ci.yml`，与本地可跑的命令完全一致，不把只有 CI 能跑的黑盒当门禁：

| Job         | 时机      | 内容                                                                                                                                                                                                                                                                |
| ----------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quality`   | PR / main | `pnpm install --frozen-lockfile` → `pnpm build:pkg`（先产 shared-types/dist，否则 typecheck 直接 TS2307）→ `pnpm typecheck` → `pnpm lint`（error 即失败）→ `pnpm lint:style` → `pnpm lint:spell` → `pnpm -r test` → `pnpm -r build` → 产物体积棘轮 → 上传 dist 产物 |
| `api-smoke` | main      | 起 Postgres(TimescaleDB) + Redis 服务，`cp .env.example .env.dev` → 构建后端 → `schema:init` → 启服务并断言 `/health` 与 `/auth/login` 拿到 accessToken                                                                                                             |
| `migration` | PR        | 空库 `db:migrate` → 断言版本记录与表数 → `db:seed` 跑两遍验幂等 → `pnpm db:check-drift`（entity 改了忘加迁移则失败）                                                                                                                                                |
| `e2e`       | PR / main | 起后端与前端（5199 + `--strictPort`）→ `pnpm test:e2e` 跑 16 条用例（编辑器冒烟 / 沙箱浏览器内回归 / 发布与公开访问 / 事件绑定）；失败时上传报告与现场截图                                                                                                          |
| `docker`    | main      | 两个 Dockerfile 各自 build；仅当配了 registry 变量与凭据才登录并推送                                                                                                                                                                                                |

尚未接入的门禁（已具备能力，等批下来）：`pnpm openapi:check`（契约过期则红，必须放在 build 之后）。

本地等价校验（CI 红之前先自己跑一遍）：

```bash
pnpm install --frozen-lockfile && pnpm build:pkg && pnpm typecheck && pnpm lint && pnpm lint:style && pnpm lint:spell
pnpm -r test && pnpm -r build
node scripts/ci-size-report.mjs --budget scripts/size-budget.json
```

需要配置的仓库变量/凭据（都不配也能跑，仅不推镜像）：

- Variable `DOCKER_REGISTRY`；Secret `DOCKER_USERNAME` / `DOCKER_PASSWORD`
- 体积预算：`scripts/size-budget.json`（含 10% 余量）；确实要涨时跑 `--update` 并在 PR 里说明

## 端到端测试（Playwright）

单测能证明纯逻辑正确，但看不到“路由守卫、真实登录、Pinia store 与 DOM 事件接线”这类集成问题，
所以 e2e 只补这一层（`e2e/`，不抢单测的活）。它**不**自动拉起服务（后端要连数据库/Redis），本地跑法：

```bash
pnpm infra:up:iot            # Postgres / Redis / MinIO / Mosquitto
pnpm dev:api                 # 后端 :3001（需已 db:migrate + db:seed）
# 前端固定用 5199 与专用端口，不与开发者自己的 5173/5174 抢
pnpm --filter @dt/builder exec vite --port 5199 --strictPort
pnpm test:e2e                # 另开一个终端；E2E_BASE_URL 可覆盖默认 http://localhost:5199
```

说明：

- 登录夹具走真实表单（`e2e/auth.setup.ts`），凭据默认 `admin / Admin@123`（可用 `E2E_USERNAME`/`E2E_PASSWORD` 覆盖），
  会话写入 `e2e/.auth/`（已 gitignore，内含 token，不得入库）。
- `workers: 1` 且禁并发：用例共享同一套种子数据与历史栈，并行会互相踩。
- **Playwright 版本被钉在 1.47.2**（不是越新越好）：仓库声明支持 `node >= 20.0.0`，而新版 Playwright
  加载 `.ts` 配置依赖更新 Node 的原生类型剥离，在 20.0.0 上直接报 `Cannot use import statement outside a module`。
  升级 Playwright 前请先提升本仓的 Node 基线。

已覆盖（16 条，按文件）：`auth.setup` 登录夹具、`editor-smoke`（3）、`sandbox-runtime`（真浏览器 + 真 Worker 的隔离与超时、能力闭环 7）、`publish-screen`（发布→无登录态公开访问、令牌不变、无效令牌失败态 4）、`event-binding`（绑定写进 DSL 后预览真执行 1）。

仍未覆盖（不假称）：

- **用户能不能真的点到节点**：事件绑定用例用 `dispatchEvent('click')` 而非真实 `click()`
  （echarts 的 canvas 占满整个 node，Playwright 命中检查会重试到超时），所以图层叠放顺序这个体验问题未被验证；
- 事件编排面板的四层自定义下拉 UI 流程（flake 成本高，与要证明的边界无关）；
- `editor-smoke` 里「撤销后再添加」一条曾在 CI 上超时（run 35524828433）：拆链 + 失败现场进日志后本地全绿，
  但 artifact 下载失败拿不到 trace，**根因未定**（见迭代清单 5.1e）。

## 架构要点

### 双引擎融合

Three.js 使用以 `threejs.anchor`（经纬高）为原点的 ENU 局部坐标系。
每帧由 `CameraSync` 把 Cesium 相机**映射**到 Three 相机：位置走 ENU 逆矩阵、方向与 up 只走 3x3 旋转后
`lookAt`，再取 `PerspectiveFrustum` 的 `fov/aspect/near/far` 重算投影矩阵（不是把两个矩阵直接共用）。
Three 渲染器 `alpha: true` 且 `pointer-events: none`，所有指针事件落在容器上，
拾取由统一 `Picker` 处理：**Three raycaster 优先，未命中才回退 Cesium `scene.pick`**。
渲染循环是 TwinViewer 自己的 `requestAnimationFrame`，LOD 每 200ms、相机事件每 100ms 分频调度。
细节见[核心模块详细设计](.agents/Documents/需求分析/核心模块详细设计-编排引擎与DSL.md)。

### 统一响应契约

所有接口返回 `{ code, message, data, timestamp, traceId }`，
前端 axios 拦截器已解包，业务层直接拿到 `data`。
业务错误码分段：通用 1xxxx / 场景 2xxxx / 组件与模板 3xxxx / 对话式生成 31xxx / 数据与设备 4xxxx / 文件与系统 5xxxx。

### 无感续期

access token 过期返回 401 时，前端用单例 refreshing Promise + 等待队列
调用 `/auth/refresh` 并重放原请求；刷新失败才清空登录态跳登录页。

### 文件上传

小文件直传；大于 10MB 自动分片（默认 5MB/片），支持断点续传；
md5 命中即秒传。扩展名走白名单，路径做穿越校验，大小上限 500MB。

## 阶段路线

以仓库实际能力为准写（不拿承诺当完成）：

- **已完成**：工程底座与共享契约；后端核心（认证双 Token/RBAC、场景 CRUD+版本发布与回滚+克隆、
  组件与模板、文件与分片上传、数据源与代理查询、设备/遥测/降采样、告警规则与摄取时评估、
  操作日志、健康检查）；Socket.IO 实时推送与 MQTT 摄取；前端编辑器（三栏编排、属性/数据/事件/样式
  面板、撤销重做）、运行时预览、大屏发布与公开访问（令牌 + 只读 WS 票据）、脚本沙箱（Worker + 能力白名单）；
  CI（质量/冒烟/迁移/端到端/镜像）。
- **进行中 / 未开始**：
  - 协议栈：只有 **MQTT** 一个驱动（`drivers/` 下无 OPC-UA/Modbus）；
  - 性能：视锥剔除、Web Workers 并行、内存泄漏回归未做基线（迭代 3）；
  - 协同编辑（Yjs）、OpenLayers 2D：**2026-09-23 已拍板均要补做**（迭代 2.1/2.3），当前仍未实现；
    Cesium Ion 已做到“长期令牌不下发”并**真跑上游通过**（`POST /cesium-ion/asset-token`，
    Redis 缓存；回传的短期 endpoint 取 `layer.json` 实测 200；无登录态大屏已**真出图**——
    Bing 元数据与 4 张瓦片全 2xx、截图里地球影像清晰可见），`VITE_CESIUM_TOKEN` 已删除；
    本项仍剩两项：把地形/3D Tiles 也接上同一套 endpoint 分派；给自建 TMS 影像分支找一次
    真实资产覆盖（当前账号的 imagery 资产全是 BING，那条分支还没端到端跑过）；
  - 多租户配额计费、模板市场化运营、自定义组件 `sourceCode` 执行入口（字段已存但无入口，
    开放时必须复用现成沙箱）。

## 接口文档

| 入口                                                       | 说明                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `http://localhost:3001/api/docs`                           | 运行期 Swagger UI（端口取 `API_PORT`，与后端同进一个进程；`ENABLE_SWAGGER=false` 可关） |
| [`openapi.json`](.agents/Documents/接口设计/openapi.json)  | 入库的 OpenAPI 3.0 契约（当前 54 条路径 / 77 个操作），**生成物，勿手改**               |
| [`API接口协议`](.agents/Documents/接口设计/API接口协议.md) | 统一响应、双 Token 与无感续期、错误码→HTTP 回落、分片上传、Socket.IO 事件与重连语义     |

```bash
pnpm openapi:export   # 改了 Controller/DTO 后重新导出（内部会先 nest build）
pnpm openapi:check    # 契约与代码不一致则 exit 1（可当门禁）
```

导出跑在 NestJS 的 `preview` 模式（不实例化 Provider），所以**不依赖 PostgreSQL/Redis/MQTT**；
但它**必须先编译**：`nest-cli.json` 里的 `@nestjs/swagger` CLI 插件（`classValidatorShim`、
`introspectComments`）在 build 阶段才把 `minLength`/`pattern` 等约束注进元数据，
用 ts-node 直跑源码会导出一份缺校验字段的降级契约（已实测并踩过）。
文档定义（标题、版本、Bearer 方案）与运行期共用 `src/config/swagger.ts` 一处登记，
避开“线上 Swagger 说 A、仓库里的 openapi.json 说 B”。本次已用运行中的 `/api/docs-json`
逐操作比对，与入库文件完全一致。该 JSON 已进 `.prettierignore`：
Prettier 会折叠短数组/对象，重排后 `openapi:check` 会常红。
