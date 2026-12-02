# 阶段 5（切片二）：OpenLayers 二维总览与三维定位验收

> 验收日期：2026-12-02。对应任务：`TASKS.md` 阶段 5 — OpenLayers 首个切片（二维总览展示同一批 POI，点击定位三维场景；暂不含二维与三维双向连续相机同步）。

## 1. 本轮交付范围

1. **渲染内核 OpenLayers 适配层（`@dt/rendering-engine`）**
   - [poi-projection.ts](../../packages/rendering-engine/src/ol/poi-projection.ts)
     - 统一提取与三维场景同源的可见 POI（`extractOverviewPois` / `resolvePoiCartographic`），坐标解析优先级与 `TwinViewer.addPoiEntity` 完全一致：`position.cartographic` → `componentConfig.{longitude,latitude,height}` → `position.position`（微观 ENU 经 `CoordinateTransform.localToWgs84` 换算），并过滤非法或越界经纬度。
     - 封装 `toOlCoordinate` / `fromOlCoordinate`（WGS84 `EPSG:4326` ↔ Web Mercator `EPSG:3857`）、`resolveOverviewBaseTileUrl`（仅复用场景已启用的 `XYZ` 底图）以及 `buildFlyToViewForPoi`（统一生成俯角 `-45°`、安全高度 `Math.max(height + 350, 400)` 的定位视角）。
   - [overview-map.ts](../../packages/rendering-engine/src/ol/overview-map.ts)
     - `OlOverviewMap` 封装 OpenLayers `Map`、`View`、`VectorLayer`、`Graticule`（离线/内网暗色经纬网兜底）与可选 `TileLayer(XYZ)`。
     - 支持 `setPois`、`setSelectedPoi`、`centerOnPoi`、`fitToPois`、`resize`、`getFeatureCoordinates`、`destroy()`。
     - `destroy()` 严格幂等：解除全部事件监听（`unByKey`）、断开 `ResizeObserver`、清空 `VectorSource` 与图层、解绑 DOM（`setTarget(undefined)`）、调用 `map.dispose()`、清空样式缓存并复位鼠标指针。
   - [twin-viewer.ts](../../packages/rendering-engine/src/core/twin-viewer.ts) 与 [index.ts](../../packages/rendering-engine/src/index.ts)
     - 新增 `TwinViewer.focusPoi(id, fallback?, duration?)`：优先使用已注册实体的实时地理坐标（兼容绑定到三维模型后的跟随位置）飞往目标并高亮，未注册时回退到 `fallback` 坐标；原有公共 API 签名保持不变。
     - 从 `@dt/rendering-engine` 出口导出 `OlOverviewMap` 及相关投影/提取工具。
2. **前端二维总览浮窗与双入口接入（`@dt/builder`）**
   - [PoiOverviewPanel.vue](../../apps/frontend/builder/src/components/map/PoiOverviewPanel.vue)：可复用二维总览浮窗组件，展示地图画布、POI 数量、一键适配全部、空态提示及可点击 POI 列表；拦截 `mousedown` / `wheel` 冒泡避免干扰编辑器画布；卸载时自动销毁 `OlOverviewMap`。
   - [PreviewView.vue](../../apps/frontend/builder/src/views/preview/PreviewView.vue)：预览页与公开大屏顶部工具栏新增「二维总览」切换按钮，`v-if` 按需挂载/卸载 `PoiOverviewPanel`，点击二维 POI 触发 `viewer.focusPoi(...)` 定位三维场景。
   - [SceneCanvas.vue](../../apps/frontend/builder/src/views/editor/components/SceneCanvas.vue)：编辑器画布右上角新增「二维总览」切换入口，点击二维 POI 同步定位三维场景并选中对应 3D 组件（`store.selectNodes([poi.id])`），增删改 POI 实时同步。
   - [vite.config.ts](../../apps/frontend/builder/vite.config.ts) 与 [vitest.config.ts](../../apps/frontend/builder/vitest.config.ts)：将 `ol` 拆分为独立 `vendor-ol` chunk，并为前端单测启用 `@vitejs/plugin-vue`。

## 2. 实际执行的验证记录

| 验证项                                   | 命令                                                                                      | 结果                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 渲染内核类型检查与单测（CR 修复复测）    | `pnpm --filter @dt/rendering-engine typecheck && pnpm --filter @dt/rendering-engine test` | 通过（7 suites / 47 tests passed，含 `ol-overview.spec.ts` 7 条）                      |
| 前端类型检查与单测（jsdom，CR 修复复测） | `pnpm --filter @dt/builder typecheck && pnpm --filter @dt/builder test`                   | 通过（2 suites / 14 tests passed，含 `PoiOverviewPanel.spec.ts` 3 条）                 |
| 前端生产构建（CR 修复复测）              | `pnpm --filter @dt/builder build`                                                         | 通过（`vendor-ol` 独立分包：JS 333.10 kB / gzip 97.58 kB，CSS 5.27 kB / gzip 1.37 kB） |

### 独立 CR 复核与修复摘要（2026-12-02）

经独立只读审查 Agent 复核并由主 Agent 核实后，已修复全部 6 项真实缺陷与 4 项可优化项并补齐回归测试：

1. **三维注视点定位修正（高）**：`TwinViewer.focusPoi` 改为优先调用 `viewer.camera.flyToBoundingSphere`（以 POI 为注视中心、`-45°` 俯角、默认距离 450m），回退函数 `buildFlyToViewForPoi` 对相机纬度做正南偏移补偿，彻底解决原 `flyTo` 把 POI 坐标当相机位置导致目标落出视口底部的问题。
2. **模型绑定/吸附 POI 实时同步**：`TwinViewer` 新增 `getResolvedPoiPositions()` 与 `poi-updated` 事件；`extractOverviewPois`、`PoiOverviewPanel.vue`、`SceneCanvas.vue` 与 `PreviewView.vue` 接入实时解算坐标，仅配 `parentId + localOffset` 的 POI 不再漏展示，父模型移动后二维总览同步跟随。
3. **图层可见性同步**：`extractOverviewPois` 结合 `engineConfig.layers` 过滤已隐藏图层（`visible === false`）下的 POI，与三维渲染保持严格一致。
4. **局部 ENU 口径统一**：`TwinViewer.addPoiEntity` 改用共享的 `resolvePoiCartographic`，消除局部 ENU 坐标在二维和三维解析不一致的问题。
5. **Cesium 高亮颜色还原修复**：`applyCesiumHighlight` 在原始 `billboard.color` / `label.fillColor` 为空时，恢复闭包还原为 `Cesium.Color.WHITE`，修复定位过的非青色 POI 永久变色/发黑的问题。
6. **高亮冲突与残留治理**：`PreviewView.vue` 在存在激活告警时仅定位不覆盖告警高亮，关闭总览时恢复告警高亮或清除高亮；`SceneCanvas.vue` 在取消选中或关闭总览时清理三维高亮。
7. **资源释放与交互加固**：`OlOverviewMap.destroy()` 补充 `view.cancelAnimations()` 及逐层 `source.dispose()` / `layer.dispose()`；`PoiOverviewPanel.vue` 对 `tileUrl` 重建增加 300ms 防抖并在从 0 新增 POI 时自动适配视野。

覆盖的关键验收点：

- **坐标一致**：[ol-overview.spec.ts](../../packages/rendering-engine/src/__tests__/ol-overview.spec.ts) 验证多纬度 WGS84 ↔ EPSG:3857 往返精度（误差 `< 1e-6°`）、`cartographic` / `componentConfig` / 局部 ENU 三种坐标来源解析与 `TwinViewer` 对齐，以及非 POI / 隐藏项 / 越界坐标过滤。
- **定位正确**：`ol-overview.spec.ts` 验证 `TwinViewer.focusPoi` 对已注册实体触发 `flyTo` + `highlight`、未注册实体回退 `fallback` 坐标；[PoiOverviewPanel.spec.ts](../../apps/frontend/builder/src/components/map/PoiOverviewPanel.spec.ts) 验证点击同源 POI 精确派发 `select-poi` 坐标载荷。
- **反复打开后资源释放**：`PoiOverviewPanel.spec.ts` 在 jsdom 下连续创建/填充/销毁 `OlOverviewMap` 10 次并反复挂载/卸载 `PoiOverviewPanel` 3 次，验证每次销毁后 `isDisposed === true`、`getPoiCount() === 0`、无残留 `.ol-viewport` DOM、所有 `ResizeObserver`（含 OpenLayers 内部观察器）100% 配对 `disconnect`，且重复 `destroy()` 及销毁后调用均幂等无报错。

## 3. 未验证边界与后续说明

- 本轮首版仅实现「二维总览展示同源 POI → 点击定位三维场景」单向联动，**未纳入**二维与三维双向连续相机同步（视角实时互推）及多边形/路径矢量图层绘制。
- 本轮未在真实浏览器中对接外部在线瓦片服务做实景截屏验收；底图当前支持复用场景已配置的 `XYZ` 影像图层，未配置时以离线暗色经纬网（`Graticule`）兜底，后续接入 WMTS / TMS / Ion 二维底图时需单独验收跨域与坐标系匹配。
