import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import TileLayer from 'ol/layer/Tile.js';
import VectorLayer from 'ol/layer/Vector.js';
import Graticule from 'ol/layer/Graticule.js';
import XYZ from 'ol/source/XYZ.js';
import VectorSource from 'ol/source/Vector.js';
import { Style, Circle as CircleStyle, Fill, Stroke, Text as TextStyle } from 'ol/style.js';
import { defaults as defaultControls } from 'ol/control/defaults.js';
import { defaults as defaultInteractions } from 'ol/interaction/defaults.js';
import Interaction from 'ol/interaction/Interaction.js';
import { unByKey } from 'ol/Observable.js';
import type { EventsKey } from 'ol/events.js';
import { isEmpty as isEmptyExtent } from 'ol/extent.js';
import { fromOlCoordinate, toOlCoordinate, type OverviewPoiItem } from './poi-projection';

export interface OlOverviewMapOptions {
  /** 挂载容器 */
  container: HTMLElement;
  /** 初始 POI 列表（与三维场景同源） */
  pois?: OverviewPoiItem[];
  /** 无 POI 时的默认中心点（WGS84） */
  initialCenter?: { longitude: number; latitude: number; zoom?: number };
  /**
   * 可选 XYZ 底图瓦片模板 URL；留空时仅渲染离线经纬网底图，
   * 确保内网 / 无外网环境下也能稳定出图。
   */
  tileUrl?: string | null;
  /** 点击二维 POI 时的回调（上层据此定位三维场景） */
  onSelectPoi?: (poi: OverviewPoiItem) => void;
}

/** 地表注视点与其比例尺（地面米 / CSS 像素），不是相机位置。 */
export interface OverviewView {
  longitude: number;
  latitude: number;
  metersPerPixel: number;
}

export interface OverviewCamera {
  readonly hasOverviewCamera: boolean;
  getOverviewView(): OverviewView | null;
  setOverviewView(view: OverviewView): boolean;
  onOverviewCameraChange(handler: () => void): () => void;
}

const DEFAULT_CENTER = { longitude: 116.3974, latitude: 39.9093, zoom: 12 };
const MERCATOR_MAX_LATITUDE = 85.05112878;
const METERS_PER_DEGREE = (6378137 * Math.PI) / 180;

function latitudeScale(latitude: number): number {
  return Math.cos((Math.PI / 180) * latitude);
}

function sameCameraView(a: OverviewView, b: OverviewView): boolean {
  const deltaLongitude = ((((a.longitude - b.longitude) % 360) + 540) % 360) - 180;
  const distance =
    METERS_PER_DEGREE *
    Math.hypot(deltaLongitude * latitudeScale(b.latitude), a.latitude - b.latitude);
  return (
    distance <= b.metersPerPixel / 4 &&
    Math.abs(a.metersPerPixel - b.metersPerPixel) <= b.metersPerPixel * 0.001
  );
}

/**
 * OpenLayers 二维总览地图适配层（阶段 5 / D-12 首版）。
 *
 * 职责边界：
 * - 与三维场景展示同一批 POI（WGS84 → EPSG:3857 投影一致）；
 * - 点击二维 POI 触发 onSelectPoi，由上层定位三维场景；
 * - 管理全部 OpenLayers 图层、要素、事件与 ResizeObserver，destroy() 幂等彻底释放。
 * - 绑定相机时同步地表中心与比例尺；二维地图保持北向朝上。
 */
export class OlOverviewMap {
  private readonly container: HTMLElement;
  private readonly map: OlMap;
  private readonly view: View;
  private readonly vectorSource: VectorSource<Feature<Point>>;
  private readonly vectorLayer: VectorLayer<VectorSource<Feature<Point>>>;
  private readonly onSelectPoi?: (poi: OverviewPoiItem) => void;
  private readonly initialCenter: { longitude: number; latitude: number; zoom: number };

  private readonly poiMap = new Map<string, OverviewPoiItem>();
  private readonly styleCache = new Map<string, Style>();
  private eventKeys: EventsKey[] = [];
  private resizeObserver: ResizeObserver | null = null;
  private selectedId: string | null = null;
  private disposed = false;
  private camera: OverviewCamera | null = null;
  private unbindCamera: (() => void) | null = null;
  private lastCameraView: OverviewView | null = null;
  private viewFrame: number | null = null;
  private applyingCamera = false;

  constructor(options: OlOverviewMapOptions) {
    this.container = options.container;
    this.onSelectPoi = options.onSelectPoi;
    this.initialCenter = {
      longitude: options.initialCenter?.longitude ?? DEFAULT_CENTER.longitude,
      latitude: options.initialCenter?.latitude ?? DEFAULT_CENTER.latitude,
      zoom: options.initialCenter?.zoom ?? DEFAULT_CENTER.zoom,
    };

    this.vectorSource = new VectorSource<Feature<Point>>();
    this.vectorLayer = new VectorLayer({
      source: this.vectorSource,
      style: (feature) => this.resolveFeatureStyle(feature as Feature<Point>),
      zIndex: 20,
    });

    const layers: Array<TileLayer<XYZ> | Graticule | VectorLayer<VectorSource<Feature<Point>>>> =
      [];

    if (options.tileUrl?.trim()) {
      layers.push(
        new TileLayer({
          source: new XYZ({
            url: options.tileUrl.trim(),
            crossOrigin: 'anonymous',
          }),
          zIndex: 0,
        }),
      );
    }

    // 轻量暗色经纬网兜底：即使离线或外部瓦片加载失败，仍有清晰的地理坐标参考
    layers.push(
      new Graticule({
        strokeStyle: new Stroke({
          color: 'rgba(56, 189, 248, 0.22)',
          width: 1,
          lineDash: [3, 4],
        }),
        showLabels: true,
        wrapX: false,
        lonLabelStyle: new TextStyle({
          font: '11px monospace',
          fill: new Fill({ color: 'rgba(148, 163, 184, 0.8)' }),
        }),
        latLabelStyle: new TextStyle({
          font: '11px monospace',
          fill: new Fill({ color: 'rgba(148, 163, 184, 0.8)' }),
        }),
        zIndex: 10,
      }),
    );

    layers.push(this.vectorLayer);

    this.view = new View({
      center: toOlCoordinate(this.initialCenter.longitude, this.initialCenter.latitude),
      zoom: this.initialCenter.zoom,
      minZoom: 2,
      maxZoom: 19,
      enableRotation: false,
    });

    this.map = new OlMap({
      target: this.container,
      layers,
      view: this.view,
      // 不使用带延迟定时器的默认滚轮，避免上一手势打断随后发起的 POI 飞行。
      interactions: defaultInteractions({ mouseWheelZoom: false }).extend([
        new Interaction({
          handleEvent: (event) => {
            if (event.type !== 'wheel') return true;
            const wheel = event.originalEvent as WheelEvent;
            if (!wheel.deltaY) return true;
            wheel.preventDefault();
            const pixels =
              wheel.deltaY * (wheel.deltaMode === 1 ? 40 : wheel.deltaMode === 2 ? 300 : 1);
            this.view.cancelAnimations();
            this.view.adjustZoom(Math.max(-1, Math.min(1, -pixels / 180)), event.coordinate);
            return false;
          },
        }),
      ]),
      controls: defaultControls({
        attribution: false,
        rotate: false,
        zoom: false,
      }),
    });

    this.bindEvents();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.disposed) this.map.updateSize();
      });
      this.resizeObserver.observe(this.container);
    }

    if (options.pois?.length) {
      this.setPois(options.pois, { fit: true });
    }
  }

  private bindEvents(): void {
    const clickKey = this.map.on('singleclick', (evt) => {
      if (this.disposed) return;
      const hit = this.map.forEachFeatureAtPixel(
        evt.pixel,
        (feature) => feature as Feature<Point>,
        { hitTolerance: 8 },
      );
      if (!hit) return;
      const id = String(hit.getId() ?? '');
      const poi = this.poiMap.get(id);
      if (!poi) return;
      this.setSelectedPoi(id);
      this.onSelectPoi?.(poi);
    });

    const moveKey = this.map.on('pointermove', (evt) => {
      if (this.disposed || evt.dragging) return;
      const hit = this.map.hasFeatureAtPixel(evt.pixel, { hitTolerance: 8 });
      this.container.style.cursor = hit ? 'pointer' : '';
    });

    const centerKey = this.view.on('change:center', () => this.scheduleCameraUpdate());
    const resolutionKey = this.view.on('change:resolution', () => this.scheduleCameraUpdate());
    this.eventKeys.push(clickKey, moveKey, centerKey, resolutionKey);
  }

  connectCamera(camera: OverviewCamera | null): void {
    const next = camera?.hasOverviewCamera ? camera : null;
    if (this.disposed || this.camera === next) return;
    this.unbindCamera?.();
    this.unbindCamera = null;
    this.camera = null;
    this.lastCameraView = null;
    this.cancelViewMove();
    if (!next) return;
    this.camera = next;
    this.unbindCamera = next.onOverviewCameraChange(() => this.syncFromCamera());
    this.syncFromCamera();
  }

  /** 定位 POI 时让独立的三维飞行动画接管，不把上一帧地图手势写回相机。 */
  cancelViewMove(): void {
    if (this.viewFrame !== null) cancelAnimationFrame(this.viewFrame);
    this.viewFrame = null;
    this.view.cancelAnimations();
  }

  private scheduleCameraUpdate(): void {
    if (!this.camera || this.disposed || this.applyingCamera || this.viewFrame !== null) return;
    this.viewFrame = requestAnimationFrame(() => {
      try {
        const camera = this.camera;
        const center = this.view.getCenter();
        const resolution = this.view.getResolution();
        if (!camera || !center || !resolution) return;
        const location = fromOlCoordinate(center);
        const view = { ...location, metersPerPixel: resolution * latitudeScale(location.latitude) };
        if (camera.setOverviewView(view)) {
          // 记录地图请求值。若相机做了裁剪，手势结束后允许实际视图回推一次，应用过程不会反向写回。
          this.lastCameraView = view;
        }
      } finally {
        this.viewFrame = null;
      }
    });
  }

  private syncFromCamera(): void {
    if (this.viewFrame !== null || this.view.getInteracting() || this.view.getAnimating()) return;
    const view = this.camera?.getOverviewView();
    if (!view || (this.lastCameraView && sameCameraView(view, this.lastCameraView))) return;
    this.lastCameraView = view;
    const latitude = Math.max(
      -MERCATOR_MAX_LATITUDE,
      Math.min(MERCATOR_MAX_LATITUDE, view.latitude),
    );
    const resolution = this.view.getConstrainedResolution(
      view.metersPerPixel / latitudeScale(latitude),
    );
    const center = this.view.getConstrainedCenter(
      toOlCoordinate(view.longitude, latitude),
      resolution,
    );
    // OpenLayers 的属性变更同步派发；只屏蔽这次写入，不用延时锁吞掉下一次用户输入。
    this.applyingCamera = true;
    try {
      this.view.setResolution(resolution);
      this.view.setCenter(center);
    } finally {
      this.applyingCamera = false;
    }
  }

  private resolveFeatureStyle(feature: Feature<Point>): Style {
    const id = String(feature.getId() ?? '');
    const color = String(feature.get('color') ?? '#00eaff');
    const label = String(feature.get('label') ?? '');
    const selected = this.selectedId !== null && this.selectedId === id;
    const cacheKey = `${color}|${label}|${selected ? '1' : '0'}`;

    const cached = this.styleCache.get(cacheKey);
    if (cached) return cached;

    const style = new Style({
      image: new CircleStyle({
        radius: selected ? 9 : 6,
        fill: new Fill({ color }),
        stroke: new Stroke({
          color: selected ? '#ffffff' : '#03101f',
          width: selected ? 3 : 2,
        }),
      }),
      text: label
        ? new TextStyle({
            text: label,
            offsetY: selected ? -17 : -14,
            font: selected
              ? '600 12px "Microsoft YaHei", "PingFang SC", sans-serif'
              : '500 11px "Microsoft YaHei", "PingFang SC", sans-serif',
            fill: new Fill({ color: selected ? '#ffffff' : '#e2e8f0' }),
            stroke: new Stroke({ color: '#03101f', width: 3 }),
            overflow: true,
          })
        : undefined,
      zIndex: selected ? 30 : 10,
    });

    this.styleCache.set(cacheKey, style);
    return style;
  }

  /** 同步替换二维总览上的 POI 要素集合 */
  setPois(pois: readonly OverviewPoiItem[], options: { fit?: boolean } = {}): void {
    if (this.disposed) return;

    this.vectorSource.clear(true);
    this.poiMap.clear();
    this.styleCache.clear();

    const features: Array<Feature<Point>> = [];
    for (const poi of pois) {
      if (!poi.visible) continue;
      this.poiMap.set(poi.id, poi);
      const feature = new Feature<Point>({
        geometry: new Point(toOlCoordinate(poi.longitude, poi.latitude)),
        label: poi.label,
        color: poi.color,
      });
      feature.setId(poi.id);
      features.push(feature);
    }

    if (features.length > 0) {
      this.vectorSource.addFeatures(features);
    }

    if (this.selectedId && !this.poiMap.has(this.selectedId)) {
      this.selectedId = null;
    }

    if (options.fit !== false) {
      this.fitToPois();
    }
  }

  /** 设置当前高亮选中的 POI */
  setSelectedPoi(id: string | null): void {
    if (this.disposed) return;
    this.selectedId = id && this.poiMap.has(id) ? id : null;
    this.vectorLayer.changed();
  }

  /** 将二维总览视图居中到指定 POI */
  centerOnPoi(id: string, zoom = 16): void {
    if (this.disposed) return;
    const poi = this.poiMap.get(id);
    if (!poi) return;
    this.view.setCenter(toOlCoordinate(poi.longitude, poi.latitude));
    if (typeof zoom === 'number' && Number.isFinite(zoom)) {
      this.view.setZoom(zoom);
    }
  }

  /** 自动缩放适配全部 POI；无 POI 时回到默认场景中心 */
  fitToPois(padding: [number, number, number, number] = [36, 36, 36, 36]): void {
    if (this.disposed) return;
    const count = this.poiMap.size;
    if (count === 0) {
      this.view.setCenter(
        toOlCoordinate(this.initialCenter.longitude, this.initialCenter.latitude),
      );
      this.view.setZoom(this.initialCenter.zoom);
      return;
    }

    if (count === 1) {
      const only = this.poiMap.values().next().value as OverviewPoiItem;
      this.view.setCenter(toOlCoordinate(only.longitude, only.latitude));
      this.view.setZoom(16);
      return;
    }

    const extent = this.vectorSource.getExtent();
    if (!extent || isEmptyExtent(extent)) return;
    const width = extent[2] - extent[0];
    const height = extent[3] - extent[1];
    if (width === 0 && height === 0) {
      this.view.setCenter([extent[0], extent[1]]);
      this.view.setZoom(16);
      return;
    }

    const size = this.map.getSize();
    if (size && size[0] > 0 && size[1] > 0) {
      this.view.fit(extent, { padding, maxZoom: 17, duration: 200 });
    } else {
      // 无布局尺寸（如 jsdom 单测环境）时直接按包围盒中心定位
      this.view.setCenter([(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2]);
      this.view.setZoom(14);
    }
  }

  resize(): void {
    if (!this.disposed) this.map.updateSize();
  }

  getPoiCount(): number {
    return this.poiMap.size;
  }

  /** 返回当前图层内所有 POI 要素反算回 WGS84 后的坐标（用于一致性校验与测试） */
  getFeatureCoordinates(): Array<{ id: string; longitude: number; latitude: number }> {
    const out: Array<{ id: string; longitude: number; latitude: number }> = [];
    for (const feature of this.vectorSource.getFeatures()) {
      const geom = feature.getGeometry();
      if (!geom) continue;
      const { longitude, latitude } = fromOlCoordinate(geom.getCoordinates());
      out.push({ id: String(feature.getId() ?? ''), longitude, latitude });
    }
    return out;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** 幂等销毁：取消动画、解除事件、断观察器、释放图层与数据源、解绑 DOM 与 Map */
  destroy(): void {
    if (this.disposed) return;
    this.connectCamera(null);
    this.disposed = true;

    this.view.cancelAnimations();

    if (this.eventKeys.length > 0) {
      unByKey(this.eventKeys);
      this.eventKeys = [];
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    this.vectorSource.clear(true);
    for (const layer of this.map.getLayers().getArray().slice()) {
      const withSource = layer as { getSource?: () => { dispose?: () => void } | null };
      withSource.getSource?.()?.dispose?.();
      layer.dispose();
    }
    this.map.getLayers().clear();
    this.map.setTarget(undefined);
    this.map.dispose();

    this.styleCache.clear();
    this.poiMap.clear();
    this.selectedId = null;
    this.container.style.cursor = '';
  }
}
