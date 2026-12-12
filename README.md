# 企业级数字孪生低代码平台

融合 **Cesium（宏观 GIS）**、**Three.js（微观精细模型）** 与 **OpenLayers（二维总览）** 的数字孪生可视化低代码平台。通过拖拽编排搭建三维大屏，支持数据源接入、MQTT / Modbus TCP 设备遥测、告警联动、隔离脚本沙箱、Yjs 多人协同编辑与版本发布。

## 技术栈

| 层次       | 选型                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| Monorepo   | pnpm workspace（2 个应用 + 6 个包，Node `>= 20`，pnpm `10.22`）                                           |
| 前端       | Vue 3.4 + TypeScript 5.5 + Vite 5 + TailwindCSS 3 + Pinia + ECharts 5.5                                   |
| 空间渲染   | Cesium 1.121（地形 / 3D Tiles / Ion 短期令牌）+ Three.js 0.168（GLTF/PBR/LOD）+ OpenLayers 10（二维总览） |
| 后端       | NestJS 10 模块化单体（12 个业务模块）+ TypeORM 0.3 + PostgreSQL 15（TimescaleDB）+ Redis 7                |
| 实时与协同 | Socket.IO（遥测 / 状态 / 告警推送，租户隔离）+ Yjs（场景节点属性多人协同与持久化）                        |
| IoT 接入   | MQTT（Mosquitto）+ Modbus TCP 只读驱动（内置本地模拟器）                                                  |
| 安全与认证 | JWT 双 Token（无感续期）+ RBAC 权限守卫 + 隔离 Worker 脚本沙箱                                            |
| 部署       | Docker Compose（开发 / 单实例生产）+ Nginx（支持 TLS、API/WS/静态资源单入口反代）                         |

## 快速开始（本地开发）

> 前置：Node `>= 20`、pnpm、Docker Desktop。以下命令均在仓库根目录执行。

### 1. 准备环境变量与依赖

```bash
cp .env.example .env.dev       # Windows PowerShell: Copy-Item .env.example .env.dev
pnpm install
pnpm build:pkg                 # 产出 @dt/shared-types/dist
```

- 真实密钥仅写本地 `.env.dev`（已列入 `.gitignore`）。`CESIUM_ION_TOKEN` 仅配置在服务端，前端只使用后端签发的单资产短期令牌。
- 若本机 `5432` / `6379` 端口被占用，直接在 `.env.dev` 修改 `POSTGRES_PORT` / `REDIS_PORT`，无需修改 compose 文件。

### 2. 启动本地基础设施

```bash
pnpm infra:up:iot              # PostgreSQL(TimescaleDB) + Redis + MinIO + Mosquitto
# 仅启动数据库与缓存：pnpm infra:up
```

### 3. 初始化数据库与演示数据

```bash
pnpm db:migrate                # 执行全部 TypeORM 迁移（含 biz_scene_collab_doc）
pnpm db:seed                   # 写入演示种子数据（幂等，可重复执行）
```

演示账号：

| 账号        | 密码        | 角色       |
| ----------- | ----------- | ---------- |
| `admin`     | `Admin@123` | 超级管理员 |
| `developer` | `Dev@123`   | 开发者     |
| `viewer`    | `View@123`  | 只读访客   |

### 4. 启动前后端服务

```bash
pnpm dev                       # 前后端并行启动
# 或分终端启动：
pnpm dev:api                   # 后端：http://localhost:3001/api/v1（Swagger: /api/docs）
pnpm dev:web                   # 前端：http://localhost:5173
```

> 可选一键演示脚本：`./demo.sh`（Windows 可用 `demo.bat`），在 PostgreSQL / Redis 就绪后自动串联后端、前端与 IoT 模拟器。

## 核心功能体验路径

登录 `http://localhost:5173`（`admin` / `Admin@123`）后可直接体验：

- **Yjs 多人协同**：打开两个浏览器窗口进入同一场景编辑器，顶部工具栏显示「协同中」与在线成员；两端并发修改同一节点不同属性自动无损合并，`Ctrl+Z` 仅撤销本端修改，只读账号（`viewer`）自动受限。
- **OpenLayers 二维总览**：在编辑器画布右上角或大屏预览页点击「二维总览」，查看同源 POI 并点击一键飞往三维目标点。
- **Modbus TCP / MQTT 遥测**：
  - Modbus 模拟器：`pnpm iot:sim:modbus`（默认监听 `127.0.0.1:5020`，只读寄存器映射见 `scripts/modbus-simulator.mjs`），在「设备管理」配置 `MODBUS_TCP` 设备即可查看实时数据与断线重连。
  - MQTT 模拟器：`pnpm iot:sim`（需先 `pnpm infra:up:iot`）。
- **隔离脚本沙箱**：在事件编排/数据转换脚本中运行正常逻辑，外发网络请求（`fetch` / `WebSocket` 等）将被沙箱阻断。

## 单实例生产部署

单实例生产配置位于 `docker/docker-compose.prod.yml` 与 `.env.prod.example`（包含 Nginx 反向代理 API / `/socket.io` / `/static`、可选 TLS 配置与持久卷），数据库及上传目录备份恢复脚本见 `scripts/prod-backup.mjs` 与 `scripts/prod-restore.mjs`。详细步骤见 [单实例生产交付验收-阶段2.md](.agents/docs/单实例生产交付验收-阶段2.md)。

## 目录结构

```text
.
├── apps/
│   ├── frontend/builder/         Vue 3 低代码编辑器、预览与公开大屏应用
│   └── backend/widget-server/    NestJS 核心服务（auth/user/scene/component/file/data/iot/gateway/cesium-ion/ai 等）
├── packages/
│   ├── shared-types/             前后端共享 DTO、错误码、枚举与实时事件契约
│   ├── rendering-engine/         Cesium + Three.js 双引擎内核与 OpenLayers 二维总览适配层
│   ├── widgets/                  内置低代码组件库与运行时渲染器
│   ├── layout-engine/            2D 布局坐标、吸附与缩放引擎
│   ├── data-processor/           隔离 Worker 脚本沙箱与数据处理
│   └── code-editor/              CodeMirror 6 脚本编辑器封装
├── docker/                       开发/生产 Docker Compose、Dockerfile 与 Nginx 配置
├── scripts/                      Modbus 模拟器、性能压测、生产备份恢复、迁移漂移检查脚本
├── e2e/                          Playwright 端到端测试
└── .agents/docs/                 任务清单、各阶段验收报告、API 协议与 OpenAPI 契约
```

## 常用命令

| 命令                                                         | 说明                                            |
| ------------------------------------------------------------ | ----------------------------------------------- |
| `pnpm dev` / `pnpm dev:api` / `pnpm dev:web`                 | 启动开发服务                                    |
| `pnpm typecheck`                                             | 全仓库 TypeScript 类型检查（含 E2E）            |
| `pnpm test`                                                  | 运行全仓库单元测试                              |
| `pnpm build` / `pnpm build:pkg`                              | 全量构建 / 构建共享契约包                       |
| `pnpm lint` / `pnpm lint:style` / `pnpm lint:spell`          | ESLint / Stylelint / 拼写检查                   |
| `pnpm db:migrate` / `pnpm db:status` / `pnpm db:check-drift` | 数据库迁移、状态查看与实体漂移检查              |
| `pnpm openapi:export` / `pnpm openapi:check`                 | 导出 / 校验 OpenAPI 3.0 契约（不依赖数据库）    |
| `pnpm test:e2e`                                              | 运行 Playwright E2E（前端需启动在 `5199` 端口） |
| `pnpm infra:down`                                            | 停止本地 Docker 基础设施                        |

## 文档索引

- **开发任务与阶段验收**：[TASKS.md](.agents/docs/TASKS.md)（含阶段 0～5 全部实测验收文档）
- **接口协议与契约**：运行期 Swagger `http://localhost:3001/api/docs`、[API接口协议.md](.agents/docs/API接口协议.md)、[openapi.json](.agents/docs/openapi.json)
- **架构与设计**：[核心模块详细设计-编排引擎与DSL.md](.agents/docs/核心模块详细设计-编排引擎与DSL.md)、[文档承诺与实现裁剪对账.md](.agents/docs/文档承诺与实现裁剪对账.md)
