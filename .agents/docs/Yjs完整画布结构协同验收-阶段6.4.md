# 阶段 6.4：Yjs 完整画布结构协同验收记录

> 验收日期：2026-12-07。对应任务：`TASKS.md` 阶段 6 — 切片 6.4（2D/3D 节点增删、图层排序、事件编排与 `stateVars` 的 CRDT 并发收敛与撤销语义）。

## 1. 本轮交付范围

1. **Base62 Fractional Indexing 与 LIS 最小移动集算法（`@dt/builder`）**
   - [collab-rank.ts](../../apps/frontend/builder/src/services/collab-rank.ts)
     - 实现 ASCII 严格递增 Base62（`0-9A-Za-z`）词法序 rank（`rankFromIndex`、`rankBetween`、`generateRanksBetween`、`compareRank`、`isValidRank`），满足「不以 `'0'` 结尾」不变式，支持无限深度中点切分且无浮点精度耗尽。
     - 实现基于严格递增最长递增子序列（LIS）的 `computeMinimalRankUpdates`：单次拖拽仅更新被移动节点的 rank，并发拖拽不同节点 100% 无损合并，离线碰撞产生相同 rank 时自动解开；非法空串/全 `'0'` 边界安全兜底防死循环。

2. **全画布正交 CRDT 协同引擎与确定性投影（`@dt/builder`）**
   - [collab.ts](../../apps/frontend/builder/src/services/collab.ts)
     - 在保持阶段 5 既有 `nodeProps`（`${kind}:${nodeId}::${fieldPath}`）100% 向后兼容的基础上，扩展正交单层共享表：
       - **实时活跃表**（纳入统一 `Y.UndoManager` 追踪）：`nodeProps`、`nodes2D`（扁平无 `children`）、`nodes3D`、`nodeMeta`（`deleted` / `parentId` / `order`）、`layersMeta`（`visible`）、`eventBindings`、`eventActions`（含 `params.*` 细粒度展平与删键哨兵）、`stateVars`（含原型污染键拦截）。
       - **只读兜底与锚点表**（仅 `SEED_ORIGIN` 写入，不进入 `Y.UndoManager`，绝不覆盖活跃 LWW 字段）：`layers`（共用自动补齐 DOM 层）、`nodeFallbackMeta`、`eventSnapshots`、`stateVarSnapshots`（保存后基线缺失时的复活快照）、`baseRanks`（首次排序固化共同基线 rank，彻底免疫 REST 保存导致的数组下标漂移）。
     - **显式删键与保存后撤销保护**：`nodeProps` 子树删键（`style`）、新增属性基线、`eventActions.params` 删键均采用 `COLLAB_UNDEFINED` 哨兵；新建节点/事件/动作/变量以 tombstone 作为 `SEED_ORIGIN` 基线，保证 REST 保存后再撤销在后加入客户端同步生效。
     - **原子事务与隔离本地撤销**：`runAtomicLocalTransaction` 合并多个写操作为 1 个 `SEED_ORIGIN` + 1 个 `LOCAL_ORIGIN` 事务与单条网络增量包；统一 `Y.UndoManager` 仅追踪 `LOCAL_ORIGIN`，并在 `stack-item-added` 时触发 `onLocalStackItemAdded` 与编辑器混合历史栈 1:1 严格对齐；按 `mergeKey` / `discrete` 精确控制合并窗口。
     - **运行时 `READ_ONLY` 权限回收自愈**：收到 `READ_ONLY` 或首包 `sync(canEdit=false)` 时立即重建干净 `Y.Doc`、重拉权威快照并回调 `onReadOnlyReset` 清零本地脏标记与未授权历史。

3. **编辑器全入口接入与只读防线（`@dt/builder`）**
   - [editor.ts](../../apps/frontend/builder/src/stores/editor.ts)、[useUndoRedo.ts](../../apps/frontend/builder/src/composables/useUndoRedo.ts)、[EditorHeader.vue](../../apps/frontend/builder/src/views/editor/components/EditorHeader.vue)
     - 完整接入 2D/3D 节点增删与子树复制（`addWidget`、`add3DComponent`、`removeNodes` 含级联事件清理与失效选中态/awareness 自动清理、`duplicateNode` 含容器子树递归复制）、多选批处理（`commitDrag`、`alignNodes` 单步撤销）、图层排序与显隐（`reorderLayer` 支持 2D 顶层、2D 嵌套子节点与 3D `sortOrder`+数组同步重排；`setLayerVisible`）、事件编排全 7 项操作（`add/update/removeEventBinding`、`add/update/remove/moveEventAction`）、场景全局变量全 4 项操作（`upsertStateVar` 原位重命名、`setStateVarValue`、`removeStateVar`、`quickBindNavTabsVariable` 原子单步撤销）。
     - 补齐 `save()`、`publish()`、`undo()`、`redo()`、`setGlobeEnabled()`、`captureCameraView()` 及 `EditorHeader.vue` 场景改名与保存/发布按钮的只读拦截与禁用态；将 `engineConfig` 纳入 `EditSnapshot` 使混合撤销可完整回退地球开关与视角变更。

4. **后端协同服务与 3D 保存同步适配（`@dt/widget-server` + `@dt/shared-types`）**
   - [realtime.ts](../../packages/shared-types/src/dto/realtime.ts)：新增服务端事件 `RealtimeServerEvent.COLLAB_RESET ('collab:reset')` 与 `CollabResetPayload`（版本回滚后强制通知在线端放弃旧 `Y.Doc` 并重载）。
   - [collab.service.ts](../../apps/backend/widget-server/src/modules/gateway/collab.service.ts) & [realtime.gateway.ts](../../apps/backend/widget-server/src/modules/gateway/realtime.gateway.ts)：单次增量包上限调至 512 KB；`resetRoom` 清空持久化与内存文档、驱逐全部旧房间成员（阻断旧端残留上行）并通过网关向房间广播 `collab:reset` 与移出旧 Socket 房间。
   - [scene.service.ts](../../apps/backend/widget-server/src/modules/scene/scene.service.ts)：`syncComponents` 保留前端协同新建的合法 UUID（含跨场景/跨租户全局冲突防越权校验及软删记录原位恢复），根除 3D 协同新增保存后刷新产生永久重复实体；`rollback` 调用 `resetRoom` 透传 `{ reason: 'rollback', versionNo }`。

## 2. 实际执行的验证记录

| 验证项                                                          | 命令                                                                                                                                                                                                               | 结果                                                                                                                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 共享类型构建 + 全仓类型检查（含 E2E）                           | `pnpm --filter @dt/shared-types build && pnpm --workspace-concurrency=1 typecheck`                                                                                                                                 | 通过（全部 8 个工作区包 + `tsconfig.e2e.json` 0 错误）                                                                                                                     |
| 前端全量单元测试（含两轮 CR 回归）                              | `pnpm --filter @dt/builder test`                                                                                                                                                                                   | 通过（24 文件 / 139 项全部通过，含 `collab-rank.spec.ts` 4 项、`collab.spec.ts` 18 项）                                                                                    |
| 后端协同与 3D 保存同步 Jest 单测                                | `pnpm --filter @dt/widget-server test -- --runInBand src/modules/gateway/collab.service.spec.ts src/modules/scene/scene-sync-components.spec.ts`                                                                   | 通过（2 套 / 7 项全部通过：多 Map 并发合并与重启恢复、回滚重置广播与旧端拦截、3D UUID 保留/软删复活/防跨场景抢占）                                                         |
| 三端 Chromium 真实 Socket.IO 协同 E2E（张工 + 李工 + 只读访客） | `BACKEND_PORT=3921` 启动 Vite（`127.0.0.1:5201`）+ `E2E_BASE_URL=http://127.0.0.1:5201 E2E_COLLAB_PORT=3921 pnpm exec playwright test e2e/collab-full-canvas.spec.ts --project=chromium --no-deps --reporter=list` | 通过（1/1，23.9s；覆盖真实 Socket.IO 建连、只读访客拦截、2D 新增、stateVars 多页预设联动、一键事件绑定、隔离本地撤销保留远端变量、图层显隐同步与撤销、节点删除与撤销复活） |
| 前后端生产构建                                                  | `pnpm --filter @dt/builder build && pnpm --filter @dt/widget-server build`                                                                                                                                         | 通过（`@dt/builder` Vite 生产构建 21.93s 与 `@dt/widget-server` `nest build` 零错误）                                                                                      |

## 3. 独立代码审查与修复回归（2026-12-07）

经独立只读 CRDT 审查子代理逐行复核后，已全部确认并修复 12 项高/中/低边界缺陷并补齐自动化回归用例：

1. **高 · 分离复活兜底表与活跃 LWW 表**：新增只读兜底表 `nodeFallbackMeta` / `eventSnapshots` / `stateVarSnapshots`，删除与重命名的 `SEED_ORIGIN` 仅 seed 自身 tombstone 键，彻底杜绝受控高 `clientID` 覆写远端 `LOCAL_ORIGIN` 并发修改。
2. **高 · `nodeProps` 子树删键哨兵化**：`replaceSubtrees`（`style`）改写 `COLLAB_UNDEFINED` 哨兵并在全链路解码，彻底解决后加入客户端或后续结构投影时已删样式复活。
3. **高 · REST 保存后防漂移与新建撤销保护**：新增只读锚点表 `baseRanks` 固化首次排序共同基线 rank，免疫 `save()` 引起的数组下标漂移；新增节点/事件/动作/变量/属性以 tombstone / `COLLAB_UNDEFINED` 为 `SEED_ORIGIN` 基线，保证保存后撤销在后加入端同步移除。
4. **高 · 运行时 `READ_ONLY` 权限回收自愈与只读入口闭环**：收到 `READ_ONLY` 时重建干净 `Y.Doc`、重拉权威同步并清零 `dirty` / 历史栈；修复同步回调返回值标脏竞态；补齐 `save`/`publish`/`undo`/`redo` 与 `EditorHeader.vue` 改名及保存/发布按钮只读守卫。
5. **中 · 共用默认 DOM 图层防误删**：`addWidgetNodes` 自动补齐的默认 DOM 层改走 `SEED_ORIGIN` 且不纳入 `Y.UndoManager`，撤销首个组件不删除其他协作者共用图层。
6. **中 · `writePathValue` 删键保护**：删除路径遇到非纯对象中间节点直接返回，不再创建空中间对象或破坏已切换为原始类型的父字段。
7. **中 · 混合撤销顺序 1:1 对齐**：`undoOrderStack` 改为仅在 `Y.UndoManager` 真实触发 `stack-item-added` 及 `history.push` 未发生原地合并时压栈，并将 `engineConfig` 纳入 `EditSnapshot`，杜绝窗口折叠导致混合撤销越序。
8. **中 · 3D 图层排序数组对齐与基线 `sortOrder` 尊重**：`reorderLayer` 3D 分支同步重排本地 `components.value` 数组；`projectCanvas` 与 `build3DRankMap` 先按 `(sortOrder, idx)` 稳定排序赋基线 rank。
9. **中 · E2E 与单测覆盖补齐**：三端 Chromium E2E 补齐只读访客上下文验证；`collab.spec.ts` 新增 5 组定向 CR 回归套件。
10. **低 · `rankBetween` 非法上界防死循环**：入口校验 `isValidRank`，对 `''` / `'0'` / `'000'` 安全兜底。
11. **低 · `stateVars` 原型污染防护**：在 `editor.ts` 入口与 `collab.ts` 投影全链路过滤 `__proto__` / `constructor` / `prototype`。
12. **低 · `upsertStateVar` 重命名原位替换**：本地重命名原位 `splice` 替换，与远端投影顺序即时一致。

### 第二轮 `/lk-review` 独立审查与修复回归（2026-12-07）

经第二轮独立只读审查 Agent 沿前后端完整调用链核查，确认并全部修复 7 项跨端/状态机真实缺陷、只读面板防线遗漏及 3 项体验优化，均补齐自动化回归用例：

1. **P0 · 3D 协同保存 UUID 保留与防越权**：`SceneService.syncComponents` 查询 `withDeleted: true`、校验跨场景全局冲突后保留前端协同新建 UUID，并对软删后撤销复活记录原位恢复 `deletedAt = null`，根除保存刷新后 3D 实体永久重复与滚雪球增殖（新增 `scene-sync-components.spec.ts`）。
2. **P1 · `eventActions.params` 投影先删后写**：`projectCanvas` 改为先执行 `COLLAB_UNDEFINED` 删除再执行非删除项写入，保障参数在原始值与纯对象间双向切换均无损收敛。
3. **P1 · `duplicateNode` 固化同父兄弟 `baseRanks`**：`addWidgetNodes` 支持传入 `siblingBaseRanks` 写入只读 `baseRanks`，消除未排序场景删除保存后复制节点的新老端顺序分叉。
4. **P1 · 历史 `stateVars` 与重命名覆盖撤销保护**：`editor.ts` 新增 `resolveExistingStateVar` 兼容仅存在于 `page.stateVars` 的历史变量；`collab.ts` 对重命名覆盖已有目标 key 按既有变量做 diff/seed，撤销时同时恢复旧 key 与目标 key。
5. **P1 · 多人在线版本回滚广播 `collab:reset`**：`CollabService.resetRoom` 驱逐旧在线成员并通过 `RealtimeGateway` 广播 `collab:reset`，前端收到后立即清零 `dirty`、停止旧会话并重载最新场景，阻断自动保存与旧 `Y.Doc` 覆写回滚版本。
6. **P2 · 混合历史栈清空废弃 redo**：`SceneCollabSession.clearRedo()` 与 `useUndoRedo.clearRedo()` 在另一侧开启新操作分支时互相清空旧 redo 栈，杜绝重做废弃分支。
7. **P2 · 显式 `::reordered` 保护历史自定义 `zIndex`**：仅在显式调用 `reorderLayer` 时向 `layersMeta` 写入 `::reordered = true`，新增/复制节点不再覆写同层历史节点的自定义 `rect.zIndex`。
8. **只读面板闭环与优化**：补齐 `PropertyPanel.vue` 场景配置只读禁用与 `touch()`/`captureCamera` 守卫、`StateVarsPanel.vue`/`EventOrchestrationPanel.vue` 拦截后不误弹成功 Toast、`VersionHistoryDrawer.vue` 回滚按钮只读禁用；`updateEventAction` 接入 `mergeKey` 合并窗口、`PERMISSION_DENIED` 补齐只读复位、`uid()` 混入随机片段防多端同毫秒撞 ID。

## 4. 未验证边界与后续说明

- 三端浏览器 E2E 使用自包含本地真实 Socket.IO + Yjs 中继服务（`E2E_COLLAB_PORT=3921` 配合 `BACKEND_PORT=3921` Vite 代理）和固定 REST 场景响应，未接入运行中的真实 NestJS + PostgreSQL 实例做端到端落盘压测；后端持久化、鉴权、权限吊销与重启恢复已由 `collab.service.spec.ts` 完整覆盖。
- 引擎级非画布结构配置（如 `setGlobeEnabled`、`captureCameraView`）及场景名称重命名仍保持本地 `history` 栈与显式保存语义，未纳入 CRDT 实时协同。
- 多实例水平扩容跨进程 Yjs 广播（Redis Pub/Sub / Socket.IO Redis Adapter）仍属后续多实例扩容评估范围，当前适用单实例生产部署。
