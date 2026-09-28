# 核心模块详细设计：编排引擎与 DSL

> 归属：迭代 6.2（基准文档 4.1 要求的「核心模块（编排引擎）详细设计文档（含 DSL 定义）」）。
> 核对基准：2026-09-23 逐文件读码，真相源优先级 **代码类型定义 > 本文**。
> 本文负责的是代码里读不出来的部分：为什么这么设计、字段约束、执行语义、兼容策略、已知缺口。
> 受影响路径：`packages/shared-types/src/dto/{lowcode,engine,scene,component,realtime}.ts`、
> `packages/{rendering-engine,layout-engine,data-processor,widgets}/src`、
> `apps/frontend/builder/src/views/{preview,editor}`、`apps/backend/widget-server/src/modules/scene`。

## 0. 模块地图与依赖方向

| 层   | 模块                   | 职责边界                                                                     | 关键文件                                                             |
| ---- | ---------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 契约 | `@dt/shared-types`     | DTO / 枚举 / 错误码 / 统一响应；前后端唯一契约源，产出 `dist`                | `src/dto/*.ts`、`src/common/*.ts`                                    |
| 内核 | `@dt/rendering-engine` | 双引擎装配、坐标换算、拾取、LOD、特效、性能监控                              | `src/core/twin-viewer.ts`（1097 行）等 19 文件                       |
| 内核 | `@dt/layout-engine`    | 坐标换算、吸附对齐、八向缩放、拖拽负载；`core` 无 DOM 无 Vue，`vue` 是适配层 | `src/{core,geometry,alignment,transform,vue}.ts`                     |
| 内核 | `@dt/data-processor`   | 脚本沙箱（协议/守卫/Worker/能力分发/门面）+ 脚本 API 文档                    | `src/{protocol,guard,sandbox.worker,capabilities,script-sandbox}.ts` |
| 内核 | `@dt/widgets`          | 17 个内置组件 + 注册表 + `WidgetRenderer`                                    | `src/registry.ts`、`src/definitions/index.ts`                        |
| 应用 | `@dt/builder`          | 编辑器 / 预览 / 发布大屏三形态；运行时在 `views/preview/runtime/`            | `event-runtime.ts`、`data-runtime.ts`                                |
| 应用 | `@dt/widget-server`    | 场景/组件/数据/设备/告警/文件/鉴权；单网关进程                               | `modules/scene/scene.service.ts`                                     |

**依赖规则（违反过一次的代价写在这里）**：

1. packages 不得反向 import `@dt/builder`。`data-processor` 早期直接依赖 `rendering-engine` 的 `TwinViewer` 类型，
   导致无法独立测试；现在改用本地 `ViewerLike` 结构型接口 + `workerFactory` 注入点（迭代 1.2）。
2. 只有 `shared-types` 出 `dist`；其余包 `main` 指向 `src/index.ts`，由 vite alias 直连源码。
   代价：Node 侧脚本要用它们必须走 `ts-node`/`tsx`，且 `pnpm build:pkg` 产不出可发布物（对账表 D-04）。
3. 跨边界值一律 JSON 化：沙箱能力返回值、`postMessage` 报文、DSL 落库字段，都不允许携带宿主对象引用。

## 1. 场景 DSL 总览

一个场景由**三份 JSON** 组成，三者共同决定运行时形态：

| 部件         | 类型                       | 存储位置                          | 语义                                      |
| ------------ | -------------------------- | --------------------------------- | ----------------------------------------- |
| 引擎配置     | `EngineConfig`             | `biz_scene.engine_config` (JSONB) | 三维世界怎么画（影像/地形/瓦片/光照/LOD） |
| 三维组件实例 | `SceneComponentInstance[]` | `biz_scene_component` (行)        | 世界里有什么实体、在哪个坐标              |
| 画布页面     | `PageSchema`               | `biz_scene.layout` (JSONB)        | 2D 大屏叠什么、绑什么数据、点了好几次什么 |

```
提交侧只传增量：DeepPartial<EngineConfig> ──服务端 deepMerge(DEFAULT_ENGINE_CONFIG)──▶ 完整配置
读取侧永远拿到完整结构：normalizeLayout(raw) 兜底缺失数组，历史脏数据不会让前端崩
```

### 1.1 EngineConfig

```ts
interface EngineConfig {
  cesium: CesiumConfig; // 宏观 GIS
  threejs: ThreeConfig; // 微观精细模型
  layers: SceneLayer[]; // CESIUM | THREE | DOM 三套图层
  canvas?: { width; height; fitMode: 'CONTAIN' | 'FILL' | 'WIDTH'; background? };
  performance?: { targetFps; minFps; maxMemoryMb; maxDrawCall? };
}
```

关键约定（默认值实测自 `DEFAULT_ENGINE_CONFIG`）：

- **cesium**：`initialView` 为经纬高 + heading/pitch/roll（默认北京上空 2000m、pitch −35°）；
  `imageryLayers[].provider ∈ XYZ|WMTS|TMS|ARCGIS|SINGLE_TILE|ION`，其中 `ION` 需要 `assetId`
  且必须有 token（见 §4.4）；`terrain.enabled` 且 `url` 非空才建 `CesiumTerrainProvider`；
  `scene.maximumScreenSpaceError` 默认 16（越大越省 GPU、越糊）。
- **threejs**：`anchor`（经纬高）是 ENU 局部坐标系原点，双引擎对齐全靠它；
  `renderer.pixelRatioLimit` 默认 2（移动端建议 ≤2，直接决定 fill-rate）；
  `postProcessing.{bloom,outline,ssao}` 是开关，具体实现在 `three/effects.ts`；
  `lod.levels` 是「距离阈值→层级」数组（默认 100m HIGH / 500m MEDIUM / 2000m LOW / 10000m HIDDEN），
  `autoDegradeFps: 30` 与 `autoDegradeMemoryMb: 2048` 是降级触发线。
- **「空白画布」预设**：`BLANK_CANVAS_OVERRIDE` 把 `scene.globeShow` 关掉。**只关地球不够**——
  星空盒/太阳/月亮不一起关，画布上仍残留星空，做不到"什么都没有"。判断当前是否空白态用
  `isBlankCanvas(config)`（只看 `globeShow === false`）。这是踩出来的坑，改默认值时别漏。
- 图层 `engine` 字段决定该图层归哪个渲染内核管，`DOM` 图层与 2D 画布节点不是同一套东西：
  前者是三维对象的分组，后者是 `PageSchema.nodes`。

### 1.2 三维组件实例 SceneComponentInstance

```ts
{ id, sceneId, componentId, componentType?, name?,
  componentConfig: Record<string, unknown>,   // 对应 biz_component.config_schema 的取值
  position: Transform,                        // cartographic | position/rotation/scale
  layerId, sortOrder, visible?, locked? }
```

- `componentType` 是**冗余字段**，让前端不必二次查询组件表就能决定用哪种渲染路径；
  发布校验依赖它（`MODEL_3D` 必须有 `componentConfig.modelUrl`，否则白屏）。
- `Transform` 两套坐标：宏观场景用 `cartographic`（WGS84 经纬高），微观场景用 `position`
  （相对 `threejs.anchor` 的 ENU 米制）。`rotation` 单位是度，`scale` 可为向量或标量。

### 1.3 PageSchema（2D 画布 DSL）

```ts
interface PageSchema {
  version: string; // 当前 '1.0.0'，EMPTY_PAGE_SCHEMA 是这个形状的零值
  nodes: WidgetNode[]; // 画布节点（可含 children）
  events: EventBinding[]; // 事件编排
  variables?: PageVariable[]; // 全局变量声明
  initScript?: string; // 页面初始化脚本
}
```

`WidgetNode`：

| 字段                     | 约束与语义                                                               |
| ------------------------ | ------------------------------------------------------------------------ |
| `id`                     | 运行时定位锚点：DOM 上以 `[data-node-id]` 落地，事件与能力都靠它         |
| `componentId`            | 关联 `biz_component.id`；自定义组件必填                                  |
| `type`                   | `ComponentType` 枚举或自定义字符串；决定 `WidgetRenderer` 取哪个注册组件 |
| `rect`                   | `{x,y,width,height,rotate?,zIndex?}`，单位是**设计稿像素**，不是屏幕像素 |
| `props`                  | 属性取值；运行时数据写在 `props.__data`（`DATA_KEY`）                    |
| `style`                  | 样式覆盖，键值原样落到元素 style                                         |
| `dataBinding`            | 见 §1.4                                                                  |
| `children`               | 容器类组件的子节点；`bindAll` 会递归绑定数据                             |
| `visible/locked/layerId` | 显隐、锁位、所属图层                                                     |

**服务端兜底规则**（`SceneService.normalizeLayout`，读侧与发布快照都走它）：
`version` 缺失补 `'1.0.0'`；`nodes`/`events`/`variables` 非数组时替换为 `[]`；`initScript` 原样透传。
所以「历史数据缺字段」不会崩前端，但也意味着**读侧不能靠 undefined 判断"用户没配过"**。

**版本与迁移策略（当前缺口，说明白）**：`version` 字段存在，但仓库里**没有 `migrateLayout(from,to)`**，
新增字段一律靠"可选 + normalizeLayout 兜底"保持向后兼容。一旦出现破坏性变更（改字段语义、改坐标单位），
必须先补一个纯函数迁移器 + 单测，再改 `EMPTY_PAGE_SCHEMA.version`；不允许靠"数据反正不多"直接改。

### 1.4 数据绑定 DataBinding

```ts
{ dataSourceId?, deviceId?, propertyCode?, staticData?,
  fieldMap?: Record<组件字段, 数据路径>, refreshInterval?, transformScript? }
```

取值优先级与驱动方式（实现在 `data-runtime.ts`）：

| 绑定形态                  | 拉取路径                                            | 驱动方式                                                          |
| ------------------------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| 只有 `staticData`         | 不发请求                                            | 注入一次，**同样执行 fieldMap 与转换脚本**                        |
| `dataSourceId`            | `POST /data-sources/{id}/query`（body 带 fieldMap） | `refreshInterval` 轮询，缺省 5000ms                               |
| `deviceId(+propertyCode)` | `GET /devices/{id}/properties/{code}/latest`        | 实时通道在线 → 推送驱动；断线自动回退轮询，恢复即重订阅并补拉一次 |
| `refreshInterval: 0`      | 同上                                                | 只拉一次兜底，之后纯推送                                          |

- `fieldMap` 的路径语法支持 `a.b[0].c`（`resolveField` → `getByPath`，把 `[n]` 先归一成 `.n`）。
- `transformScript` 入参 `data`、返回值即最终数据；沙箱报错/超时 → **回退原始数据** 并
  `onError('__transform', …)`，一个坏脚本不会卡死整张屏。
- 数据实际写回是 `node.props = { ...node.props, __data }`，并且 `JSON.stringify` 比对后
  **内容未变化就不触发** `onChange`，避免推送风暴打穿渲染。
- 行为变更（迭代 0）：静态数据绑定现在也执行 `fieldMap` 与转换脚本，编辑器预览与运行时不再有双标。

## 2. 组件描述协议

同一套 `ComponentConfigSchema` 服务两件事：驱动属性面板自动表单、告诉事件编排这个组件能发什么事件/能被调什么动作。

```ts
interface ComponentConfigSchema {
  props: PropSchemaField[]; // 属性定义
  emits?: Array<{ name; label; payload? }>; // 组件可触发的事件
  actions?: Array<{ name; label; params?: PropSchemaField[] }>; // 可被调用的动作
  dataFields?: Array<{ key; label; type; required? }>; // 数据接入声明
}
```

`PropSchemaField.type ∈ string|number|boolean|color|select|json|model|image|slider`，
另有 `options`（select 候选）、`min/max/step`、`group`（面板折叠分组）、
`visibleWhen: {key, value}`（依赖字段满足才显示）、`required`、`placeholder`、`description`。

**内置注册表**（`packages/widgets`）与平台元数据的关系：

```ts
interface WidgetDefinition {
  type;
  name;
  category;
  icon; // icon 是内联 SVG path
  defaultRect: WidgetRect;
  defaultProps; // 拖入画布时的初值
  configSchema: ComponentConfigSchema; // 属性面板 Schema
  component: Component; // Vue 组件本体
  dataDriven?: boolean; // 是否由数据驱动
}
```

- 注册流程：`definitions/index.ts` 调 `registerWidget(def)` → 内部 `Map<type, def>` +
  `widgetGroups` 按 `category` 实时聚合（保持同一数组引用）→ 编辑器组件面板渲染 →
  运行时 `WidgetRenderer` 按 `node.type` 取件。
- 内置 17 个：图表 4（折线/柱状/饼/仪表盘）+ UI 13（文本、指标卡、表格、图片、视频、按钮、面板、
  Tab、告警列表、POI 标记、顶栏、进度列表、统计块）。
- **自定义组件源码目前没有执行入口**：`biz_component.sourceCode` 字段存在，但渲染层只查内置注册表。
  类型注释里已明写这点，不许声称"已沙箱化"；真要开放，直接复用 `@dt/data-processor`，
  不要再写一次 `new Function`。

## 3. 事件编排触发模型

### 3.1 事件源与接线

| 事件源       | 接线方法               | 触发条件                                                                          |
| ------------ | ---------------------- | --------------------------------------------------------------------------------- |
| `click`      | `bindDomEvents()`      | 容器内 `[data-node-id]` 元素的 click                                              |
| `dblclick`   | 同上                   | dblclick                                                                          |
| `hover`      | 同上                   | 实际监听 `mouseenter`                                                             |
| `entityPick` | `bindViewer()`         | `viewer.on('click')` 且结果带 `entityId`                                          |
| `dataChange` | `DataRuntime.onChange` | 节点数据**内容真的变了**才 fire（PreviewView 里接回 `fire(nodeId,'dataChange')`） |

接线顺序（`PreviewView.vue`，改动前先看这段）：

```
加载场景 → dataRuntime 构建 → eventRuntime.setBindings(scene.layout.events ?? [])
        → bindDomEvents() → bindViewer() → dataRuntime.attachRealtime(realtime)
```

> 这里曾经写过死的 `setBindings([])`：编辑器配的绑定在预览与发布大屏里**根本不执行**，UI 上还没有任何提示
> （迭代 5.5）。回归由 `e2e/event-binding.spec.ts` 守，且它做的是「走 API 把绑定真写进 DSL 再预览」，
> 不接受注入绑定，否则证不了这条数据路径。

### 3.2 匹配与执行语义

```ts
interface EventBinding {
  id;
  sourceId;
  event;
  actions: EventAction[];
  enabled?;
  remark?;
}
interface EventAction {
  id;
  type: ActionType;
  targetId?;
  params?;
  condition?;
  delay?;
}
```

- 匹配：`fire(sourceId, event)` 取全部 `sourceId+event` 相同且 `enabled !== false` 的绑定，**不是只取一条**。
- 执行：`actions.forEach(a => void this.runAction(a, 0))` —— 每个动作各自异步、**并发启动不串行等待**；
  想要顺序请串 `delay` 或拆到多个绑定。别按"数组顺序=串行完成"来设计脚本。
- `condition`：在沙箱里 `evalExpression`；**报错或超时都按「不放行」处理**（与改造前一致，不会因为一句坏表达式误触发）。
- `delay`：由宿主 `setTimeout` 实现（沙箱内没有定时器）。
- `dispose()`：解绑全部 DOM 监听与 viewer 订阅并清空绑定表。三维实体显隐另有
  `entityVisibility` 状态表，保证「查询可见性」和「调用引擎」不分叉。

### 3.3 九种动作与其参数键名

| ActionType         | params 键                                               | 落地行为                                                         |
| ------------------ | ------------------------------------------------------- | ---------------------------------------------------------------- |
| `CALL_COMPONENT`   | `action`（默认 `refresh`）                              | 向目标 DOM 派发 `dt-action` CustomEvent（组件自行响应）          |
| `TOGGLE_VISIBLE`   | —                                                       | 2D 节点翻 `visible` 并改 `display`；找不到节点则当作三维实体取反 |
| `CAMERA_FLY_TO`    | `view{longitude,latitude,height,heading?,pitch?,roll?}` | `viewer.flyTo(view)`                                             |
| `HIGHLIGHT_ENTITY` | `color?`（默认 `#ffcc00`）、`clear?`                    | `viewer.highlight/clearHighlight`                                |
| `OPEN_PANEL`       | —                                                       | 目标元素 toggle `dt-panel-open` 类                               |
| `NAVIGATE`         | `url`                                                   | `window.open(url,'_blank','noopener')`                           |
| `REQUEST_API`      | `url`、`method?`、`body?`、`resultVariable?`            | 经宿主 `request` 调用；失败**静默**，可写结果变量                |
| `SET_VARIABLE`     | `variable`、`value`                                     | `ctx.setVar`                                                     |
| `RUN_SCRIPT`       | `script`                                                | 交给沙箱 `runScript`，日志转发宿主控制台                         |

### 3.4 沙箱能力与配额

| 执行类型     | 超时（`SANDBOX_TIMEOUT`） | 线程                          | 说明                      |
| ------------ | ------------------------- | ----------------------------- | ------------------------- |
| `transform`  | 500ms                     | 共享                          | 数据转换，入参 `data`     |
| `expression` | 200ms                     | 共享                          | 条件表达式求值            |
| `script`     | 3000ms                    | 独占，超时即 terminate 并重建 | 事件脚本，可用 `ctx` 能力 |

能力白名单共 17 项（`protocol.ts` 的 `CAPABILITY_ALLOWLIST` 与 `capabilities.ts` 的实现**双处登记**，
少一处就在运行期被拒）：`viewer.{flyTo,flyToEntity,getCameraView,highlight,clearHighlight,
setEntityVisible,stats}`、`nodes.{get,list,setVisible,toggle}`、`component.call`、`panel.open`、
`getVar`、`setVar`、`request`（仅同源 `/api`、`/static`）、`openUrl`、`log`。

作者必知的环境限制（`SCRIPT_ENV_NOTES`，脚本编辑器内直接展示，5 条）：

1. 取值类能力异步必须 `await`；调用类不 await 也会执行，只是不等结果。
2. 沙箱内无 `setTimeout/setInterval`，延时用动作的 `delay`。
3. `ctx.variables` 是执行开始时快照：读同步、写异步回传。
4. 事件脚本独占线程并被超时硬中断，不影响同期其它脚本；转换与表达式共享线程。
5. 能力返回值一律纯 JSON：`props`/`viewer` 实例不跨边界。

**纵深防御的实测结论**（e2e `sandbox-runtime.spec.ts`）：拼接绕过（`const n='win'+'dow'; this[n]`）
能躲过正则守卫，但拿不到东西 —— 返回 `undefined` 且 `Object.getPrototypeOf(this) === null`。
守卫只是第一层，Worker realm 遮蔽才是兜底；两层都要保留。

## 4. 双引擎装配与坐标对齐

### 4.1 装配顺序

```
TwinViewer.init()
 ├─ CesiumEngine：Viewer + 影像图层（imagery.ts 按 provider 分流）+ 地形 + 3D Tiles（tileset.ts）
 ├─ ThreeEngine：alpha:true 渲染器叠加在 Cesium canvas 之上，pointer-events:none
 ├─ CameraSync（逐帧）：把 Cesium 相机映射到 Three 相机（详见下方）
 ├─ Picker（统一拾取）：挂在容器上，Three 优先、Cesium 兜底
 └─ PerformanceMonitor：每秒汇总 fps/memoryMb/drawCalls/triangles/entityCount → PerfStats
```

**渲染循环是 TwinViewer 自己的 `requestAnimationFrame`**（`startLoop`），不是挂在 Cesium 的
postRender 上；循环里带四个不同频率的子调度，这是设好的而不是“逐帧全跑”：

| 循环内任务                       | 频率                            | 说明                                  |
| -------------------------------- | ------------------------------- | ------------------------------------- |
| `cameraSync.sync()` + Three 渲染 | 每帧                            | 保证两 canvas 对齐                    |
| `updateLod()`                    | 累计 ≥ 200ms                    | 避免逐帧抖动，**LOD 确实被消费**      |
| `syncAttachedPois()`             | 累计 ≥ 100ms（仅有附属 POI 时） | 让绑在模型上的 POI 跟上拖拽/旋转/换模 |
| `monitor.tick(dt)`               | 每帧                            | FPS/内存采样                          |
| `camera-change` 事件             | 累计 ≥ 100ms                    | 向业务层节流播报相机（不是每帧 emit） |

对外出口只有 `index.ts` 里那 8 个运行期符号（`TwinViewer`、`CoordinateTransform`、`ModelLoader`、
`LodController`、`PerformanceMonitor`、`RoamController`、`EffectFactory`、`createDefaultEngineConfig`）
及其类型，签名与平台前端约定一致，**不可随意改**。

### 4.2 对齐不是“共享矩阵”（此处易写错）

`CameraSync` **不**把 Cesium 的 view/projection 矩阵直接抓给 Three：它先按锚点算好 ENU 逆矩阵，
把相机**位置**走 `applyMatrix4(enuInv)`、**方向与 up** 只走 3x3 旋转（w=0 语义）后归一，再 `lookAt`；
透视参数则是从 Cesium 的 `PerspectiveFrustum` 取 `fov/aspect/near/far` 赋给 Three 相机并
`updateProjectionMatrix()`。锚点变了要 `setAnchor()` 重算逆矩阵。

> 两个 canvas 能叠得住，靠的是“两套参数映射到同一个视锥”，不是共享一份矩阵。README 原先写的
> “同步视图/投影矩阵”的说法不准，已同步改掉。

拾取也不是“同时问两个引擎”：`Picker` 优先用 Three raycaster，命中则 `engine = THREE`；
**没命中才回退** Cesium `scene.pick`（Entity / Cesium3DTilesetFeature），并附带该屏幕点的地理坐标。
因为 Three 画布 `pointer-events: none`，所有指针事件都落在容器上，所以只有 `Picker` 一个入口
（`click` / `dblclick` / `pointermove`），不存在两套事件系统抢入口。

### 4.3 坐标与释放

- `CoordinateTransform` 做 ECEF ↔ 局部（以 `threejs.anchor` 为原点）换算；单测验证锚点往返误差亚毫米、
  10km 量级不爆炸（`packages/rendering-engine` 31 个用例之一）。
- 资源释放走 `utils/dispose.ts`；切换场景/退出预览必须显式 dispose（取消 rAF、`Picker.detach()`、
  释放 WebGL 上下文与 Cesium DataSource），否则上下文泄漏（迭代 3 待补内存回归）。
- 循环里的 `dt` 被 `Math.min(0.1, …)` 封顶：标签页休眠后回来，不会一帧算出几秒的位移。
- Cesium 的数学部分（Cartesian3/Cartographic/Transforms/Matrix4）**在 Node 里可直接跑**，
  所以坐标换算适合做纯单测，不需要 jsdom 或 GL。

### 4.4 模型与特效

- `ModelLoader`：按扩展名分流 `.fbx → FBXLoader`，其余走 `GLTFLoader` 且接了
  `setDRACOLoader` / `setKTX2Loader`（对应 `public/draco`、`public/basis` 的 wasm 转码器）。
- `EffectFactory` 提供特效构造；LOD 由 `LodController` 按 §1.1 的阈值切层级。
- 静态资源的 MIME 与不可变缓存由后端 `main.ts` 的 `/static` 负责（`.wasm` 必须是
  `application/wasm`，否则流式编译失败）。

### 4.5 Cesium Ion（令牌链路与回退）

长期令牌只存在于服务端 `CESIUM_ION_TOKEN`；对外只发**单资产、短时效**的 endpoint
（2026-09-23 实现，2026-09-28 真跑上游通过）。

| 环节   | 位置                                                              | 要点                                                                                                                                                        |
| ------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 签发   | `widget-server/src/modules/cesium-ion/`                           | 拿长期令牌请 Ion 的 `/assets/{id}/endpoint`，原样透传 `type`/`url`/`accessToken`/`externalType`/`options`（字段是 camelCase，不是 `access_token`/`target`） |
| 缓存   | Redis `cesium-ion:asset-token:<assetId>`                          | TTL = min(配置上限, 令牌 exp − 余量)；**算出 ≤ 0 就不写缓存**，避免过期令牌被永久缓存                                                                       |
| 重试   | 同上，`UPSTREAM_ATTEMPTS = 2`                                     | 只对**网络层失败**重试一次（本机实测首次连接偶发 1s 内超时、紧接着就通）；4xx/5xx 不重试                                                                    |
| 白名单 | `SceneService.listPublishedIonAssetIds()` + 免登录路由            | 只允许该已发布场景**当前真会加载**的 ION 图层（`show !== false`），否则 403/`50022`                                                                         |
| 消费   | `imagery.ts` 的 ION 分支 + `TwinViewerOptions.resolveIonEndpoint` | 拿整份 endpoint 自己选 provider：`externalType==='BING'` → `BingMapsImageryProvider`；有 `url`+`accessToken` → `TileMapServiceImageryProvider`              |
| 无回退 | 已删除 `VITE_CESIUM_TOKEN`（含 `env.d.ts` 与 `.env.example`）     | 拿不到 endpoint 就**跳过该图层并告警**；不再回退到长期令牌（2026-09-28）                                                                                    |

**为什么要回传整份 endpoint，而不是只给一枚短期令牌**（真跑发现，靠文档猜不出来）：
ion 的 `accessToken` **只能用于访问 `url` 下的资产服务**，拿它再去请求
`api.cesium.com/v1/assets/{id}/endpoint` 会被拒（实测 401，header 与 query 两种带法都不行）。
而 Cesium 1.145 的 `IonImageryProvider.fromAssetId(assetId, { accessToken })` 内部正是这么做的
（ConstructorOptions 只有 `accessToken`/`server`，无法注入已解析的 endpoint），所以那条路走不通。
另外，第三方托管资产（`externalType: 'BING'`）根本不给 `url`/`accessToken`，只给
`options: { key, url, mapStyle }`，所以也不能假设“一定有 accessToken”。

设计上的两个取舍：一是**失败不阻断大屏**（底图令牌拿不到就跳图层，而不是让整屏白屏）；
二是**不把令牌写进场景 DSL**（`ImageryLayerConfig` 只有 `assetId`，运行时现取），
否则一枚长期令牌会随快照泄给所有访客。

仍缺：地形与 3D Tiles 还没接这套 endpoint 分派（本次只改了影像；地形只有
`CesiumTerrainProvider.fromUrl`）。已不再缺：`VITE_CESIUM_TOKEN` 回退路径已于 2026-09-28 删除，
所以“长期令牌不下发浏览器”现在是无条件成立的（`TwinViewerOptions.ionToken` 仅作为其他 Ion
资产类型的过渡入口保留，ION 影像已不读它）。见迭代清单 2.2。

## 5. 编辑侧：状态、撤销重做与布局内核

- 编辑器状态在 `stores/editor.ts`（节点/事件/变量/引擎配置），保存走
  `PUT /scenes/{id}`（`components`+`layout` 全量覆盖）或 `PATCH /scenes/{id}`（局部）。
- 撤销重做 `useUndoRedo`：合并窗内同 `mergeKey` 才合并，**且只允许在栈顶合并**；
  非栈顶一律「截断 redo 分支 + 追加」（迭代 5.2 修掉的真实缺陷，e2e 第三条用例守着）。
- 拖拽/吸附/缩放走 `@dt/layout-engine`：`core` 是纯函数（可单测，16 个用例），`vue` 适配 DOM 事件。
- **已知缺陷（未修，会改变手感所以挂着）**：`WidgetCanvasLayer` 只把 `{x,y}` 传给 `alignRect`，
  宽高按 0 参与计算 ⇒ 中心线/右边对齐等价于左边。修法是把节点真实宽高传进去，需产品确认手感。

## 6. 校验与错误语义（发布链路）

发布前 `validateBeforePublish` 的四条硬规则（返回错误数组，非零即拒，业务码 `SCENE_VALIDATE_FAILED`）：

1. `cesium.enabled` 与 `threejs.enabled` 至少一个为真；
2. 启用 Cesium 时 `imageryLayers` 不能为空；
3. `components` 与 `layout.nodes` 同时为空 ⇒ 「场景内容为空」；
4. `componentType === 'MODEL_3D'` 必须有 `componentConfig.modelUrl`（否则运行时白屏）。

发布副作用：写 `biz_scene_version`（`versionNo` 递增）+ `publishVersion` 前移 +
**`publishToken` 只在首次生成、之后恒定**（保证已分享链接不因重新发布而失效，e2e 已钉住）。
快照结构 `{ config, components, layout }`，回滚按 `versionNo` 取回整份。

## 7. 已知缺口与外部决策（指向，不复述）

| 项                                   | 处置                               | 出处                               |
| ------------------------------------ | ---------------------------------- | ---------------------------------- |
| OpenLayers 二三维联动                | **决定补做**                       | 迭代 2.3 / 对账表 D-12             |
| Yjs 多人协同（含 undo 栈改造）       | **决定补做**                       | 迭代 2.1 / 对账表 D-13             |
| Ion token 服务端保管（Redis）        | **已实现签发链路**（上游真跑待验） | 迭代 2.2 / 对账表 D-14 / 本文 §4.5 |
| 视锥剔除、业务 Worker 并行、内存回归 | 排期                               | 迭代 3                             |
| 画布 DSL 无迁移器                    | 破坏性变更前必补                   | 本文 §1.3                          |
| 自定义组件 `sourceCode` 无执行入口   | 待开放                             | 本文 §2 / 对账表 D-18              |
