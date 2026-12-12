/**
 * 编辑器对渲染内核纯三维 API 的薄封装。
 * 聚焦只在 entity-ready 之后调用 fitToEntity，不在占位体或 entity-added 上消耗。
 */
import type { EngineConfig } from '@dt/shared-types';
import type { TwinViewer } from '@dt/rendering-engine';

export function isPure3D(config: EngineConfig | undefined): boolean {
  if (!config) return false;
  return config.cesium.enabled === false && config.threejs.enabled !== false;
}

/** 纯三维空白区的指针交给 Orbit，不能再当成 2D 框选或画布滚轮。2D 组件不在 three 层内。 */
export function eventHitsPure3DLayer(
  target: EventTarget | null,
  threeLayer: HTMLElement | null,
  config: EngineConfig | undefined,
): boolean {
  if (!isPure3D(config) || !threeLayer || !(target instanceof Node)) return false;
  return threeLayer.contains(target);
}

export function configurePure3D(viewer: TwinViewer, config: EngineConfig): void {
  const pure = isPure3D(config);
  viewer.setPointerEnabled(pure);
  viewer.setGroundGridVisible(pure);
}

export function fitModel(viewer: TwinViewer, id: string): boolean {
  return viewer.fitToEntity(id, 1.2);
}

export function frameModels(viewer: TwinViewer): boolean {
  return viewer.frameScene();
}

export function readGroundSnap(viewer: TwinViewer, id: string) {
  return viewer.getGroundSnap(id);
}

export function readModelState(viewer: TwinViewer, id: string) {
  return viewer.getModelState(id);
}
