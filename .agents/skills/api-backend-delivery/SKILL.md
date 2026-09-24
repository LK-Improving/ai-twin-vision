---
name: api-backend-delivery
description: 依据数字孪生契约交付NestJS API、数据库、鉴权、文件、IoT和Socket.IO能力。
---

# 后端交付

先读取需求、接口契约、共享类型和 `.agents/repowiki.md`。按 Module → Controller/DTO → Service → TypeORM/Redis/外部适配分层，实现统一响应、Guard/权限、异常、上传安全、数据库迁移/seed 和实时事件；同步 Swagger、前端调用方和验收项。验证至少执行后端 typecheck，必要时执行 Jest、迁移或接口检查。
