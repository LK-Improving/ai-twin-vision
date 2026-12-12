# 阶段 6.3：工业 IoT 扩展（受控设备写控制 + OPC-UA 接入）验收记录

> 验收日期：2026-12-07。对应任务：`TASKS.md` 阶段 6 — 切片 6.3（受控设备属性下发：权限/审计/回执；OPC-UA 本地模拟器只读/读写点位接入）。

## 1. 本轮交付范围

1. **受控设备写控制权限、错误码与契约（`@dt/shared-types` + OpenAPI）**
   - [enums.ts](../../packages/shared-types/src/common/enums.ts)：新增细粒度控制权限 `Permissions.DEVICE_CONTROL = 'device:control'`。
   - [error-code.ts](../../packages/shared-types/src/common/error-code.ts)：新增业务码 `DEVICE_WRITE_NOT_ALLOWED (40013 → HTTP 403)`、`DEVICE_COMMAND_FAILED (40014 → HTTP 502)`、`DEVICE_COMMAND_TIMEOUT (40015 → HTTP 504)`。
   - [data.ts](../../packages/shared-types/src/dto/data.ts) 与 [realtime.ts](../../packages/shared-types/src/dto/realtime.ts)：新增 `SendDeviceCommandRequest`、`DeviceCommandItem`、`DeviceCommandQuery`、`RealtimeServerEvent.DEVICE_COMMAND_RECEIPT ('device:command-receipt')` 及 `DeviceCommandReceiptPayload`。
   - [openapi.json](openapi.json)：同步新增 `POST /api/v1/devices/{id}/commands` 与 `GET /api/v1/devices/{id}/commands`（共 58 条路径 / 82 个操作）。

2. **数据库审计持久化与 RBAC 迁移**
   - [entities.ts](../../apps/backend/widget-server/src/modules/iot/entities.ts)：新增 `DeviceCommandEntity`（表 `iot_device_command`，记录租户、设备、协议、属性、原值、目标值、回读值、状态 `PENDING/ACKED/FAILED/TIMEOUT/REJECTED`、协议回执码/消息、操作原因、操作人、IP、耗时与时间戳）。
   - [01_schema.sql](../../apps/backend/widget-server/src/database/sql/01_schema.sql)、[02_seed.sql](../../apps/backend/widget-server/src/database/sql/02_seed.sql) 与增量迁移 [1789000180000-AddDeviceControlAndCommandLog.ts](../../apps/backend/widget-server/src/database/migrations/1789000180000-AddDeviceControlAndCommandLog.ts)：幂等建表与索引，新增 `device:control` 权限并仅默认授予 `SUPER_ADMIN` / `TENANT_ADMIN`（`DEVELOPER` / `VIEWER` 默认不可写控制）。

3. **OPC-UA 协议接入与多协议受控写驱动（`@dt/widget-server`）**
   - [opcua.config.ts](../../apps/backend/widget-server/src/modules/iot/drivers/opcua.config.ts)：支持 `points[]` 多点与单点平铺配置，校验 `opc.tcp://` 端点、NodeId 格式、数据类型（`Double/Float/Int32/UInt32/Int16/UInt16/Boolean`）及上下限；点位 `writable` 默认 `false`。
   - [opcua.driver.ts](../../apps/backend/widget-server/src/modules/iot/drivers/opcua.driver.ts)：基于 `node-opcua-client` 实现单端点复用的 `OPCUAClient + ClientSession + ClientSubscription/MonitoredItem` 实时采数、首值批量读取、指数退避断线重连与幂等 `stop()`；实现 `writeProperty()` 强校验只读白名单/数据类型/安全范围，写后校验服务端 `StatusCode`（识别 `BadNotWritable` / `BadOutOfRange` 等）并回读确认。
   - [modbus-tcp.protocol.ts](../../apps/backend/widget-server/src/modules/iot/drivers/modbus-tcp.protocol.ts) & [modbus-tcp.driver.ts](../../apps/backend/widget-server/src/modules/iot/drivers/modbus-tcp.driver.ts) & [mqtt.driver.ts](../../apps/backend/widget-server/src/modules/iot/drivers/mqtt.driver.ts)：保留阶段 5 只读安全默认，为显式声明 `writable: true` 的 Modbus 保持寄存器（FC03 → FC06/FC16）与配置 `commandTopic` 的 MQTT 设备扩展受控写入与回执能力。
   - [ingest.service.ts](../../apps/backend/widget-server/src/modules/iot/ingest.service.ts)、[device-command.service.ts](../../apps/backend/widget-server/src/modules/iot/device-command.service.ts)、[device.controller.ts](../../apps/backend/widget-server/src/modules/iot/device.controller.ts) 与 [realtime.gateway.ts](../../apps/backend/widget-server/src/modules/gateway/realtime.gateway.ts)：统一接入 `OPC-UA` 驱动生命周期、物模型上下限拦截、业务指令审计 + `@OperationLog` 双重审计、Socket.IO `device:command-receipt` 回执广播与写后遥测同步。
   - [configuration.ts](../../apps/backend/widget-server/src/config/configuration.ts) 与 [.env.example](../../.env.example)：新增 `OPCUA_INGEST_*` 配置项。

4. **本地 OPC-UA 模拟器与前端配置/控制界面**
   - [opcua-simulator.mjs](../../scripts/opcua-simulator.mjs)（`pnpm iot:sim:opcua`）：基于 `node-opcua-server` 暴露 3 个只读遥测节点（`Temperature`/`Pressure`/`PowerKw`，写入返回 `BadNotWritable`）与 3 个读写控制节点（`TargetTemperature` `0..150`、`ValveOpen` `Boolean`、`FanSpeed` `0..3000`），写入 `TargetTemperature` 后 `Temperature` 平滑向设定值收敛。
   - [DeviceView.vue](../../apps/frontend/builder/src/views/data/DeviceView.vue)、[device.ts](../../apps/frontend/builder/src/services/api/device.ts) 与 [realtime.ts](../../apps/frontend/builder/src/services/realtime.ts)：修复 OPC-UA 协议枚举值 `OPC_UA` → `OPC-UA`，补齐 OPC-UA / Modbus / MQTT 连接与可写字段配置，新增「受控写控制与回执审计」弹窗（按钮级 `device:control` 权限门禁、二次确认、实时回执流水展示）。

## 2. 实际执行的验证记录

| 验证项                                                                | 命令                                                                               | 结果                                                                                                                                 |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 共享类型构建 + 全仓类型检查                                           | `pnpm --filter @dt/shared-types build && pnpm --workspace-concurrency=1 typecheck` | 通过（8 个工作区与 `typecheck:e2e` 0 错误）                                                                                          |
| 后端 IoT 与配置 Jest 测试（含真实 `OPCUAServer` 读写端到端、CR 回归） | `pnpm --filter @dt/widget-server test -- --runInBand src/modules/iot src/config`   | 通过（8 套 / 71 项通过，含公开大屏隔离、`ValidationPipe`、布尔拦截、写后落库隔离、MQTT 白名单/通配符、Float32 溢出等全部 CR 回归）   |
| 独立本地 OPC-UA 模拟器烟测                                            | `scripts/opcua-simulator.mjs` + 真实 `node-opcua-client` 读写验证                  | 通过：只读节点 `Temperature` 读数正常且写入返回 `BadNotWritable`；读写节点 `TargetTemperature` 写入 `77.5` 返回 `Good` 且回读 `77.5` |
| 前端全量单元测试（含 `DeviceView.spec.ts`）                           | `pnpm --filter @dt/builder test`                                                   | 通过（23 文件 / 124 项通过，含无 `device:control` 拦截、授权下发回执、跨设备弹窗竞态隔离与 `SUPER_ADMIN` 兜底）                      |
| OpenAPI 契约导出与一致性校验                                          | `pnpm openapi:export && pnpm openapi:check`                                        | 通过（58 条路径 / 82 个操作一致，`GET /api/v1/devices/{id}/commands` 查询参数完整）                                                  |

## 3. 独立代码审查与修复回归（2026-12-07）

经独立只读审查 Agent 复核并逐项核实后，已修复全部 10 项确认缺陷与边界隐患并补齐回归测试：

1. **公开大屏控制回执隔离**：`RealtimeGateway` 新增仅认证用户可加入的 `deviceCommandRoom`，公开大屏 `scope: 'screen'` 票据不再接收含操作员与内网点位信息的 `device:command-receipt` 事件。
2. **OPC-UA 驱动重连与资源回收加固**：修复建连初始化阶段断线导致的重连死锁；为 `session.read` / `createSubscription2` / `monitor` 补充超时保护；为超时后晚到 resolve 的 `client` / `session` 补齐主动释放；`loadOpcUaClient()` 失败自动清除缓存并增加 `try/catch` 回退 `nativeImport()`；按点位维度的 `pointErrors` 消除多点部分异常时的在线/离线反复抖动。
3. **Node 22 运行基线对齐**：`docker/backend.Dockerfile` 升级至 `node:22-alpine` 匹配 `node-opcua-client@2.189.0`；`scripts/opcua-simulator.mjs` 改用 `import(pathToFileURL(...))` 异步 ESM 加载。
4. **物模型与驱动防绕过**：`DeviceCommandService` 拦截向数值物模型写入布尔值；`ModbusTcpDriver.writeProperty` 仅接受有限数值并修正超时回执码为 `TIMEOUT`；`encodeRegisterValue(float32)` 与 `coerceOpcUaWriteValue(Float)` 增加 `Math.fround` 单精度溢出校验。
5. **查询 DTO 与 OpenAPI 对齐**：`DeviceCommandQueryDto` 改为 `extends PageQueryDto`，`SendDeviceCommandDto.propertyCode` 增加 trim 校验，重导 OpenAPI 恢复全部查询参数。
6. **种子配置与历史协议兼容**：`parseOpcUaDeviceConfig` 兼容 `endpoint` 键（修复 `02_seed.sql` 内置 `ENV-003` 误连本地模拟器）；`DeviceService.paginate` 与增量迁移兼容/归一化历史 `OPC_UA` 设备；迁移改为按 `permission_code = 'menu:data'` 动态查找父节点。
7. **MQTT 安全与回读语义真实化**：修复 `writablePoints: []` 反向放行；拦截含 `+`/`#` 的 `commandTopic`；未回读（含 MQTT `PUBACK`、OPC-UA/Modbus 回读失败）时 `actualValue` 记为 `null`，不伪造目标值也不污染遥测库。
8. **写后审计异常隔离与串行化**：分离物理写入与写后落库/广播的 `try/catch`，防止已生效的写指令被误判为 `FAILED`；增加按 `(deviceId, propertyCode)` 的同点位串行化队列。
9. **前端竞态与权限兜底**：`DeviceView.vue` 打开弹窗清空旧审计、按设备 ID 隔离在飞状态与回调刷新、移除重复报错 Toast、补齐新增表单数值/上下限/通配符前置校验并过滤 Modbus FC04 点位；`useAuthStore.hasPermission` 对 `SUPER_ADMIN` 兜底放行与后端 `PermissionGuard` 对齐。

## 4. 未验证边界与后续说明

- 本轮 OPC-UA 实测采用 `SecurityMode.None` 匿名连接本地 `node-opcua-server` 模拟器；生产工业现场如需 `SignAndEncrypt`（`Basic256Sha256`）证书双向认证或用户名密码登录，需在接入现场服务器前补充凭据配置与证书管理验收。
- 本轮未在运行中的 PostgreSQL 实例上执行 `pnpm db:migrate` 与 `pnpm db:check-drift`（已同步更新 `01_schema.sql`、`02_seed.sql` 与增量迁移 `1789000180000-AddDeviceControlAndCommandLog.ts`，启动数据库后执行 `pnpm db:migrate` 即可建表与赋权）。
- 本轮未在真实浏览器中对接完整后端/PostgreSQL/OPC-UA 模拟器做端到端 UI 录屏测试（前端交互已在 jsdom 单测 `DeviceView.spec.ts` 验证）。
