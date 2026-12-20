import * as Cesium from 'cesium';
import * as THREE from 'three';
import type {
  EngineConfig,
  SceneComponentInstance,
  CameraView,
  PerfStats,
  Cartographic,
} from '@dt/shared-types';
import { ComponentType, DEFAULT_LOD_CONFIG } from '@dt/shared-types';

import { EventBus } from './event-bus';
import { EntityManager, modelLodUrl } from './entity-manager';
import type { ModelEntityState, TwinEntity, HighlightOptions } from '../types';

import { CesiumEngine } from '../cesium/cesium-engine';
import type { IonEndpointResolver } from '../cesium/imagery';
import { createTileset } from '../cesium/tileset';
import { ThreeEngine } from '../three/three-engine';
import { ModelLoader } from '../three/model-loader';
import { LodController, type LodDetail } from '../three/lod-controller';
import { EffectFactory } from '../three/effects';
import { CoordinateTransform, toCesiumCartesian } from '../fusion/coordinate';
import { buildFlyToViewForPoi, resolvePoiCartographic } from '../ol/poi-projection';
import type { OverviewView } from '../ol/overview-map';
import { CameraSync } from '../fusion/camera-sync';
import { Picker } from '../interaction/picker';
import { RoamController } from '../interaction/roam';
import { PerformanceMonitor } from '../perf/monitor';

import { degToRad, normalizeScale } from '../utils/is';
import {
  boundsFromBox,
  DEFAULT_VERTICAL_FOV,
  focusDistance,
  groundSnapOf,
  isLegacyYUpRotation,
  resolveObjectFocus,
  toVerticalFov,
  wrapYUpForEnu,
} from '../three/framing';
import { explainModelError } from '../three/model-error';
import type { ModelMetrics } from '../three/model-metrics';

/** TwinViewer 构造选项（对外签名不可改） */
export interface TwinViewerOptions {
  container: HTMLElement;
  config: EngineConfig;
  cesiumBaseUrl?: string;
  ionToken?: string;
  /**
   * 向平台后端换取该资产的短期 endpoint（对账表 D-14）。
   * 不传则 ION 图层回退到 ionToken / 全局默认令牌（仅适合无后端的开发场景）。
   */
  resolveIonEndpoint?: IonEndpointResolver;
  /** 初始化期与运行期的引擎/资产错误回调（避免 init 阶段 emit 时外部尚未 on('error') 漏接） */
  onError?: (detail: unknown) => void;
  /** 只读预览模式：禁用编辑态辅助（目前影响拾取外的后续扩展） */
  readonly?: boolean;
}

/** 对外事件名联合（与 index.ts 中导出保持一致） */
export type TwinEventName =
  | 'ready'
  | 'click'
  | 'dblclick'
  | 'hover'
  | 'camera-change'
  | 'entity-added'
  | 'entity-removed'
  | 'poi-updated'
  | 'stats'
  | 'degrade'
  | 'error'
  | 'entity-state'
  | 'entity-ready'
  | 'entity-error';

/** 拾取结果（与 index.ts 中导出保持一致） */
export interface PickResult {
  entityId?: string;
  componentId?: string;
  engine: 'CESIUM' | 'THREE';
  cartographic?: Cartographic;
  screen: { x: number; y: number };
  raw?: unknown;
}

/** 二维大屏组件类型（由 DOM 层渲染，引擎跳过） */
const DOM_COMPONENT_TYPES = new Set<string>([
  ComponentType.CHART_LINE,
  ComponentType.CHART_BAR,
  ComponentType.CHART_PIE,
  ComponentType.CHART_GAUGE,
  ComponentType.TEXT,
  ComponentType.METRIC_CARD,
  ComponentType.TABLE,
  ComponentType.IMAGE,
  ComponentType.VIDEO,
  ComponentType.BUTTON,
  ComponentType.PANEL,
  ComponentType.IFRAME,
  ComponentType.THREE_SCENE,
]);

/**
 * 双引擎渲染主入口。
 *
 * 编排 Cesium（宏观）/ Three（微观）两大子系统，以及实体注册表、坐标同步、
 * 统一拾取、性能监控、LOD 与特效。所有对外 API 签名见顶部类型定义，不可更改。
 */
export class TwinViewer {
  readonly container: HTMLElement;
  private options: TwinViewerOptions;
  private config: EngineConfig;
  private anchor: Cartographic;

  private cesiumEngine: CesiumEngine | undefined;
  private threeEngine: ThreeEngine | undefined;
  private modelLoader: ModelLoader | undefined;
  private lodController: LodController | undefined;
  private monitor: PerformanceMonitor | undefined;
  private picker: Picker | undefined;
  private roam: RoamController | undefined;
  private cameraSync: CameraSync | undefined;

  private readonly entityManager = new EntityManager();
  private readonly bus = new EventBus();

  private ready = false;
  private running = false;
  private rafId = 0;
  private lastTime = 0;
  private lodAccum = 0;
  /** 粗模加载失败时保留当前模型，避免同一档位每 200ms 重试。 */
  private readonly failedLodUrls = new WeakMap<THREE.Object3D, string>();
  private cameraAccum = 0;
  /** 绑定到三维模型的 POI 数量（>0 时才在渲染循环里同步位置） */
  private attachedPoiCount = 0;
  private poiAccum = 0;
  private poiCount = 0;
  /** 同色 POI 定位针 Canvas 缓存（避免为每个 POI 重复创建 Canvas 与上传纹理） */
  private readonly poiPinCanvasCache = new Map<string, HTMLCanvasElement>();
  /** 绑定 POI 父模型上次同步时的世界矩阵签名，父模型未移动时跳过同步 */
  private readonly parentMatrixSigs = new Map<string, string>();
  private highlightedId: string | undefined;
  /** 模型加载代次。换源、删除、销毁都会递增，晚到的 load 不得挂回场景 */
  private readonly modelGen = new Map<string, number>();
  private destroyed = false;

  static async create(options: TwinViewerOptions): Promise<TwinViewer> {
    const viewer = new TwinViewer(options);
    await viewer.init();
    return viewer;
  }

  constructor(options: TwinViewerOptions) {
    this.options = options;
    this.container = options.container;
    this.config = options.config;
    // 锚点优先取 threejs.anchor，否则回退到 Cesium 初始视角
    this.anchor = this.config.threejs.anchor ?? { ...this.config.cesium.initialView };
    if (options.onError) {
      this.bus.on('error', options.onError);
    }
  }

  // ----------------------------------------------------------------- 初始化

  private async init(): Promise<void> {
    try {
      if (this.config.cesium.enabled) {
        this.cesiumEngine = new CesiumEngine({
          container: this.container,
          config: this.config.cesium,
          ionToken: this.options.ionToken,
          resolveIonEndpoint: this.options.resolveIonEndpoint,
          onAssetError: (detail) => this.bus.emit('error', detail),
          cesiumBaseUrl: this.options.cesiumBaseUrl ?? '/cesium/',
        });
        await this.cesiumEngine.init();
      }

      if (this.config.threejs.enabled) {
        this.threeEngine = new ThreeEngine({
          container: this.container,
          config: this.config.threejs,
          standalone: !this.cesiumEngine,
        });
        this.modelLoader = new ModelLoader({ renderer: this.threeEngine.renderer });
        // 双引擎融合要求 Cesium 已就绪；若 Cesium 关闭则微观场景无地理锚定，跳过相机同步
        if (this.cesiumEngine?.viewer) {
          this.cameraSync = new CameraSync(
            this.cesiumEngine.viewer,
            this.threeEngine.camera,
            this.anchor,
          );
        }
      }

      // LOD 控制器
      this.lodController = new LodController(this.config.threejs.lod ?? DEFAULT_LOD_CONFIG);

      // 性能监控
      this.monitor = new PerformanceMonitor({
        entityCount: () => this.entityManager.size,
        renderer: this.threeEngine?.renderer,
        minFps: this.config.performance?.minFps ?? 0,
        onStats: (stats) => this.bus.emit('stats', stats),
        onDegrade: (reason) => this.handleDegrade(reason),
      });

      // 统一拾取。纯三维没有 Cesium，仍然要能点选模型。
      if (this.threeEngine) {
        this.picker = new Picker({
          container: this.container,
          threeScene: this.threeEngine.scene,
          threeCamera: this.threeEngine.camera,
          cesiumViewer: this.cesiumEngine?.viewer,
          readonly: this.options.readonly,
          hasHoverListener: () => this.bus.listenerCount('hover') > 0,
          getEntityIdByObject: (obj) => this.findEntityRootId(obj),
          getComponentId: (entityId) => this.entityManager.get(entityId)?.instance.componentId,
          onPick: (event, result) => this.bus.emit(event, result),
        });
        this.picker.attach();
      }

      // 路径漫游
      if (this.cesiumEngine?.viewer) {
        this.roam = new RoamController(this.cesiumEngine.viewer, this.anchor);
      }

      this.ready = true;
      this.startLoop();
      this.bus.emit('ready', undefined);
    } catch (err) {
      this.bus.emit('error', { message: 'TwinViewer 初始化失败', error: err });
      throw err;
    }
  }

  // ----------------------------------------------------------- 主渲染循环

  private startLoop(): void {
    this.running = true;
    this.lastTime = performance.now();
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      const dt = Math.min(0.1, (now - this.lastTime) / 1000);
      this.lastTime = now;

      if (this.threeEngine) {
        this.cameraSync?.sync();
        // 每帧用同步后的 ENU 相机刷新视锥/距离可见性，消除旋转 pop-in；异步换模保持约 200ms 节流。
        this.lodAccum += dt;
        if (this.lodAccum >= 0.2) {
          this.lodAccum = 0;
          this.updateLod(true);
        } else {
          this.updateLod(false);
        }
        this.threeEngine.render(dt);
      }

      // 绑定在三维模型上的 POI：跟随父模型变换（拖拽/旋转/LOD 换模都能跟上）
      if (this.attachedPoiCount > 0) {
        this.poiAccum += dt;
        if (this.poiAccum >= 0.1) {
          this.poiAccum = 0;
          this.syncAttachedPois();
        }
      }

      // 性能监控与相机变化事件
      if (this.monitor) this.monitor.tick(dt);
      this.cameraAccum += dt;
      if (this.cameraAccum >= 0.1 && (this.cesiumEngine?.viewer || this.threeEngine?.hasOrbit)) {
        this.cameraAccum = 0;
        this.bus.emit('camera-change', this.getCameraView());
      }

      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  // --------------------------------------------------------------- 实体分派

  /** 添加实体，按 componentType 分派到对应引擎 */
  async addEntity(instance: SceneComponentInstance): Promise<void> {
    if (!this.ready) {
      console.warn('[rendering-engine] addEntity 在 ready 之前调用，已忽略');
      return;
    }
    const type = instance.componentType ?? '';
    const entity: TwinEntity = {
      id: instance.id,
      instance,
      engine: 'THREE',
      layerId: instance.layerId,
      visible: instance.visible ?? true,
    };

    try {
      switch (type) {
        case ComponentType.MODEL_3D:
          // 先登记，换源/删除才能在 await 期间把这次加载标成过期
          this.entityManager.register(entity);
          await this.loadModelEntity(entity);
          break;
        case ComponentType.TILES_3D:
          await this.addTilesEntity(entity);
          break;
        case ComponentType.POI:
          this.addPoiEntity(entity);
          break;
        case ComponentType.PATH:
          this.addPathEntity(entity);
          break;
        case ComponentType.PARTICLE:
          this.addParticleEntity(entity);
          break;
        case ComponentType.TERRAIN:
          console.debug('[rendering-engine] TERRAIN 由全局地形配置渲染，跳过单实体');
          return;
        default:
          if (DOM_COMPONENT_TYPES.has(type)) {
            console.debug(`[rendering-engine] 组件类型 ${type} 由 DOM 层渲染，引擎跳过`);
          } else {
            console.warn(`[rendering-engine] 未知组件类型 ${type}，已忽略`);
          }
          return;
      }
      if (this.destroyed) return;
      if (type === ComponentType.MODEL_3D && !this.entityManager.has(entity.id)) return;
      this.entityManager.register(entity);
      this.applyEntityVisibility(entity);
      // 模型就位后立刻纠正挂在其上的 POI（POI 可能先于模型被添加）
      if (type === ComponentType.MODEL_3D) this.syncAttachedPois(entity.id);
      this.bus.emit('entity-added', { id: entity.id, engine: entity.engine });
    } catch (err) {
      this.bus.emit('error', { message: `实体 ${instance.id} 添加失败`, error: err });
    }
  }

  private resolveModelUrl(instance: SceneComponentInstance): string {
    const cfg = instance.componentConfig;
    const lod = cfg.lodLevels as Record<string, unknown> | undefined;
    for (const url of [lod?.HIGH, lod?.MEDIUM, cfg.modelUrl ?? cfg.url, lod?.LOW]) {
      if (typeof url === 'string' && url.length > 0) return url;
    }
    return '';
  }

  private bumpModelGen(id: string): number {
    const next = (this.modelGen.get(id) ?? 0) + 1;
    this.modelGen.set(id, next);
    return next;
  }

  private isCurrentModel(id: string, gen: number): boolean {
    return !this.destroyed && this.modelGen.get(id) === gen;
  }

  private emitModelState(
    entity: TwinEntity,
    status: NonNullable<TwinEntity['modelStatus']>,
    url?: string,
    reason?: string,
  ): void {
    entity.modelStatus = status;
    entity.modelError = reason;
    // 换源加载中的旧根不再参与 LOD，不能沿用上一轮的剔除结果。
    if (status === 'loading') this.applyEntityVisibility(entity);
    this.bus.emit('entity-state', { id: entity.id, status, url, reason });
  }

  /**
   * 加载或替换 MODEL_3D。同一次调用结束前如果代次变了，只归还引用，不挂场景。
   * 缺少地址或失败时放占位体，并且不发 entity-ready，避免空占位吃掉聚焦。
   */
  private async loadModelEntity(entity: TwinEntity): Promise<void> {
    if (!this.threeEngine || !this.modelLoader) {
      console.warn('[rendering-engine] Three 引擎未启用，无法渲染 MODEL_3D');
      return;
    }
    const url = this.resolveModelUrl(entity.instance);
    const gen = this.bumpModelGen(entity.id);
    entity.swapping = false;
    entity.pendingUrl = url;
    if (!url) {
      if (!this.isCurrentModel(entity.id, gen)) return;
      console.warn(`[rendering-engine] MODEL_3D ${entity.id} 缺少模型地址，已用占位体代替`);
      this.detachModelObject(entity);
      this.addPlaceholder(entity, 40);
      this.applyEntityVisibility(entity);
      this.emitModelState(entity, 'placeholder');
      return;
    }
    this.emitModelState(entity, 'loading', url);
    let obj: THREE.Object3D;
    try {
      obj = await this.modelLoader.load(url);
    } catch (err) {
      if (!this.isCurrentModel(entity.id, gen)) return;
      const reason = explainModelError(err);
      console.warn(
        `[rendering-engine] MODEL_3D ${entity.id} 模型加载失败，已用占位体代替：${url}`,
        err,
      );
      this.bus.emit('error', { message: reason, error: err });
      this.bus.emit('entity-error', { id: entity.id, url, reason });
      this.detachModelObject(entity);
      this.addPlaceholder(entity, 40);
      this.applyEntityVisibility(entity);
      this.emitModelState(entity, 'error', url, reason);
      return;
    }
    if (!this.isCurrentModel(entity.id, gen) || !this.entityManager.has(entity.id)) {
      this.modelLoader.unref(url);
      return;
    }
    this.detachModelObject(entity);
    const root = this.prepareModelRoot(obj, entity.instance.position);
    root.userData.entityId = entity.id;
    this.applyTransform(root, entity.instance.position);
    this.threeEngine.scene.add(root);
    entity.threeObject = root;
    entity.modelUrl = url;
    entity.pendingUrl = url;
    entity.engine = 'THREE';
    entity.currentDetail = 'HIGH';
    this.applyEntityVisibility(entity);
    const meta = (obj.userData.modelMeta as ModelMetrics | undefined) ?? {
      polygonCount: 0,
      textureCount: 0,
      animations: (obj.userData.animationNames as string[] | undefined) ?? [],
      boundingBox: boundsFromBox(new THREE.Box3()),
    };
    entity.modelTriangles = meta.polygonCount;
    entity.modelTextureCount = meta.textureCount;
    entity.modelAnimations = meta.animations;
    const focus = resolveObjectFocus(root);
    this.emitModelState(entity, 'ready', url);
    this.bus.emit('entity-ready', {
      id: entity.id,
      url,
      box: boundsFromBox(focus.box),
      triangles: meta.polygonCount,
      textureCount: meta.textureCount,
      animations: meta.animations,
    });
    if (this.highlightedId === entity.id) this.threeEngine.setOutlineTarget([root]);
  }

  /** 卸下当前 Three 对象。共享模型只减引用，占位体释放自己的几何。 */
  private detachModelObject(entity: TwinEntity): void {
    const obj = entity.threeObject;
    if (obj && this.threeEngine) {
      this.threeEngine.scene.remove(obj);
      if (obj.userData?.placeholder) this.disposePlaceholder(obj);
      else if (entity.modelUrl && this.modelLoader) this.modelLoader.unref(entity.modelUrl);
    }
    entity.threeObject = undefined;
    entity.modelUrl = undefined;
  }

  /**
   * 未选择模型时的占位体：线框立方体 + 地面参考环。
   * 目的：让「已添加但未配置 modelUrl」的三维组件在画布上可见、可点选，
   * 而不是加进去却一片空白（选中后到属性面板「选择模型」即可换成真实模型）。
   * 注意不写 entity.modelUrl，因此不会被 ModelLoader 的引用计数误释放。
   */
  private addPlaceholder(entity: TwinEntity, size: number): void {
    if (!this.threeEngine) return;
    const group = new THREE.Group();
    group.name = `placeholder:${entity.id}`;

    const box = new THREE.Mesh(
      new THREE.BoxGeometry(size, size, size),
      new THREE.MeshBasicMaterial({
        color: 0x00eaff,
        wireframe: true,
        transparent: true,
        opacity: 0.85,
      }),
    );
    // ENU Z-up：占位体立在 z=0 地面上，而不是沿北向躺倒
    box.position.z = size / 2;
    group.add(box);

    // 地面圆环落在 XY 平面，便于判断占位体的落点
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(size * 0.62, size * 0.72, 32),
      new THREE.MeshBasicMaterial({
        color: 0x00eaff,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.5,
      }),
    );
    ring.position.z = 0.05;
    group.add(ring);

    group.userData.entityId = entity.id;
    group.userData.placeholder = true;

    this.applyTransform(group, entity.instance.position);
    this.threeEngine.scene.add(group);
    entity.threeObject = group;
    entity.engine = 'THREE';
    entity.currentDetail = 'HIGH';
  }

  /** 释放占位体的几何体与材质（真实模型由 ModelLoader 引用计数统一托管，无需在此释放） */
  private disposePlaceholder(obj: THREE.Object3D): void {
    obj.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry?.dispose();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
    });
  }

  private async addTilesEntity(entity: TwinEntity): Promise<void> {
    if (!this.cesiumEngine?.viewer) {
      console.warn('[rendering-engine] Cesium 引擎未启用，无法渲染 TILES_3D');
      return;
    }
    const cfg = entity.instance.componentConfig;
    const url = cfg.url as string | undefined;
    const assetId = typeof cfg.assetId === 'number' ? cfg.assetId : undefined;
    const provider = cfg.provider as 'URL' | 'ION' | undefined;
    if (!url && assetId === undefined) {
      console.warn(`[rendering-engine] TILES_3D ${entity.id} 缺少 url 或 assetId`);
      return;
    }
    const tileset = await createTileset(
      {
        id: entity.id,
        name: entity.instance.name ?? entity.id,
        provider,
        url,
        assetId,
        show: true,
        maximumScreenSpaceError: cfg.maximumScreenSpaceError as number | undefined,
        heightOffset: cfg.heightOffset as number | undefined,
        colorBlendMode: cfg.colorBlendMode as 'HIGHLIGHT' | 'REPLACE' | 'MIX' | undefined,
        style: cfg.style as Record<string, unknown> | undefined,
      },
      this.options.resolveIonEndpoint,
      (detail) => this.bus.emit('error', detail),
    );
    if (tileset) {
      if (this.cesiumEngine.viewer.isDestroyed()) {
        if (!tileset.isDestroyed()) tileset.destroy();
        return;
      }
      this.cesiumEngine.viewer.scene.primitives.add(tileset);
      entity.cesiumRef = tileset;
      entity.engine = 'CESIUM';
    }
  }

  private addPoiEntity(entity: TwinEntity): Promise<void> {
    const viewer = this.cesiumEngine?.viewer;
    if (!viewer) {
      console.warn('[rendering-engine] Cesium 引擎未启用，无法渲染 POI');
      return Promise.resolve();
    }
    const cfg = entity.instance.componentConfig;
    // 未显式绑定模型时，尝试自动吸附：落在模型包围盒内的标注自动跟随该模型
    this.tryAutoBindPoi(entity);
    // 优先：绑定到三维模型（parentId + localOffset），位置由模型当前变换实时解算，
    // 这样模型被拖动/旋转时标注会跟着走，而不是钉在绝对经纬度上。
    const attached = this.resolveAttachedPoi(entity);
    let position: Cesium.Cartesian3;
    if (attached) {
      entity.instance.position.cartographic = attached;
      position = Cesium.Cartesian3.fromDegrees(
        attached.longitude,
        attached.latitude,
        attached.height,
      );
      this.attachedPoiCount += 1;
    } else {
      const resolved = resolvePoiCartographic(entity.instance, this.anchor);
      if (resolved) {
        entity.instance.position.cartographic = resolved;
        position = Cesium.Cartesian3.fromDegrees(
          resolved.longitude,
          resolved.latitude,
          resolved.height,
        );
      } else {
        position = Cesium.Cartesian3.fromDegrees(0, 0, 0);
      }
    }

    const label = (cfg.label as string) ?? entity.instance.name ?? '';
    const colorCss = (cfg.color as string) ?? '#00eaff';
    // 同色定位针复用缓存 Canvas，避免高密度 POI 重复创建与上传纹理
    const pinCanvas = this.getPoiPinCanvas(colorCss);
    const w = Math.max(Number(cfg.width ?? 34), 30);
    const h = Math.round((w * 96) / 72); // 保持 72x96 画布比例
    const baseColor = Cesium.Color.fromCssColorString(colorCss);
    this.poiCount += 1;
    // POI 密度较低（<=24）时保留动态脉冲环且复用 Color 对象减少 GC；
    // 高密度场景（>24）自动降级为静态锚点，避免 Cesium 每帧重建大量动态 CallbackProperty 批次。
    const useAnimatedPulse = this.poiCount <= 24;
    const PERIOD = 2000;
    const phase = () => (performance.now() % PERIOD) / PERIOD;
    const fillScratch = baseColor.clone();
    const outlineScratch = baseColor.clone();

    const cesiumEntity = viewer.entities.add({
      position,
      id: entity.id,
      // 定位针：针尖朝下的发光水滴，始终压在模型/地形之上不被遮挡
      billboard: {
        image: pinCanvas,
        width: w,
        height: h,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        scaleByDistance: cfg.scaleByDistance
          ? new Cesium.NearFarScalar(600, 1.15, 4500, 0.55)
          : undefined,
      },
      // 文字气泡：带半透明底，压在定位针上方，保证任何背景下都清晰可读
      label: label
        ? {
            text: label,
            font: '600 15px "Microsoft YaHei", "PingFang SC", sans-serif',
            fillColor: Cesium.Color.WHITE,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            outlineColor: Cesium.Color.fromCssColorString('#03101f'),
            outlineWidth: 3,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -(h + 6)),
            showBackground: true,
            backgroundColor: Cesium.Color.fromCssColorString('#04121f').withAlpha(0.8),
            backgroundPadding: new Cesium.Cartesian2(10, 5),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            scaleByDistance: cfg.scaleByDistance
              ? new Cesium.NearFarScalar(600, 1.0, 4500, 0.7)
              : undefined,
          }
        : undefined,
      // 脉冲环：低密度动态扩散，高密度降级为轻量静态锚点
      point: useAnimatedPulse
        ? {
            pixelSize: new Cesium.CallbackProperty(() => 8 + phase() * 40, false),
            color: new Cesium.CallbackProperty(() => {
              fillScratch.alpha = (1 - phase()) * 0.5;
              return fillScratch;
            }, false),
            outlineColor: new Cesium.CallbackProperty(() => {
              outlineScratch.alpha = (1 - phase()) * 0.9;
              return outlineScratch;
            }, false),
            outlineWidth: new Cesium.CallbackProperty(() => phase() * 5, false),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          }
        : {
            pixelSize: 10,
            color: baseColor.withAlpha(0.45),
            outlineColor: baseColor.withAlpha(0.85),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
    });
    entity.cesiumRef = cesiumEntity;
    entity.engine = 'CESIUM';
    if (attached) {
      this.bus.emit('poi-updated', { id: entity.id, cartographic: attached });
    }
    return Promise.resolve();
  }

  /** 按颜色复用定位针 Canvas */
  private getPoiPinCanvas(colorCss: string): HTMLCanvasElement {
    const key = colorCss || '#00eaff';
    const cached = this.poiPinCanvasCache.get(key);
    if (cached) return cached;
    const canvas = this.makePoiPinCanvas(key);
    this.poiPinCanvasCache.set(key, canvas);
    return canvas;
  }

  /**
   * 程序化生成发光定位针（canvas）。
   * 形状为针尖朝下的水滴：针尖固定在画布底部，配合 billboard 的
   * verticalOrigin=BOTTOM 即可让针尖精确落在坐标点上。
   */
  private makePoiPinCanvas(colorCss: string): HTMLCanvasElement {
    const W = 72;
    const H = 96;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;
    const cx = W / 2;
    const tipY = H - 6;
    const headCy = 38;
    const headR = 22;
    const col = colorCss || '#00eaff';

    ctx.clearRect(0, 0, W, H);
    // 外发光主体
    ctx.save();
    ctx.shadowColor = col;
    ctx.shadowBlur = 16;
    ctx.beginPath();
    ctx.moveTo(cx, tipY);
    ctx.quadraticCurveTo(cx - headR - 4, headCy + 10, cx - headR, headCy);
    ctx.arc(cx, headCy, headR, Math.PI, 0, true);
    ctx.quadraticCurveTo(cx + headR + 4, headCy + 10, cx, tipY);
    ctx.closePath();
    ctx.fillStyle = col;
    ctx.fill();
    ctx.restore();
    // 白色描边
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    // 内圈高光点
    ctx.beginPath();
    ctx.arc(cx, headCy, headR - 7, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.fill();
    return canvas;
  }

  /**
   * 读取 POI 的「跟随模型」配置。
   * componentConfig.parentId 指向 MODEL_3D 实体，localOffset 是模型自身局部坐标（glTF：Y 轴朝上）中的偏移。
   */
  private attachedPoiConfig(entity: TwinEntity): { parentId: string; local: THREE.Vector3 } | null {
    const cfg = entity.instance.componentConfig;
    const parentId = cfg.parentId as string | undefined;
    const off = cfg.localOffset as { x?: number; y?: number; z?: number } | undefined;
    if (!parentId || !off) return null;
    return { parentId, local: new THREE.Vector3(off.x ?? 0, off.y ?? 0, off.z ?? 0) };
  }

  /**
   * 自动吸附：若标注既没有显式绑定、又落在某个三维模型的包围盒内，
   * 就按「模型局部偏移」把它绑定到该模型，之后模型移动标注自动跟随。
   * 手动摆放的标注（编辑器中在地图上打点）走的正是这条路径，无需额外配置。
   */
  private tryAutoBindPoi(entity: TwinEntity): void {
    const cfg = entity.instance.componentConfig;
    if (cfg.parentId && cfg.localOffset) return;
    const carto = entity.instance.position.cartographic;
    if (!carto) return;
    const world = CoordinateTransform.wgs84ToLocal(carto, this.anchor);
    let best: { id: string; local: THREE.Vector3; d: number } | null = null;
    for (const model of this.entityManager.list()) {
      if ((model.instance.componentType ?? '') !== ComponentType.MODEL_3D) continue;
      const obj = model.threeObject;
      if (!obj) continue;
      obj.updateMatrixWorld(true);
      const local = obj.worldToLocal(world.clone());
      const box = new THREE.Box3().setFromObject(obj);
      if (box.isEmpty()) continue;
      // 楼顶标注通常略高于模型包围盒，纵向放宽一些再判断
      box.expandByScalar(30);
      if (!box.containsPoint(local)) continue;
      if (!best || local.length() < best.d) best = { id: model.id, local, d: local.length() };
    }
    if (!best) return;
    cfg.parentId = best.id;
    cfg.localOffset = { x: best.local.x, y: best.local.y, z: best.local.z };
    console.debug(`[rendering-engine] POI ${entity.id} 自动绑定到模型 ${best.id}`);
  }

  /** 用父模型当前的世界变换解算 POI 的经纬高（模型被拖动/旋转/缩放后依然正确） */
  private resolveAttachedPoi(entity: TwinEntity): Cartographic | null {
    const attached = this.attachedPoiConfig(entity);
    if (!attached) return null;
    const parent = this.entityManager.get(attached.parentId);
    const obj = parent?.threeObject;
    if (!obj) return null;
    obj.updateMatrixWorld(true);
    const world = obj.localToWorld(attached.local.clone());
    return CoordinateTransform.localToWgs84(world, this.anchor);
  }

  /** 同步绑定型 POI 的位置；不传 parentId 时仅同步父模型变换发生变化的 POI */
  private syncAttachedPois(parentId?: string): void {
    if (!this.cesiumEngine?.viewer) return;
    const dirtyParents = new Set<string>();
    const checkedParents = new Set<string>();

    let moved = false;
    for (const poi of this.entityManager.list()) {
      if ((poi.instance.componentType ?? '') !== ComponentType.POI) continue;
      const attached = this.attachedPoiConfig(poi);
      if (!attached) continue;
      if (parentId && attached.parentId !== parentId) continue;

      if (!checkedParents.has(attached.parentId)) {
        checkedParents.add(attached.parentId);
        const parent = this.entityManager.get(attached.parentId);
        const obj = parent?.threeObject;
        if (!obj) continue;
        obj.updateMatrixWorld(false);
        const e = obj.matrixWorld.elements;
        const sig = `${e[0]},${e[4]},${e[5]},${e[8]},${e[10]},${e[12]},${e[13]},${e[14]}`;
        if (parentId || this.parentMatrixSigs.get(attached.parentId) !== sig) {
          this.parentMatrixSigs.set(attached.parentId, sig);
          dirtyParents.add(attached.parentId);
        }
      }
      if (!dirtyParents.has(attached.parentId)) continue;

      const carto = this.resolveAttachedPoi(poi);
      if (!carto) continue;
      poi.instance.position.cartographic = carto;
      const cesiumEntity = poi.cesiumRef as Cesium.Entity | undefined;
      if (cesiumEntity) {
        cesiumEntity.position = new Cesium.ConstantPositionProperty(
          Cesium.Cartesian3.fromDegrees(carto.longitude, carto.latitude, carto.height),
        );
      }
      moved = true;
    }
    if (moved) {
      this.bus.emit('poi-updated', { parentId });
    }
  }

  private addPathEntity(entity: TwinEntity): Promise<void> {
    const viewer = this.cesiumEngine?.viewer;
    if (!viewer) {
      console.warn('[rendering-engine] Cesium 引擎未启用，无法渲染 PATH');
      return Promise.resolve();
    }
    const cfg = entity.instance.componentConfig;
    const points =
      (cfg.points as Array<{ longitude: number; latitude: number; height?: number }>) ?? [];
    if (points.length < 2) {
      console.warn(`[rendering-engine] PATH ${entity.id} 途经点不足`);
      return Promise.resolve();
    }
    const positions = points.map((p) =>
      Cesium.Cartesian3.fromDegrees(p.longitude, p.latitude, p.height ?? 0),
    );
    const color = Cesium.Color.fromCssColorString((cfg.color as string) ?? '#00eaff');
    const cesiumEntity = viewer.entities.add({
      id: entity.id,
      polyline: {
        positions,
        width: (cfg.width as number) ?? 4,
        material: new Cesium.ColorMaterialProperty(color),
        clampToGround: !!cfg.clampToGround,
      },
    });
    entity.cesiumRef = cesiumEntity;
    entity.engine = 'CESIUM';
    return Promise.resolve();
  }

  private addParticleEntity(entity: TwinEntity): void {
    if (!this.threeEngine) {
      console.warn('[rendering-engine] Three 引擎未启用，无法渲染 PARTICLE');
      return;
    }
    const cfg = entity.instance.componentConfig;
    const kind = (cfg.effect as string) ?? 'rain';
    let effectId = '';
    if (kind === 'snow') {
      effectId = this.threeEngine.effects.addSnow({
        count: cfg.count as number | undefined,
        area: cfg.area as number | undefined,
      });
    } else if (kind === 'fog') {
      effectId = this.threeEngine.effects.addFog({ density: (cfg.density as number) ?? 0.0008 });
    } else {
      effectId = this.threeEngine.effects.addRain({
        count: cfg.count as number | undefined,
        area: cfg.area as number | undefined,
      });
    }
    entity.effectId = effectId;
    entity.engine = 'THREE';
  }

  // ------------------------------------------------------------- 坐标/变换

  /**
   * 把 Y-up 模型转成 ENU Z-up。
   * 既有 AI/历史场景已经把这次转换写进 rotation.x=±90；再包一层会变成 180° 倒置。
   * 因此只在实例未显式承担该转换时包裹；普通用户旋转仍叠加在包裹层上。
   */
  private prepareModelRoot(
    content: THREE.Object3D,
    transform: SceneComponentInstance['position'],
  ): THREE.Object3D {
    return isLegacyYUpRotation(transform.rotation) ? content : wrapYUpForEnu(content);
  }

  /** 把 Transform 应用到 Three 对象（ENU 局部坐标定位） */
  private applyTransform(obj: THREE.Object3D, transform: SceneComponentInstance['position']): void {
    let pos: THREE.Vector3;
    if (transform.cartographic) {
      pos = CoordinateTransform.wgs84ToLocal(transform.cartographic, this.anchor);
    } else if (transform.position) {
      pos = new THREE.Vector3(transform.position.x, transform.position.y, transform.position.z);
    } else {
      pos = new THREE.Vector3(0, 0, 0);
    }
    obj.position.copy(pos);

    if (transform.rotation) {
      obj.rotation.set(
        degToRad(transform.rotation.x),
        degToRad(transform.rotation.y),
        degToRad(transform.rotation.z),
      );
    }
    const s = normalizeScale(transform.scale, 1);
    obj.scale.set(s.x, s.y, s.z);
  }

  private updateLod(allowSwap = true) {
    if (!this.lodController || !this.threeEngine) return;
    return this.entityManager.updateModelLod(
      this.threeEngine.camera,
      this.lodController,
      allowSwap ? this.requestLodDetail : undefined,
    );
  }

  private syncModelVisibility(): void {
    this.cameraSync?.sync();
    this.updateLod(false);
  }

  private readonly requestLodDetail = (
    entity: TwinEntity,
    detail: Exclude<LodDetail, 'HIDDEN'>,
  ): void => {
    const root = entity.threeObject;
    const url = this.urlForLodDetail(entity, detail);
    if (!root || entity.swapping || !url || this.failedLodUrls.get(root) === url) return;
    this.failedLodUrls.delete(root);
    if (url === entity.modelUrl) {
      entity.currentDetail = detail;
    } else {
      void this.swapModel(entity, root, url);
    }
  };

  private urlForLodDetail(
    entity: TwinEntity,
    detail: Exclude<LodDetail, 'HIDDEN'>,
  ): string | undefined {
    return (
      modelLodUrl(entity, detail) ??
      (detail === 'HIGH' ? this.resolveModelUrl(entity.instance) : undefined)
    );
  }

  private async swapModel(
    entity: TwinEntity,
    previous: THREE.Object3D,
    url: string,
  ): Promise<void> {
    const { threeEngine, modelLoader, lodController } = this;
    if (!threeEngine || !modelLoader || !lodController) return;
    const gen = this.bumpModelGen(entity.id);
    entity.swapping = true;
    let releaseUninstalled = false;
    try {
      const obj = await modelLoader.load(url);
      releaseUninstalled = true;
      if (!this.isCurrentModel(entity.id, gen) || this.entityManager.get(entity.id) !== entity)
        return;
      const detail = this.entityManager.refreshModelLod(entity, threeEngine.camera, lodController);
      if (!detail || this.urlForLodDetail(entity, detail) !== url) return;
      const root = this.prepareModelRoot(obj, entity.instance.position);
      root.userData.entityId = entity.id;
      this.applyTransform(root, entity.instance.position);
      this.detachModelObject(entity);
      threeEngine.scene.add(root);
      entity.threeObject = root;
      entity.modelUrl = url;
      releaseUninstalled = false;
      entity.currentDetail = detail;
      if (Boolean(previous.userData.enuAligned) === Boolean(root.userData.enuAligned)) {
        this.entityManager.carryModelLodBounds(previous, root);
      }
      const meta = obj.userData.modelMeta as ModelMetrics | undefined;
      entity.modelTriangles = meta?.polygonCount ?? 0;
      entity.modelTextureCount = meta?.textureCount ?? 0;
      entity.modelAnimations = meta?.animations ?? [];
      this.entityManager.refreshModelLod(entity, threeEngine.camera, lodController);
      if (this.highlightedId === entity.id) threeEngine.setOutlineTarget([root]);
    } catch (err) {
      if (!this.isCurrentModel(entity.id, gen)) return;
      // 可选换档失败只记警告；实体错误事件会让编辑器将仍可用的模型标为失败。
      this.failedLodUrls.set(previous, url);
      console.warn(
        `[rendering-engine] 实体 ${entity.id} 的 LOD 换档失败（${url}）：${explainModelError(err)}`,
      );
    } finally {
      if (releaseUninstalled) modelLoader.unref(url);
      if (this.isCurrentModel(entity.id, gen)) entity.swapping = false;
    }
  }

  // --------------------------------------------------------------- 可见性

  private applyEntityVisibility(entity: TwinEntity): void {
    const visible = entity.visible;
    this.entityManager.applyThreeVisibility(entity, this.lodController?.enabled ?? false);
    if (entity.cesiumRef && typeof (entity.cesiumRef as Cesium.Entity).show === 'boolean') {
      (entity.cesiumRef as Cesium.Entity).show = visible;
    }
  }

  setEntityVisible(id: string, visible: boolean): void {
    const entity = this.entityManager.get(id);
    if (!entity) return;
    entity.visible = visible;
    this.applyEntityVisibility(entity);
  }

  setLayerVisible(layerId: string, visible: boolean): void {
    for (const entity of this.entityManager.byLayer(layerId)) {
      entity.visible = visible;
      this.applyEntityVisibility(entity);
    }
    // 影像/3D Tiles 图层（按配置 id 管理）
    this.cesiumEngine?.setImageryVisible(layerId, visible);
    this.cesiumEngine?.setTilesetVisible(layerId, visible);
  }

  // ----------------------------------------------------------- 更新/删除

  async updateEntity(id: string, patch: Partial<SceneComponentInstance>): Promise<void> {
    const existing = this.entityManager.get(id);
    if (!existing) {
      console.warn(`[rendering-engine] updateEntity 找不到实体 ${id}`);
      return;
    }
    const merged: SceneComponentInstance = {
      ...existing.instance,
      ...patch,
      position: { ...existing.instance.position, ...(patch.position ?? {}) },
      componentConfig: {
        ...existing.instance.componentConfig,
        ...(patch.componentConfig ?? {}),
      },
    };
    const type = merged.componentType ?? '';
    if (type === ComponentType.MODEL_3D && (existing.instance.componentType ?? '') === type) {
      const previousSource = this.resolveModelUrl(existing.instance);
      existing.instance = merged;
      // 快路径/加载中都要同步实体的独立可见性与图层归属，否则隐藏与图层开关不生效。
      existing.visible = merged.visible ?? true;
      existing.layerId = merged.layerId;
      const nextUrl = this.resolveModelUrl(merged);
      // 改位置/可见性时保留已选粗模，只有基准源或当前档位 URL 改变才换源。
      const currentLodUrl =
        existing.currentDetail && existing.currentDetail !== 'HIDDEN'
          ? this.urlForLodDetail(existing, existing.currentDetail)
          : undefined;
      const sameReady =
        !!nextUrl &&
        nextUrl === previousSource &&
        (nextUrl === existing.modelUrl || currentLodUrl === existing.modelUrl) &&
        !!existing.threeObject &&
        !existing.threeObject.userData?.placeholder &&
        existing.modelStatus === 'ready';
      const samePlaceholder =
        !nextUrl && existing.modelStatus === 'placeholder' && !!existing.threeObject;
      const sameInFlight =
        existing.modelStatus === 'loading' && nextUrl === (existing.pendingUrl ?? '');
      if ((sameReady || samePlaceholder) && existing.threeObject) {
        this.applyTransform(existing.threeObject, merged.position);
        this.applyEntityVisibility(existing);
        return;
      }
      if (sameInFlight) {
        this.applyEntityVisibility(existing);
        return;
      }
      await this.loadModelEntity(existing);
      this.applyEntityVisibility(existing);
      return;
    }
    this.removeEntity(id);
    await this.addEntity(merged);
  }

  removeEntity(id: string): void {
    this.bumpModelGen(id);
    const entity = this.entityManager.remove(id);
    if (!entity) return;
    if ((entity.instance.componentType ?? '') === ComponentType.POI) {
      this.poiCount = Math.max(0, this.poiCount - 1);
      if (this.attachedPoiConfig(entity)) {
        this.attachedPoiCount = Math.max(0, this.attachedPoiCount - 1);
      }
    }
    this.parentMatrixSigs.delete(id);
    if (this.highlightedId === id) this.clearHighlight();
    if (entity.threeObject && this.threeEngine) {
      this.threeEngine.scene.remove(entity.threeObject);
      if (entity.threeObject.userData?.placeholder) this.disposePlaceholder(entity.threeObject);
      else if (entity.modelUrl && this.modelLoader) this.modelLoader.unref(entity.modelUrl);
    }
    if (entity.effectId && this.threeEngine) {
      this.threeEngine.effects.remove(entity.effectId);
    }
    if (entity.cesiumRef && this.cesiumEngine?.viewer) {
      const cesiumEntity = entity.cesiumRef as Cesium.Entity;
      if (this.cesiumEngine.viewer.entities.contains(cesiumEntity)) {
        this.cesiumEngine.viewer.entities.remove(cesiumEntity);
      }
      const tileset = entity.cesiumRef as Cesium.Cesium3DTileset;
      if (this.cesiumEngine.viewer.scene.primitives.contains(tileset)) {
        this.cesiumEngine.viewer.scene.primitives.remove(tileset);
      }
    }
    this.bus.emit('entity-removed', { id });
  }

  clearEntities(): void {
    for (const entity of this.entityManager.list()) {
      this.removeEntity(entity.id);
    }
    this.entityManager.clear();
  }

  // ----------------------------------------------------------------- 相机

  flyTo(view: Partial<CameraView>, duration?: number): void {
    this.cesiumEngine?.flyTo(view, duration);
  }

  flyToEntity(id: string, duration = 2): void {
    this.fitToEntity(id, duration);
  }

  /**
   * 按变换后的包围盒对焦，只移动相机。
   * 纯三维调 Orbit 与裁剪面；有 Cesium 时用包围盒中心的地理坐标和真实半径。
   */
  fitToEntity(id: string, duration = 1.2): boolean {
    const entity = this.entityManager.get(id);
    if (!entity) return false;
    if (entity.engine === 'CESIUM' && entity.cesiumRef && this.cesiumEngine?.viewer) {
      this.cesiumEngine.viewer.flyTo(entity.cesiumRef as Cesium.Entity, { duration });
      return true;
    }
    if (!entity.threeObject) return false;
    return this.focusObject(entity.threeObject, duration);
  }

  /** 纯三维初次进入：对全部可见且已就绪的模型取并集。没有模型时保持默认斜视。 */
  frameScene(): boolean {
    if (!this.threeEngine?.hasOrbit) return false;
    const box = new THREE.Box3();
    let any = false;
    for (const entity of this.entityManager.byEngine('THREE')) {
      if (!entity.visible || !entity.threeObject || entity.modelStatus !== 'ready') continue;
      if (entity.threeObject.userData?.placeholder) continue;
      const focus = resolveObjectFocus(entity.threeObject);
      if (focus.empty) continue;
      box.union(focus.box);
      any = true;
    }
    if (!any || box.isEmpty()) return false;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 1);
    this.threeEngine.frameBox(center, radius);
    this.syncModelVisibility();
    return true;
  }

  /**
   * 计算贴地后的局部位置，使世界包围盒 min.z = 0。不改相机、不写场景。
   * 若变换带 cartographic，请连同返回的 cartographic 一起写回，否则地理坐标仍优先。
   */
  getGroundSnap(id: string): {
    delta: { x: number; y: number; z: number };
    position: { x: number; y: number; z: number };
    cartographic: { longitude: number; latitude: number; height: number };
  } | null {
    const entity = this.entityManager.get(id);
    if (!entity?.threeObject) return null;
    const snap = groundSnapOf(entity.threeObject);
    if (!snap) return null;
    const local = new THREE.Vector3(snap.position.x, snap.position.y, snap.position.z);
    return {
      delta: { x: 0, y: 0, z: snap.deltaZ },
      position: snap.position,
      cartographic: CoordinateTransform.localToWgs84(local, this.anchor),
    };
  }

  getModelState(id: string): ModelEntityState | null {
    const entity = this.entityManager.get(id);
    if (!entity || (entity.instance.componentType ?? '') !== ComponentType.MODEL_3D) return null;
    const state: ModelEntityState = {
      status: entity.modelStatus ?? 'placeholder',
      url: entity.modelUrl ?? entity.pendingUrl,
      reason: entity.modelError,
      triangles: entity.modelTriangles,
      textureCount: entity.modelTextureCount,
      animations: entity.modelAnimations,
    };
    if (entity.threeObject && entity.modelStatus === 'ready') {
      state.box = boundsFromBox(resolveObjectFocus(entity.threeObject).box);
    }
    return state;
  }

  setGroundGridVisible(visible: boolean): void {
    this.threeEngine?.setGridVisible(visible);
  }

  /** 纯三维空白区域接收 Orbit。融合模式忽略，避免和 Cesium 相机同步抢控制权。 */
  setPointerEnabled(enabled: boolean): void {
    this.threeEngine?.setPointerEnabled(enabled);
  }

  private focusObject(object: THREE.Object3D, duration: number): boolean {
    const focus = resolveObjectFocus(object);
    const viewer = this.cesiumEngine?.viewer;
    if (viewer?.camera?.flyToBoundingSphere) {
      const carto = CoordinateTransform.localToWgs84(focus.center, this.anchor);
      const frustum = viewer.camera.frustum as
        { fov?: number; fovy?: number; aspectRatio?: number } | undefined;
      const aspect = typeof frustum?.aspectRatio === 'number' ? frustum.aspectRatio : 1;
      // Cesium 的 fov 在宽>高时是水平视场，直接当竖直用会让相机过近、模型上下被裁。
      const verticalFov =
        typeof frustum?.fov === 'number'
          ? toVerticalFov(frustum.fov, aspect, frustum.fovy)
          : DEFAULT_VERTICAL_FOV;
      const range = focusDistance(focus.radius, verticalFov, aspect);
      viewer.camera.flyToBoundingSphere(
        new Cesium.BoundingSphere(
          Cesium.Cartesian3.fromDegrees(carto.longitude, carto.latitude, carto.height),
          focus.radius,
        ),
        { offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-45), range), duration },
      );
      if (duration <= 0) this.syncModelVisibility();
      return true;
    }
    if (this.threeEngine) {
      this.threeEngine.frameBox(focus.center, focus.radius);
      this.syncModelVisibility();
      return true;
    }
    return false;
  }

  /**
   * 面向二维总览 / POI 列表的精准定位入口：
   * 优先解析已注册实体的最新地理坐标（含绑定到三维模型后的跟随位置），
   * 通过 Cesium flyToBoundingSphere 以目标点为注视中心飞入（避免俯角导致目标落出视口底部）；
   * 若实体尚未在三维层注册则回退到传入的 fallback 坐标。
   */
  focusPoi(
    id: string,
    fallback?: Cartographic,
    duration = 1.2,
    options?: { highlight?: boolean; range?: number; topDown?: boolean },
  ): boolean {
    const viewer = this.cesiumEngine?.viewer;
    if (!viewer) return false;
    const shouldHighlight = options?.highlight !== false;
    const range = options?.range ?? 450;

    const flyToTarget = (carto: Cartographic): void => {
      if (typeof viewer.camera?.flyToBoundingSphere === 'function') {
        const targetPos = Cesium.Cartesian3.fromDegrees(
          carto.longitude,
          carto.latitude,
          carto.height,
        );
        viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(targetPos, 50), {
          // 从总览定位时俯视同一经纬度，高处 POI 不会因地表交点偏移而离开小地图。
          offset: new Cesium.HeadingPitchRange(
            0,
            options?.topDown ? -Math.PI / 2 : -Math.PI / 4,
            range,
          ),
          duration,
        });
      } else {
        this.flyTo(buildFlyToViewForPoi(carto, range), duration);
      }
    };

    const entity = this.entityManager.get(id);
    if (entity) {
      const attached = this.resolveAttachedPoi(entity);
      const carto =
        attached ??
        resolvePoiCartographic(entity.instance, this.anchor) ??
        (entity.threeObject
          ? CoordinateTransform.localToWgs84(entity.threeObject.position, this.anchor)
          : null) ??
        fallback;
      if (carto) {
        flyToTarget(carto);
        if (shouldHighlight) this.highlight(id, '#00eaff');
        return true;
      }
      this.flyToEntity(id, duration);
      if (shouldHighlight) this.highlight(id, '#00eaff');
      return true;
    }
    if (fallback) {
      flyToTarget(fallback);
      return true;
    }
    return false;
  }

  /**
   * 获取所有已注册 POI 的最新解算地理坐标（含绑定/自动吸附到三维模型后的实时坐标），
   * 供 OpenLayers 二维总览保持与三维场景严格同源。
   */
  getResolvedPoiPositions(options?: { attachedOnly?: boolean }): Map<string, Cartographic> {
    const out = new Map<string, Cartographic>();
    for (const entity of this.entityManager.list()) {
      if ((entity.instance.componentType ?? '') !== ComponentType.POI) continue;
      const attached = this.resolveAttachedPoi(entity);
      if (options?.attachedOnly && !attached && !this.attachedPoiConfig(entity)) continue;
      const carto = attached ?? resolvePoiCartographic(entity.instance, this.anchor);
      if (carto) {
        out.set(entity.id, { ...carto });
      }
    }
    return out;
  }

  get hasOverviewCamera(): boolean {
    return this.ready && !this.destroyed && Boolean(this.cesiumEngine?.viewer);
  }

  getOverviewView(): OverviewView | null {
    return this.hasOverviewCamera ? (this.cesiumEngine?.getOverviewView() ?? null) : null;
  }

  setOverviewView(view: OverviewView): boolean {
    return (
      this.hasOverviewCamera &&
      (this.cesiumEngine?.setOverviewView(view, () => this.roam?.stop()) ?? false)
    );
  }

  onOverviewCameraChange(handler: () => void): () => void {
    return this.on('camera-change', handler);
  }

  getCameraView(): CameraView {
    const cesiumView = this.cesiumEngine?.getCameraView();
    if (cesiumView) return cesiumView;
    if (this.threeEngine?.hasOrbit) {
      const position = this.threeEngine.camera.position;
      const carto = CoordinateTransform.localToWgs84(position, this.anchor);
      const target = this.threeEngine.getOrbitTarget();
      const dir = target.sub(position);
      const horizontal = Math.hypot(dir.x, dir.y);
      return {
        longitude: carto.longitude,
        latitude: carto.latitude,
        height: carto.height,
        heading: THREE.MathUtils.radToDeg(Math.atan2(dir.x, dir.y)),
        pitch: THREE.MathUtils.radToDeg(Math.atan2(dir.z, horizontal)),
        roll: 0,
      };
    }
    return { longitude: 0, latitude: 0, height: 0, heading: 0, pitch: 0, roll: 0 };
  }

  // ----------------------------------------------------------------- 高亮

  highlight(id: string, color = '#ffcc00'): void {
    const entity = this.entityManager.get(id);
    if (!entity) return;
    this.clearHighlight();
    entity.highlightColor = color;
    this.highlightedId = id;

    if (entity.engine === 'THREE' && entity.threeObject && this.threeEngine) {
      this.threeEngine.setOutlineColor(color);
      this.threeEngine.setOutlineTarget([entity.threeObject]);
    } else if (entity.engine === 'CESIUM' && entity.cesiumRef) {
      this.applyCesiumHighlight(entity.cesiumRef as Cesium.Entity, color);
    }
  }

  clearHighlight(): void {
    if (this.threeEngine) this.threeEngine.setOutlineTarget([]);
    if (this.highlightedId) {
      const entity = this.entityManager.get(this.highlightedId);
      if (entity?.cesiumRef && typeof entity.cesiumRef === 'object') {
        this.restoreCesiumHighlight(entity.cesiumRef as Cesium.Entity);
      }
    }
    this.highlightedId = undefined;
  }

  private cesiumRestoreFns = new Map<string, Array<() => void>>();

  private applyCesiumHighlight(entity: Cesium.Entity, color: string): void {
    const css = Cesium.Color.fromCssColorString(color);
    // Cesium 的 color / fillColor 运行时同时接受 Color 与 Property，
    // 但类型声明只写了 Property，这里统一做一次收敛断言。
    const asProperty = (c: Cesium.Color): Cesium.Property => c as unknown as Cesium.Property;
    const restores: Array<() => void> = [];
    if (entity.billboard) {
      const prev = entity.billboard.color?.getValue(this.placeholderClock());
      const restoreColor = prev ? prev.clone() : Cesium.Color.WHITE.clone();
      restores.push(() => {
        entity.billboard!.color = asProperty(restoreColor);
      });
      entity.billboard.color = asProperty(css);
    }
    if (entity.label) {
      const prev = entity.label.fillColor?.getValue(this.placeholderClock());
      const restoreColor = prev ? prev.clone() : Cesium.Color.WHITE.clone();
      restores.push(() => {
        entity.label!.fillColor = asProperty(restoreColor);
      });
      entity.label.fillColor = asProperty(css);
    }
    if (entity.polyline) {
      const prev = entity.polyline.material;
      restores.push(() => {
        entity.polyline!.material = prev;
      });
      entity.polyline.material = new Cesium.ColorMaterialProperty(css);
    }
    this.cesiumRestoreFns.set(entity.id, restores);
  }

  private restoreCesiumHighlight(entity: Cesium.Entity): void {
    const restores = this.cesiumRestoreFns.get(entity.id);
    if (restores) {
      for (const fn of restores) fn();
      this.cesiumRestoreFns.delete(entity.id);
    }
  }

  /** Cesium 图形的取值需要 IJulianDate，这里给一个固定时刻避免依赖时钟 */
  private placeholderClock(): Cesium.JulianDate {
    return Cesium.JulianDate.fromIso8601('2020-01-01T00:00:00Z');
  }

  // ----------------------------------------------------------------- 拾取

  pick(x: number, y: number): PickResult | null {
    if (!this.picker) return null;
    this.syncModelVisibility();
    return this.picker.pickScreen(x, y);
  }

  private findEntityRootId(obj: THREE.Object3D): string | undefined {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (typeof cur.userData.entityId === 'string') return cur.userData.entityId;
      cur = cur.parent;
    }
    return undefined;
  }

  // ----------------------------------------------------------------- 性能

  private handleDegrade(reason: string): void {
    const result = this.lodController?.considerDegrade(
      this.monitor?.fps ?? 0,
      this.monitor?.memoryMb ?? null,
    );
    if (result?.changed) {
      this.bus.emit('degrade', { reason, level: `LEVEL_${result.level}`, detail: 'LOW' });
    }
  }

  getStats(): PerfStats {
    return (
      this.monitor?.getStats() ?? {
        fps: 0,
        memoryMb: null,
        drawCalls: 0,
        triangles: 0,
        entityCount: this.entityManager.size,
      }
    );
  }

  // ----------------------------------------------------------------- 截图

  async screenshot(): Promise<string> {
    if (this.threeEngine) {
      this.syncModelVisibility();
      this.threeEngine.render(0);
    }
    const cesiumCanvas = this.cesiumEngine?.viewer?.scene.canvas as HTMLCanvasElement | undefined;
    const threeCanvas = this.threeEngine?.renderer.domElement;
    const w = this.container.clientWidth || (cesiumCanvas?.width ?? 1);
    const h = this.container.clientHeight || (cesiumCanvas?.height ?? 1);
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('无法创建 2D 画布用于截图合成');
    try {
      if (cesiumCanvas) ctx.drawImage(cesiumCanvas, 0, 0, w, h);
      if (threeCanvas) ctx.drawImage(threeCanvas, 0, 0, w, h);
      return out.toDataURL('image/png');
    } catch (err) {
      // 跨域瓦片可能导致画布污染，回退只导出 Three 层
      if (threeCanvas) return threeCanvas.toDataURL('image/png');
      throw err;
    }
  }

  // ----------------------------------------------------------------- 配置

  async applyConfig(config: EngineConfig): Promise<void> {
    this.config = config;
    this.anchor = config.threejs.anchor ?? { ...config.cesium.initialView };
    this.cameraSync?.setAnchor(this.anchor);
    this.cesiumEngine?.update(config.cesium);
    this.threeEngine?.update(config.threejs);
    this.lodController?.setConfig(config.threejs.lod ?? DEFAULT_LOD_CONFIG);
    // 应用图层可见性
    for (const layer of config.layers) {
      this.setLayerVisible(layer.id, layer.visible);
    }
    this.syncModelVisibility();
  }

  // ----------------------------------------------------------------- 杂项

  resize(): void {
    this.threeEngine?.resize();
  }

  on<T = any>(event: TwinEventName, handler: (payload: T) => void): () => void {
    return this.bus.on(event as 'ready', handler as (p: unknown) => void);
  }

  off(event: TwinEventName, handler: (payload: any) => void): void {
    this.bus.off(event as 'ready', handler as (p: unknown) => void);
  }

  destroy(): void {
    this.destroyed = true;
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.picker?.detach();
    this.roam?.stop();
    this.clearEntities();
    this.cesiumRestoreFns.clear();
    this.poiPinCanvasCache.clear();
    this.parentMatrixSigs.clear();
    this.poiCount = 0;
    this.attachedPoiCount = 0;
    this.modelGen.clear();
    this.modelLoader?.dispose();
    this.threeEngine?.destroy();
    this.cesiumEngine?.destroy();
    this.bus.clear();
    this.entityManager.clear();
    this.ready = false;
  }

  // ------------------------------------------------------------- 访问器

  get isReady(): boolean {
    return this.ready;
  }

  get cesium(): any | undefined {
    return this.cesiumEngine?.viewer;
  }

  get three():
    { scene: THREE.Scene; camera: THREE.Camera; renderer: THREE.WebGLRenderer } | undefined {
    if (!this.threeEngine) return undefined;
    return {
      scene: this.threeEngine.scene,
      camera: this.threeEngine.camera,
      renderer: this.threeEngine.renderer,
    };
  }

  /** 暴露 EffectFactory（供上层触发告警涟漪等） */
  get effects(): EffectFactory | undefined {
    return this.threeEngine?.effects;
  }

  /** 暴露 RoamController */
  get roamController(): RoamController | undefined {
    return this.roam;
  }
}
