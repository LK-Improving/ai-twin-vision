/**
 * @dt/rendering-engine — 双引擎渲染内核统一出口。
 *
 * 对外公共 API（签名与平台前端约定一致，不可更改）：
 *   TwinViewer / TwinViewerOptions / TwinEventName / PickResult / PerfStats
 *   CoordinateTransform / ModelLoader / LodController / PerformanceMonitor
 *   RoamController / EffectFactory / createDefaultEngineConfig
 */

import { DEFAULT_ENGINE_CONFIG } from '@dt/shared-types';
import type { EngineConfig, PerfStats } from '@dt/shared-types';

export { TwinViewer } from './core/twin-viewer';
export type { TwinViewerOptions, TwinEventName, PickResult } from './core/twin-viewer';
// Ion 短期 endpoint 解析器：应用侧注入，避免长期令牌进浏览器（对账表 D-14）
export type { IonEndpointResolver } from './cesium/imagery';

export { CoordinateTransform, batchLocalToCartographic } from './fusion/coordinate';
export { ModelLoader, MODEL_DECODER_PATHS } from './three/model-loader';
export type { ModelLoadOptions, ModelFormat, ParsedModel } from './three/model-loader';
export { createModelPreviewSession } from './three/model-preview-session';
export { SandboxSession, getSandboxContextCount } from './three/sandbox-session';
export type {
  SandboxModel,
  SandboxPick,
  SandboxPointerEvent,
  SandboxSessionOptions,
  SandboxView,
  SandboxLoader,
} from './three/sandbox-session';
export type {
  ModelPreviewSession,
  ModelPreviewSessionOptions,
  ModelPreviewSourceResult,
} from './three/model-preview-session';
export { probeTileset } from './cesium/tileset-probe';
export type { TilesetProbe } from './cesium/tileset-probe';
export type { ModelMetrics } from './three/model-metrics';
export type { ModelBounds } from './three/framing';
export { LodController } from './three/lod-controller';
export type { LodDetail } from './three/lod-controller';
export { PerformanceMonitor } from './perf/monitor';
export { RoamController } from './interaction/roam';
export type { RoamStartOptions } from './interaction/roam';
export { EffectFactory } from './three/effects';
export type { EffectType } from './three/effects';

export { OlOverviewMap } from './ol/overview-map';
export type { OlOverviewMapOptions, OverviewCamera, OverviewView } from './ol/overview-map';
export {
  extractOverviewPois,
  prepareOverviewPoiProjection,
  resolvePoiCartographic,
  resolveOverviewBaseTileUrl,
  toOlCoordinate,
  fromOlCoordinate,
  buildFlyToViewForPoi,
} from './ol/poi-projection';
export type { OverviewPoiItem, ExtractOverviewPoisOptions } from './ol/poi-projection';

export type { PerfStats } from '@dt/shared-types';

/** 创建一份独立的默认引擎配置副本（避免修改共享常量） */
export function createDefaultEngineConfig(): EngineConfig {
  return JSON.parse(JSON.stringify(DEFAULT_ENGINE_CONFIG)) as EngineConfig;
}
