import * as THREE from 'three';
import { fromLonLat, toLonLat } from 'ol/proj';
import type {
  CameraView,
  Cartographic,
  EngineConfig,
  SceneComponentInstance,
  SceneLayer,
} from '@dt/shared-types';
import { ComponentType } from '@dt/shared-types';
import { CoordinateTransform } from '../fusion/coordinate';

/** 二维总览地图上展示的 POI 数据结构（与三维场景同源） */
export interface OverviewPoiItem {
  id: string;
  name: string;
  label: string;
  color: string;
  longitude: number;
  latitude: number;
  height: number;
  visible: boolean;
  componentId?: string;
}

export interface ExtractOverviewPoisOptions {
  /** 微观 ENU 局部坐标换算 WGS84 时使用的地理锚点 */
  anchor?: Cartographic;
  /** 是否包含 visible === false 的隐藏 POI，默认 false */
  includeHidden?: boolean;
  /** 场景图层配置：若 POI 所属 layerId 对应图层不可见，则与三维一致将其隐藏 */
  layers?: readonly Pick<SceneLayer, 'id' | 'visible'>[];
  /**
   * 引擎实时解算出的 POI 坐标映射（用于绑定/自动吸附到三维模型的 POI，
   * 保证模型移动后或仅配 parentId+localOffset 时二三维坐标一致）。
   */
  resolvedPositions?: ReadonlyMap<string, Cartographic> | Record<string, Cartographic>;
}

function isValidLonLat(longitude: unknown, latitude: unknown): boolean {
  return (
    typeof longitude === 'number' &&
    typeof latitude === 'number' &&
    Number.isFinite(longitude) &&
    Number.isFinite(latitude) &&
    Math.abs(longitude) <= 180 &&
    Math.abs(latitude) <= 90
  );
}

function normalizeHeight(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function getResolvedPosition(
  resolvedPositions: ExtractOverviewPoisOptions['resolvedPositions'],
  id: string,
): Cartographic | undefined {
  if (!resolvedPositions) return undefined;
  if (resolvedPositions instanceof Map) return resolvedPositions.get(id);
  return (resolvedPositions as Record<string, Cartographic>)[id];
}

/**
 * 解析单个 POI 组件的 WGS84 坐标，与 TwinViewer.addPoiEntity 共享同一解析口径：
 * 1. position.cartographic
 * 2. componentConfig.longitude / latitude / height
 * 3. position.position（局部 ENU，需提供有效 anchor）
 */
export function resolvePoiCartographic(
  comp: Pick<SceneComponentInstance, 'position' | 'componentConfig'>,
  anchor?: Cartographic,
): Cartographic | null {
  const carto = comp.position?.cartographic;
  if (carto && isValidLonLat(carto.longitude, carto.latitude)) {
    return {
      longitude: carto.longitude,
      latitude: carto.latitude,
      height: normalizeHeight(carto.height),
    };
  }

  const cfg = comp.componentConfig ?? {};
  if (isValidLonLat(cfg.longitude, cfg.latitude)) {
    return {
      longitude: cfg.longitude as number,
      latitude: cfg.latitude as number,
      height: normalizeHeight(cfg.height),
    };
  }

  const local = comp.position?.position;
  if (
    local &&
    anchor &&
    isValidLonLat(anchor.longitude, anchor.latitude) &&
    typeof local.x === 'number' &&
    typeof local.y === 'number' &&
    typeof local.z === 'number' &&
    Number.isFinite(local.x) &&
    Number.isFinite(local.y) &&
    Number.isFinite(local.z)
  ) {
    return CoordinateTransform.localToWgs84(new THREE.Vector3(local.x, local.y, local.z), {
      longitude: anchor.longitude,
      latitude: anchor.latitude,
      height: normalizeHeight(anchor.height),
    });
  }

  return null;
}

/**
 * 从场景组件列表中提取可供 OpenLayers 二维总览展示的 POI 列表。
 * 保证与三维场景展示同一批可见且坐标合法的 POI（同步图层可见性与模型绑定坐标）。
 */
export function extractOverviewPois(
  components: readonly SceneComponentInstance[],
  options: ExtractOverviewPoisOptions = {},
): OverviewPoiItem[] {
  const includeHidden = options.includeHidden ?? false;
  const hiddenLayerIds = new Set<string>();
  if (options.layers) {
    for (const layer of options.layers) {
      if (layer && layer.visible === false) hiddenLayerIds.add(layer.id);
    }
  }

  const out: OverviewPoiItem[] = [];

  for (const comp of components) {
    if ((comp.componentType ?? '') !== ComponentType.POI) continue;
    const layerVisible = !comp.layerId || !hiddenLayerIds.has(comp.layerId);
    const visible = comp.visible !== false && layerVisible;
    if (!includeHidden && !visible) continue;

    const resolved = getResolvedPosition(options.resolvedPositions, comp.id);
    const carto =
      resolved && isValidLonLat(resolved.longitude, resolved.latitude)
        ? {
            longitude: resolved.longitude,
            latitude: resolved.latitude,
            height: normalizeHeight(resolved.height),
          }
        : resolvePoiCartographic(comp, options.anchor);
    if (!carto) continue;

    const cfg = comp.componentConfig ?? {};
    const label =
      typeof cfg.label === 'string' && cfg.label.trim()
        ? cfg.label.trim()
        : comp.name?.trim() || comp.id;
    const color = typeof cfg.color === 'string' && cfg.color.trim() ? cfg.color.trim() : '#00eaff';

    out.push({
      id: comp.id,
      name: comp.name?.trim() || label,
      label,
      color,
      longitude: carto.longitude,
      latitude: carto.latitude,
      height: carto.height,
      visible,
      componentId: comp.componentId,
    });
  }

  return out;
}

/**
 * 从场景引擎配置中提取可用的 XYZ 瓦片底图 URL。
 * 仅复用已启用且 provider === 'XYZ' 的影像层；若未配置则返回 null（使用内置离线经纬网底图）。
 */
export function resolveOverviewBaseTileUrl(config?: EngineConfig | null): string | null {
  const layers = config?.cesium?.imageryLayers;
  if (!Array.isArray(layers)) return null;
  for (const layer of layers) {
    if (layer && layer.show !== false && layer.provider === 'XYZ' && layer.url?.trim()) {
      return layer.url.trim();
    }
  }
  return null;
}

/** WGS84（EPSG:4326）→ OpenLayers Web Mercator（EPSG:3857） */
export function toOlCoordinate(longitude: number, latitude: number): [number, number] {
  const [x, y] = fromLonLat([longitude, latitude]);
  return [x, y];
}

/** OpenLayers Web Mercator（EPSG:3857）→ WGS84（EPSG:4326） */
export function fromOlCoordinate(coord: readonly number[]): {
  longitude: number;
  latitude: number;
} {
  const [longitude, latitude] = toLonLat([coord[0] ?? 0, coord[1] ?? 0]);
  return { longitude, latitude };
}

/**
 * 根据 POI 经纬高生成三维相机定位视角（供仅支持 flyTo(cameraPos) 的回退路径使用）。
 * 以目标 POI 为注视点，相机在正南方向按俯角 -45°、斜距 range 回退，
 * 确保目标 POI 落在视口中央而非正下方盲区。
 */
export function buildFlyToViewForPoi(
  poi: Pick<OverviewPoiItem, 'longitude' | 'latitude' | 'height'>,
  range = 450,
): Partial<CameraView> {
  const h = normalizeHeight(poi.height);
  const safeRange = Math.max(range, 100);
  const pitchDeg = -45;
  const rad = (Math.abs(pitchDeg) * Math.PI) / 180;
  const horizontalOffsetMeters = safeRange * Math.cos(rad);
  const verticalOffsetMeters = safeRange * Math.sin(rad);
  const latOffsetDeg = horizontalOffsetMeters / 111320;
  const cameraLat = Math.max(-89.9, Math.min(89.9, poi.latitude - latOffsetDeg));

  return {
    longitude: poi.longitude,
    latitude: cameraLat,
    height: Math.max(Math.round(h + verticalOffsetMeters), 120),
    heading: 0,
    pitch: pitchDeg,
    roll: 0,
  };
}
