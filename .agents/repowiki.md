# 企业级数字孪生低代码平台架构 Wiki

## 1. 项目定位与运行时

这是一个以 Vue 编辑器和 NestJS 服务为核心的数字孪生低代码平台：用户编排场景、组件和数据源，使用 Cesium 宏观 GIS 与 Three.js 微观模型双引擎渲染，并接入设备遥测、告警、文件上传和场景发布。pnpm workspace 管理应用与共享包，Docker Compose 提供 PostgreSQL、Redis、MinIO/MQTT 等本地基础设施。

## 2. 源码分层

```text
apps/frontend/builder (Vue 页面、路由、Pinia、Axios、Socket.IO)
  ├─ packages/widgets (低代码组件与 WidgetRenderer)
  ├─ packages/rendering-engine (Cesium + Three.js + 坐标/相机/拾取/LOD)
  └─ packages/shared-types (ApiResponse、DTO、错误码、枚举)
        ↑ apps/backend/widget-server (NestJS Controller → Service → TypeORM/Redis/外部设备)
            ├─ common guards/interceptors/filters
            ├─ modules/auth,user,scene,component,file,data,iot,log,health,ai
            └─ database/sql、entities、migration/seed

docker/ → PostgreSQL、Redis、MinIO、MQTT/Nginx 等本地运行边界
```

前端通过 `/api/v1` 调用后端，Axios 拦截器负责令牌、续期、统一响应解包；Socket.IO 负责设备遥测、状态和告警事件。

## 3. 模块、页面与路由

| 模块或路径 | 文件/目录                                                              | 职责                                                       |
| ---------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| 前端入口   | `apps/frontend/builder/src/main.ts`                                    | Vue、Pinia、路由和请求适配器装配                           |
| 页面       | `apps/frontend/builder/src/views/`                                     | 登录、场景、编辑器、组件、资产、数据、系统、发布大屏       |
| 前端服务   | `apps/frontend/builder/src/services/api/`, `request.ts`, `realtime.ts` | REST、鉴权续期、上传和 Socket.IO                           |
| 共享契约   | `packages/shared-types/src/`                                           | 统一响应、DTO、错误码、业务枚举和实时 payload              |
| 渲染内核   | `packages/rendering-engine/src/`                                       | Cesium/Three 引擎、坐标转换、相机同步、拾取、LOD、资源释放 |
| 组件库     | `packages/widgets/src/`                                                | ECharts、UI 组件、注册表、运行时渲染                       |
| 后端入口   | `apps/backend/widget-server/src/main.ts`                               | Helmet、压缩、CORS、静态资源、`/api/v1`、Swagger           |
| 后端模块   | `apps/backend/widget-server/src/modules/`                              | 鉴权、用户、场景、组件、文件、数据、IoT、日志、AI 等业务   |

## 4. 数据、接口与鉴权

后端统一返回 `{ code, message, data, timestamp, traceId }`，前端成功响应解包 `data`。JWT access/refresh 由全局 Guard 和 Axios 单例续期；RBAC 通过权限 Guard 控制。TypeORM 访问 PostgreSQL，Redis 保存缓存/会话类能力，文件服务将模型/贴图/切片落到本地上传目录并以 `/static` 暴露。Swagger 地址为 `/api/docs`；业务 URI 前缀为 `/api/v1`。

## 5. 异步、流式与第三方边界

Socket.IO 连接承载设备遥测、状态、告警和场景订阅，前端在重连后重放订阅并续期令牌。IoT 侧可接 MQTT/设备驱动；文件上传支持分片/秒传语义。Cesium、Three.js、ECharts、MinIO/S3 预留和 AI 服务都属于外部或高资源边界，必须在 service/engine/adapter 层隔离。

## 6. 开发约定与风险

- Controller 负责 HTTP/DTO/授权选择，Service 负责业务编排，Entity/Repository/TypeORM 负责持久化；不要在 Controller 写 SQL 或复杂业务。
- 页面不重复实现请求、续期或 Socket.IO 协议；共享类型变更需同时检查前后端。
- 三维对象、纹理、事件监听和 WebGL 资源必须在销毁时释放，坐标/相机同步需保持 Cesium 与 Three 的约定。
- 最小验证：前端 `pnpm --filter @dt/builder typecheck`，后端 `pnpm --filter @dt/widget-server typecheck`，跨包 `pnpm typecheck`。
- 待确认：架构文档描述的部分未落地服务不视为当前事实。
