# 企业级数字孪生低代码平台项目代理规则

## 项目事实

- 技术栈：pnpm Monorepo；Vue 3.4 + TypeScript + Vite 5 + TailwindCSS 3 + Pinia；Cesium 1.121 + Three.js 0.168 + ECharts；NestJS 10 + TypeORM + PostgreSQL 15 + Redis 7；Socket.IO；Docker Compose。
- 入口与主要目录：前端入口 `apps/frontend/builder/src/main.ts`，页面在 `apps/frontend/builder/src/views/`，请求/实时通道在 `apps/frontend/builder/src/services/`；后端入口 `apps/backend/widget-server/src/main.ts`，模块在 `apps/backend/widget-server/src/modules/`；共享 DTO/错误码在 `packages/shared-types/src/`，渲染内核在 `packages/rendering-engine/src/`，组件库在 `packages/widgets/src/`。
- API 与文档来源：NestJS Swagger，开发地址 `http://localhost:3000/api/docs`，实际业务前缀为 `/api/v1`；共享类型和 DTO 是前后端契约补充来源；实时通道使用 Socket.IO，静态资源使用 `/static`。

## 最小上下文

- 先读取目标文件、直接调用处、关联样式/测试与最近项目规则。
- 跨模块、路由、接口、数据库、三维渲染或实时通道变更前读取 `.agents/repowiki.md`。
- 保留工作区已有未提交改动；仅修改当前任务所需的文件。
- 不把 `.env.dev`、数据库密码、JWT secret、云服务 token 或生产连接串写入治理产物。

## 规则与技能路由

- 修改 `apps/frontend/builder/src/` 下的 Vue 页面、组件、路由、Pinia、样式或前端请求，`apps/frontend/builder/vite.config.ts`，或 `packages/widgets/src/` 下的组件：读取 `.agents/rules/vue-frontend.mdc`。
- 修改 NestJS 入口、Module、Controller、Guard、DTO、Service、Entity、数据库或基础设施：读取 `.agents/rules/nestjs-backend.mdc`。
- 修改 Cesium/Three.js 双引擎、坐标转换、拾取、LOD 或 WebGL 资源释放：读取 `.agents/rules/rendering-engine.mdc`。
- 修改 REST、Swagger、JWT、上传、Socket.IO 或统一响应：读取 `.agents/rules/api-contract.mdc`。
- 涉及需求、接口、UI、前后端与验收交接：读取 `.agents/rules/artifact-handoff.mdc`。
- 查看或推进后续开发计划、阶段任务与验收项：读取 `.agents/docs/TASKS.md`。
- PRD/需求触发条件：使用 `.agents/skills/prd-to-design/SKILL.md`。
- 接口文档触发条件：使用 `.agents/skills/api-docs-to-contract/SKILL.md`。
- UI/原型触发条件：使用 `.agents/skills/prototype-to-ui/SKILL.md`。
- Vue 页面实现触发条件：使用 `.agents/skills/vue-page-implementation/SKILL.md`。
- 后端、数据库、鉴权或实时接口交付触发条件：使用 `.agents/skills/api-backend-delivery/SKILL.md`。
- 跨端联调和验收触发条件：使用 `.agents/skills/integration-acceptance/SKILL.md`。

## 交付与验证

- 前端应用改动至少运行 `pnpm --filter @dt/builder typecheck`；组件库改动至少运行 `pnpm --filter @dt/widgets typecheck`；后端改动至少运行 `pnpm --filter @dt/widget-server typecheck`；共享包或跨端改动运行 `pnpm typecheck`。
- API/数据库/鉴权/实时改动补充对应 Jest、接口或 Socket.IO 验证；渲染内核改动检查资源释放、坐标对齐、拾取和性能退化。
- 只报告实际执行过的命令；审查差异时区分本次修改与已有改动。
