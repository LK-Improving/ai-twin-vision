# 阶段 5（切片一）：Modbus TCP 只读接入与本地模拟器验收

> 验收日期：2026-12-02。对应任务：`TASKS.md` 阶段 5 — OPC-UA / Modbus 首个切片（选用 **Modbus TCP + 本地模拟器**，只读数值点，不含设备写控制）。

## 1. 本轮交付范围

1. **零原生依赖 Modbus TCP 协议编解码与点位映射**
   - [modbus-tcp.protocol.ts](../../apps/backend/widget-server/src/modules/iot/drivers/modbus-tcp.protocol.ts)
   - 基于 Node.js `Buffer` 实现标准 MBAP 帧构建、粘包/拆包提取、响应校验与异常码中文翻译。
   - 严格只读边界：仅允许 `FC03`（保持寄存器）与 `FC04`（输入寄存器），拒绝所有写功能码（FC05/FC06/FC15/FC16）。
   - 点位映射支持 `uint16 / int16 / uint32 / int32 / float32`（大端）、`scale` / `offset` 线性缩放，兼容 0-based 协议地址与 Modicon 5 位地址（`40001..49999`、`30001..39999`），同时兼容 `points[]` 多点与单点平铺写法。
2. **Modbus TCP 只读轮询驱动**
   - [modbus-tcp.driver.ts](../../apps/backend/widget-server/src/modules/iot/drivers/modbus-tcp.driver.ts)
   - 实现统一 `ProtocolDriver` 契约，单 TCP 端点复用、按从站与点位顺序轮询。
   - 内置指数退避断线重连（`reconnectMinMs` → `reconnectMaxMs`）；连接失败、断线、超时与 Modbus 异常码实时上报 `onError` 与 `onStatus(device, false, errorMessage)`。
   - `stop()` 幂等彻底销毁 socket、清理轮询/重连定时器与挂起请求，无句柄泄漏。
3. **后端接入调度、落库与契约扩展**
   - [ingest.service.ts](../../apps/backend/widget-server/src/modules/iot/ingest.service.ts)：同时调度 `MQTT` 与 `MODBUS` 驱动；按端点与订阅签名增量重建；离线状态立即广播（含 `error`）并落库 `iot_device.status = 0`，恢复后自动清空错误并写回在线态；提供 `getLastError(deviceId)`。
   - [device.controller.ts](../../apps/backend/widget-server/src/modules/iot/device.controller.ts)：设备增删改在 `protocol` 为 `MQTT` 或 `MODBUS` 时触发 `ingestService.refresh()`；列表与详情接口附带 `lastError`。
   - [configuration.ts](../../apps/backend/widget-server/src/config/configuration.ts) 与 [.env.example](../../.env.example)：新增 `MODBUS_INGEST_*` 配置项。
   - [data.ts](../../packages/shared-types/src/dto/data.ts) 与 [realtime.ts](../../packages/shared-types/src/dto/realtime.ts)：`DeviceItem` 增加可选 `lastError`，`DeviceStatusPayload` 增加可选 `error`。
4. **开箱即用的本地 Modbus TCP 模拟器**
   - [modbus-simulator.mjs](../../scripts/modbus-simulator.mjs)，根 `package.json` 暴露 `pnpm iot:sim:modbus`。
   - 默认监听 `127.0.0.1:5020`（Unit ID 1），模拟 `40001`(temperature×10)、`40002`(load×10)、`40003`(power_kw float32)、`30001`(voltage×10)、`30002`(current×10)；收到写功能码返回 `0x01`，越界地址返回 `0x02`。
5. **前端设备配置与实时展示**
   - [DeviceView.vue](../../apps/frontend/builder/src/views/data/DeviceView.vue)：补全 `MODBUS` 表单字段（`host`、`port`、`slaveId`、`functionCode`、`register`、`propertyCode`、`dataType`、`scale`、`pollIntervalMs`）；接入 `realtime`（Socket.IO）订阅当前列表设备，实时展示最新遥测点值、在线状态与接入错误提示，并在组件卸载时取消订阅。

## 2. 实际执行的验证记录

| 验证项                                           | 命令                                                                                                                       | 结果                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 共享类型构建 + 前后端类型检查                    | `pnpm --filter @dt/shared-types build && pnpm --filter @dt/widget-server typecheck && pnpm --filter @dt/builder typecheck` | 通过（exit code 0）                                    |
| 后端全量 Jest 测试 + 句柄泄漏检测（CR 修复复测） | `pnpm --filter @dt/widget-server test -- --detectOpenHandles`                                                              | 通过（10 suites / 103 tests passed，无未关闭句柄）     |
| 独立本地模拟器进程烟测（含畸形 MBAP 帧防崩溃）   | `node scripts/modbus-simulator.mjs` + 真实 TCP 收发 FC03/FC04/FC06/越界地址/畸形 `length=0` 帧                             | 通过（正常读数与异常码合规，畸形帧断开连接且进程存活） |

### 独立 CR 复核与修复摘要（2026-12-02）

通过独立只读审查 Agent 复核并修复了以下 7 项问题与防御加固，全部补充了回归测试：

1. 移除 `DeviceIngestService.handleTelemetry` 末尾滞后的无条件 `handleStatus(device, true)`，并为驱动回调增加当前实例身份校验（`isCurrent`），避免覆盖多点位部分错误或断线竞态复活在线态；同时对连续相同离线错误去重。
2. `ModbusTcpDriver.pollDevice` 在 `catch` 与循环结束后补充 `stopped || !connected` 守卫，消除 `stop()` 期间上报「Modbus 驱动已停止」伪错误及断线后误报在线的问题。
3. `DeviceIngestService.refresh()` 增加 `refreshPending` 合并补刷机制，并发设备增删改不再丢更新。
4. `scripts/modbus-simulator.mjs` 增加 MBAP `protocolId` 与 `length`（2..260）校验及 CLI 参数合法性回退，防止畸形帧触发 `RangeError` 崩溃。
5. `DeviceView.vue` 增加组件卸载守卫 `disposed` 与请求序号 `fetchSeq` 防止向 `realtime` 单例泄漏幽灵订阅，补充 Modbus 表单前置校验与删除时遥测缓存清理。
6. `ModbusTcpDriver` 按设备独立维护 `nextPollAt`，解决同端点多设备不同 `pollIntervalMs` 被强制按最小值轮询的问题。
7. 统一协议名大小写归一化（`DeviceService.create` 入库大写 + `DeviceIngestService` 兼容大小写查询），并在 `modbus-tcp.protocol.ts` 增加 32 位寄存器越界校验与响应 `unitId` 校验。

覆盖的关键验收点：

- **点位映射**：[modbus-tcp.protocol.spec.ts](../../apps/backend/widget-server/src/modules/iot/drivers/modbus-tcp.protocol.spec.ts) 验证 Modicon 地址归一化、5 种数据类型、线性缩放、只读白名单与粘包/拆包。
- **遥测落库、实时广播与告警联动**：[ingest.service.spec.ts](../../apps/backend/widget-server/src/modules/iot/ingest.service.spec.ts) 经真实 TCP 模拟器验证 `telemetryRepo.insert`、`realtime.broadcastTelemetry`、`realtime.broadcastDeviceStatus`、`alertService.evaluate`。
- **断线重连与错误状态**：[modbus-tcp.driver.spec.ts](../../apps/backend/widget-server/src/modules/iot/drivers/modbus-tcp.driver.spec.ts) 与 `ingest.service.spec.ts` 实测模拟器强停断开 → 立即上报离线与错误并落库 `status=0` → 同端口重启模拟器 → 驱动自动重连并恢复采数、清空错误；同时验证寄存器越界异常码 `0x02` 的错误状态透传。
- **资源释放**：`driver.stop()` 与 `ingestService.onApplicationShutdown()` 后轮询立即停止，Jest `--detectOpenHandles` 零句柄泄漏。

## 3. 未验证边界与后续说明

- 本轮仅验证 **Modbus TCP 只读轮询**（FC03/FC04）与本地模拟器；尚未覆盖真实工业 PLC/网关设备、Modbus RTU（串口）、写控制（FC05/FC06/FC15/FC16）与字节序反转（CDAB / BADC）配置。
- 本轮未启动完整 PostgreSQL + Redis + 浏览器联调环境做 UI 截图；真实工业设备接入前需结合现场设备点表确认寄存器字节序、Unit ID 及轮询周期上限。
