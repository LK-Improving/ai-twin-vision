# 企业级数字孪生低代码平台治理初始化状态

## 发现结果

- 初始化时间：2026-09-18
- 工作区：`D:\Study\重点项目\AI数字孪生可视化大屏`
- Git 状态：`main...origin/main [ahead 3]`；存在大量已修改和未跟踪业务、测试、资源与文档文件，本次不触碰。
- 已识别技术栈：Vue 3.4、Vite 5、TypeScript、TailwindCSS 3、Pinia、Cesium、Three.js、ECharts、NestJS 10、TypeORM、PostgreSQL 15、Redis 7、JWT/RBAC、Socket.IO、Docker Compose、Swagger。
- 待确认技术栈或边界：参考架构文档提到 OpenLayers、Yjs、Caddy、PM2 等，但当前 README/代码主路径未确认其已落地；治理以当前源码为准。

## 五阶段

- [x] 1. 项目发现与初始状态
- [x] 2. AGENTS 与架构 Wiki
- [x] 3. 技术栈规则
- [x] 4. 需求、接口、UI 与实现技能
- [x] 5. 后端交付、产物交接与联调验收

## 生成的文件

| 文件                             | 阶段 | 说明                                     |
| -------------------------------- | ---- | ---------------------------------------- |
| `AGENTS.md`                      | 2    | 根规则与条件路由                         |
| `.agents/repowiki.md`            | 2    | 前端、后端、共享包、渲染与基础设施索引   |
| `.agents/rules/*.mdc`            | 3/5  | Vue、NestJS、渲染、API、交接规则         |
| `.agents/skills/*/SKILL.md`      | 4/5  | 需求、契约、UI、页面、后端交付、验收流程 |
| `.agents/Documents/**/README.md` | 5    | 需求、接口、UI、联调验收产物目录         |
| `.agents/governance-state.md`    | 1    | 初始化证据与待确认边界                   |

## 合并与待确认事项

- 原工作区无根 `AGENTS.md` 或 `.agents/`；无需合并既有治理文件。
- NestJS 没有专用参考模板，本次按已读取的后端分层原则和项目实际 Module/Controller/Service/TypeORM 结构生成专用规则。
- 当前未提交业务改动包含删除和大量新增；治理文件不对这些变更做判断。
