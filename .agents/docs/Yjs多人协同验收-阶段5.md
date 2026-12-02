# 阶段 5（切片三）：Yjs 场景节点属性多人协同验收

> 验收日期：2026-12-02。对应任务：`TASKS.md` 阶段 5 — Yjs 多人协同首个切片（两个客户端实时编辑一个场景节点属性；暂不含完整场景结构协同、节点增删与事件编排全量 CRDT 化）。

## 1. 本轮交付范围

1. **共享实时契约（`@dt/shared-types`）**
   - [realtime.ts](../../packages/shared-types/src/dto/realtime.ts)
     - 复用现有 Socket.IO `/socket.io` 通道，新增客户端事件 `collab:join`、`collab:leave`、`collab:update`、`collab:awareness` 与服务端事件 `collab:sync`、`collab:update`、`collab:members`、`collab:error`。
     - 定义 `CollabMember`、`CollabSyncPayload`、`CollabUpdateClientPayload`、`CollabUpdateServerPayload`、`CollabMembersPayload`、`CollabErrorPayload` 及结构化错误码 `CollabErrorCode`。
2. **后端协同服务、权限校验、持久化与重启恢复（`@dt/widget-server`）**
   - [entities.ts](../../apps/backend/widget-server/src/modules/scene/entities.ts) 与迁移 [1789000120000-AddSceneCollabDoc.ts](../../apps/backend/widget-server/src/database/migrations/1789000120000-AddSceneCollabDoc.ts)
     - 新增 `SceneCollabDocEntity`（表 `biz_scene_collab_doc`），以 `bytea` 持久化合并压缩后的 `Y.encodeStateAsUpdate(doc)` 快照及递增版本号 `version`。
   - [collab.service.ts](../../apps/backend/widget-server/src/modules/gateway/collab.service.ts)
     - 按 `t:{tenantId}:collab:{sceneId}` 租户隔离维护内存 `Y.Doc` 与在线成员，并对并发首次加载做 Promise 去重。
     - **权限与安全防线**：拒绝大屏只读票据（`FORBIDDEN`）、拒绝跨租户/不存在场景（`SCENE_NOT_FOUND`）、通过 `AuthzService` 校验 `SUPER_ADMIN` / `scene:view` / `scene:edit`（无查看权限返回 `PERMISSION_DENIED`，无编辑权限置为 `canEdit=false` 并在写入时返回 `READ_ONLY`），并对单包体积（256 KB 上限）与合法 Yjs 二进制解码做拦截（`PAYLOAD_TOO_LARGE` / `INVALID_UPDATE`）。
     - **持久化与重启恢复**：每次合法更新调度 500ms 防抖落盘，房间最后一人离开与进程 `onModuleDestroy` 时强制刷盘并释放内存 `Y.Doc`；服务端重启后首次加入房间时自动从 `biz_scene_collab_doc` 重建 `Y.Doc`。
   - [realtime.gateway.ts](../../apps/backend/widget-server/src/modules/gateway/realtime.gateway.ts) 与 [gateway.module.ts](../../apps/backend/widget-server/src/modules/gateway/gateway.module.ts)
     - 接入 `collab:join` / `collab:leave` / `collab:update` / `collab:awareness` 与 `handleDisconnect` 清理广播。
3. **前端 Yjs 协同客户端、本地撤销语义与编辑器集成（`@dt/builder`）**
   - [realtime.ts](../../apps/frontend/builder/src/services/realtime.ts)
     - 在既有 `RealtimeClient` 单例上扩展 `joinCollab` / `leaveCollab` / `sendCollabUpdate` / `sendCollabAwareness` 及事件监听，断线重连后在 `replaySubscriptions()` 自动重放 `collab:join`。
   - [collab.ts](../../apps/frontend/builder/src/services/collab.ts)
     - `SceneCollabSession` 采用单层根 `Y.Map<unknown>('nodeProps')` + 复合键 `${kind}:${nodeId}::${fieldPath}`，避免离线状态下并发首次编辑同一节点时创建多个子 `Y.Map` 引发 LWW 覆盖丢字段；嵌套对象补丁按点路径展平并防御原型污染（拒绝 `__proto__` / `constructor` / `prototype`）。
     - 使用 `Y.UndoManager(nodeProps, { trackedOrigins: new Set(['collab:local']) })` 严格隔离本地撤销栈；首次修改某属性前在非追踪 `collab:seed` 事务中记录旧值基线，保证本地 `Ctrl+Z` 仅撤销本端修改并准确还原旧值，绝不误撤远端协作者的变更，同时将撤销结果同步广播给远端。
     - 断线期间允许继续编辑本地 `Y.Doc`，重连收到 `collab:sync` 后通过 `Y.encodeStateVectorFromUpdate` 计算双向增量并精准回推未同步离线更新。
   - [editor.ts](../../apps/frontend/builder/src/stores/editor.ts)、[EditorView.vue](../../apps/frontend/builder/src/views/editor/EditorView.vue) 与 [EditorHeader.vue](../../apps/frontend/builder/src/views/editor/components/EditorHeader.vue)
     - 编辑器加载场景后自动启动协同会话，切换场景或卸载时销毁释放；`updateNode`、`updateComponent`、`commitDrag`、`toggleNodeVisible`、`lockNode`、`undo`、`redo` 与 `selectNodes` 已接入协同与只读保护。
     - 顶部工具栏替换原静态协作者占位为真实连接状态徽标（协同中/协同只读/协同重连中/协同不可用）与实时在线成员头像及选中节点提示。

## 2. 实际执行的验证记录

| 验证项                        | 命令                                                                       | 结果                                                                          |
| ----------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 共享类型构建                  | `pnpm --filter @dt/shared-types build`                                     | 通过                                                                          |
| 后端全量单测（CR 修复复测）   | `pnpm --filter @dt/widget-server test`                                     | 通过（11 suites / 106 tests passed，含 `collab.service.spec.ts` 3 条）        |
| 前端全量单测（CR 修复复测）   | `pnpm --filter @dt/builder test`                                           | 通过（3 suites / 20 tests passed，含 `collab.spec.ts` 6 条）                  |
| 全仓库类型检查（CR 修复复测） | `pnpm typecheck`                                                           | 通过（全部 8 个工作区包 + `tsconfig.e2e.json`）                               |
| 前后端生产构建（CR 修复复测） | `pnpm --filter @dt/builder build && pnpm --filter @dt/widget-server build` | 通过（`@dt/builder` Vite 生产构建与 `@dt/widget-server` `nest build` 零错误） |

### 独立 CR 复核与修复摘要（2026-12-02）

经独立只读审查 Agent 复核并由主 Agent 核实后，已修复全部 10 项真实缺陷与 3 项可优化项并补齐回归测试：

1. **整包表单字段级 diff 与键删除（高）**：`SceneCollabSession.applyLocalPatch` 按 `prevNodeSnapshot` 过滤未变更字段、支持 `replaceSubtrees: ['style']` 同步删除键并禁止写入空对象父路径，彻底解决 `PropFormRenderer`/`StylePanel` 整包提交导致的并发覆盖与撤销误伤；同时用 `Y.mergeUpdates` 将 `SEED_ORIGIN` + `LOCAL_ORIGIN` 合并为单包发送。
2. **2D 拖拽/多选/旋转与只读拦截（高）**：`moveNode` 拦截只读用户并记录拖拽前原始 `rect`；`commitDrag` 支持逗号分隔多选 ID 并携带原始 `rect` 作为撤销基线，防止首次撤销删光 `rect`；`SelectionOverlay` 旋转改为拖动中 `moveNode` 预览、松手 `commitDrag` 单次提交。
3. **服务端异步加入断线与刷盘销毁竞态（高）**：`joinRoom` 增加 `isStillConnected` 校验并在 `handleCollabJoin` 二次确认 `client.connected`，杜绝幽灵成员与内存泄漏；`detachClientFromRoom` 增加 `!room.dirty && !room.flushing` 守卫，`persistRoom` 循环刷盘并在失败时重新调度重试。
4. **版本回滚清理协同文档（高）**：`CollabService.resetRoom` 清理 `biz_scene_collab_doc` 并重置内存 `Y.Doc`，接入 `SceneService.rollback` 与 `VersionHistoryDrawer.vue` 重建前端协同会话。
5. **混合撤销顺序与远端保护（中）**：`editor.ts` 维护操作顺序栈按真实顺序调度 `Y.UndoManager` 与 `useUndoRedo`，并在 `history.undo`/`redo` 后调用 `reapplyAllToStore('sync')` 叠加最新协同属性，绝不抹除远端协作者修改。
6. **生命周期竞态、只读标脏与遗漏入口（中/低）**：`EditorView.vue` 增加卸载/切场景序号守卫、`startCollab` 校验会话引用；只读同步前误写收到 `canEdit=false` 时重建干净 `Y.Doc`，`sync`/只读状态不标 `dirty` 且自动保存校验 `collabCanEdit`；补齐 `OutlineTreePanel` 3D 重命名与 `alignNodes` 协同接入；服务端 `applyClientUpdate` 实时复核最新权限、`updateAwareness` 校验输入类型与 128 字符长度上限。

覆盖的关键验收点：

- **并发收敛**：[collab.spec.ts](../../apps/frontend/builder/src/services/__tests__/collab.spec.ts) 与 [collab.service.spec.ts](../../apps/backend/widget-server/src/modules/gateway/collab.service.spec.ts) 验证双客户端同时修改同一节点不同属性（细粒度无损合并）及离线并发修改同一属性（重连后确定性收敛到一致值）。
- **权限**：`collab.service.spec.ts` 与 `collab.spec.ts` 验证大屏公开票据拒绝（`FORBIDDEN`）、跨租户隔离（`SCENE_NOT_FOUND`）、无 `scene:view` 拒绝（`PERMISSION_DENIED`）、仅 `scene:view` 只读拦截（`READ_ONLY`）以及非法/超大 Yjs 数据包拦截（`INVALID_UPDATE` / `PAYLOAD_TOO_LARGE`）。
- **断线和重启恢复 & 持久化**：`collab.service.spec.ts` 验证 `flushAllAndDestroy()` 后新建 `CollabService` 从持久化快照重建 `Y.Doc` 并恢复版本号与属性；`collab.spec.ts` 验证 A 断线离线编辑 + B 在线编辑 + A 重连增量回推合并 + 模拟服务端重启后新客户端 C 完整恢复。
- **本地撤销语义**：`collab.spec.ts` 通过独立 `SceneCollabSession` 与双 Pinia `useEditorStore` 实例集成测试，验证客户端 A 撤销仅还原 A 自己修改的节点属性至旧值、完整保留客户端 B 的远端修改并向 B 同步撤销结果，重做同理。

## 3. 未验证边界与后续说明

- 本轮未在真实 PostgreSQL 数据库上执行 `pnpm db:migrate` 实盘迁移及双真实浏览器标签页联机压测；持久化与重启恢复已通过 `CollabService` 仓储单测和内存枢纽集成测试验证，部署前需在目标数据库执行 `1789000120000-AddSceneCollabDoc.ts` 迁移。
- 本轮首版范围为「场景节点属性多人协同」，**未纳入**节点增删、图层顺序重排、事件编排与完整画布结构的全量 CRDT 协同；同时协同持久化保存在 `biz_scene_collab_doc`，场景版本发布与静态快照仍以用户显式「保存 / 发布」写入 `biz_scene` 为准。
- 多实例水平扩容时，不同后端实例间的 Yjs 实时广播尚未接入 Redis Pub/Sub / Socket.IO Redis Adapter，当前适用于单实例生产部署。
