import * as Cesium from 'cesium';
import * as THREE from 'three';
import type { PickResult } from '../core/twin-viewer';

export interface PickerOptions {
  container: HTMLElement;
  threeScene: THREE.Scene;
  threeCamera: THREE.PerspectiveCamera;
  /** 纯三维时可以不传，只做 Three 射线拾取 */
  cesiumViewer?: Cesium.Viewer | null;
  /** 由拾取的 Three 对象向上回溯到实体根节点，读出 entityId */
  getEntityIdByObject: (obj: THREE.Object3D) => string | undefined;
  /** 由 entityId 反查 componentId（可选） */
  getComponentId?: (entityId: string) => string | undefined;
  /** 是否只读预览模式（仍允许拾取高亮信息，但可由上层决定） */
  readonly?: boolean;
  /** 是否有外部订阅 hover 事件；无订阅时跳过 pointermove 射线/深度拾取以节省主线程 */
  hasHoverListener?: () => boolean;
  /** hover 拾取最小节流间隔（毫秒），默认 80ms */
  hoverThrottleMs?: number;
  /** 局部沙盘阻止拖动后的原生点击冒泡到外层组件事件绑定。 */
  stopDragClickPropagation?: boolean;
  /** 拾取结果回调 */
  onPick: (event: 'click' | 'dblclick' | 'hover', result: PickResult) => void;
}

/**
 * 统一拾取器。
 *
 * 由于 Three 画布 pointer-events:none，所有指针事件都落在容器上。
 * 拾取优先级：Three raycaster → 命中则标记引擎为 THREE；
 * 否则回退 Cesium scene.pick（Entity/Cesium3DTilesetFeature 等）。
 * 同时给出该屏幕点的地理坐标（pickPosition）。
 */
export class Picker {
  private readonly opts: PickerOptions;
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly boundHandlers: Array<[string, EventListener]> = [];
  private lastHoverAt = 0;
  private pointerDownAt: { x: number; y: number } | null = null;
  /** pointerdown 到 click 移动超过该像素则视为轨道拖拽，不发出 click */
  private dragged = false;
  private readonly dragThresholdSq = 16;
  private dragResetTimer = 0;

  constructor(opts: PickerOptions) {
    this.opts = opts;
  }

  /** 绑定容器事件 */
  attach(): void {
    this.add('pointerdown', this.handleDown);
    this.add('pointerup', this.handleUp);
    this.add('click', this.handleClick);
    this.add('dblclick', this.handleDblClick);
    this.add('pointermove', this.handleMove);
  }

  /** 解绑（destroy 时调用） */
  detach(): void {
    for (const [type, handler] of this.boundHandlers) {
      this.opts.container.removeEventListener(type, handler);
    }
    this.boundHandlers.length = 0;
    if (this.dragResetTimer) {
      clearTimeout(this.dragResetTimer);
      this.dragResetTimer = 0;
    }
  }

  private handleDown = (e: Event): void => {
    const pe = e as PointerEvent;
    if (this.dragResetTimer) {
      clearTimeout(this.dragResetTimer);
      this.dragResetTimer = 0;
    }
    this.pointerDownAt = { x: pe.clientX, y: pe.clientY };
    this.dragged = false;
  };

  private handleUp = (): void => {
    if (this.dragResetTimer) clearTimeout(this.dragResetTimer);
    // click 在 pointerup 之后同步派发；若浏览器吞掉了 click，下一拍清掉拖拽标记
    this.dragResetTimer = window.setTimeout(() => {
      this.dragged = false;
      this.pointerDownAt = null;
      this.dragResetTimer = 0;
    }, 0);
  };

  private noteDrag(e: PointerEvent): void {
    if (!this.pointerDownAt) return;
    const dx = e.clientX - this.pointerDownAt.x;
    const dy = e.clientY - this.pointerDownAt.y;
    if (dx * dx + dy * dy > this.dragThresholdSq) this.dragged = true;
  }

  private consumeDrag(): boolean {
    const dragged = this.dragged;
    if (!dragged) return false;
    this.dragged = false;
    this.pointerDownAt = null;
    if (this.dragResetTimer) {
      clearTimeout(this.dragResetTimer);
      this.dragResetTimer = 0;
    }
    return true;
  }

  private add(type: string, fn: (e: Event) => void): void {
    const handler = fn as EventListener;
    this.opts.container.addEventListener(type, handler);
    this.boundHandlers.push([type, handler]);
  }

  private handleClick = (e: Event): void => {
    if (this.consumeDrag()) {
      if (this.opts.stopDragClickPropagation) e.stopPropagation();
      return;
    }
    const r = this.pickAt(e as PointerEvent, true);
    if (r) this.opts.onPick('click', r);
  };

  private handleDblClick = (e: Event): void => {
    if (this.consumeDrag()) return;
    const r = this.pickAt(e as PointerEvent, true);
    if (r) this.opts.onPick('dblclick', r);
  };

  private handleMove = (e: Event): void => {
    const pe = e as PointerEvent;
    this.noteDrag(pe);
    // 1) 无 hover 监听者时直接短路，避免每次移动鼠标触发高开销射线检测与 WebGL 深度回读
    if (this.opts.hasHoverListener && !this.opts.hasHoverListener()) return;
    // 2) 拖拽相机期间跳过 hover 拾取
    if (pe.buttons !== 0) return;
    // 3) 节流（默认 80ms）
    const now = performance.now();
    const interval = this.opts.hoverThrottleMs ?? 80;
    if (now - this.lastHoverAt < interval) return;
    this.lastHoverAt = now;

    // hover 路径不执行昂贵的 pickPosition（避免触发 WebGL gl.readPixels 管线停顿）
    const r = this.pickAt(pe, false);
    if (r) this.opts.onPick('hover', r);
  };

  /** 在容器局部坐标 (x,y) 处执行拾取 */
  pickAt(e: PointerEvent, includeCartographic = true): PickResult | null {
    const rect = this.opts.container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    return this.pickScreen(x, y, includeCartographic);
  }

  /** 直接以容器局部像素坐标拾取（供编程调用，如截图后自动拾取） */
  pickScreen(x: number, y: number, includeCartographic = true): PickResult | null {
    const rect = this.opts.container.getBoundingClientRect();
    const w = rect.width || 1;
    const h = rect.height || 1;

    // 1) Three raycaster 优先
    let entityId: string | undefined;
    let engine: PickResult['engine'] = 'CESIUM';
    this.ndc.set((x / w) * 2 - 1, -(y / h) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.opts.threeCamera);
    // Raycaster 不读取 visible；LOD/图层隐藏的根不进入射线遍历。
    const roots = this.opts.threeScene.children.filter(
      (root) => root.visible && !root.userData.ignorePick,
    );
    const hits = this.raycaster.intersectObjects(roots, true);
    for (const hit of hits) {
      if (this.isIgnored(hit.object)) continue;
      const root = this.findEntityRoot(hit.object);
      if (root) {
        entityId = root.userData.entityId as string | undefined;
        engine = 'THREE';
        break;
      }
    }

    // 2) 回退 Cesium 拾取（纯三维没有 Viewer）
    if (!entityId && this.opts.cesiumViewer) {
      try {
        const cesiumHit = this.opts.cesiumViewer.scene.pick(new Cesium.Cartesian2(x, y)) as
          { id?: { id?: string } } | undefined;
        if (cesiumHit && cesiumHit.id && typeof cesiumHit.id.id === 'string') {
          entityId = cesiumHit.id.id;
          engine = 'CESIUM';
        }
      } catch {
        // Viewer 正在销毁时 scene.pick 可能抛错，忽略即可
      }
    } else if (!entityId && !this.opts.cesiumViewer) {
      engine = 'THREE';
    }

    // 3) 地理坐标（指向地形/模型表面；指向天空时为 undefined；hover 路径按需跳过）
    const carto = includeCartographic ? this.pickCartographic(x, y) : null;

    const componentId = entityId ? this.opts.getComponentId?.(entityId) : undefined;

    return {
      entityId,
      componentId,
      engine,
      cartographic: carto ?? undefined,
      screen: { x, y },
      raw: undefined,
    };
  }

  private isIgnored(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (!cur.visible || cur.userData?.ignorePick) return true;
      cur = cur.parent;
    }
    return false;
  }

  /** 向上回溯找到带 entityId 的实体根对象 */
  private findEntityRoot(obj: THREE.Object3D | null): THREE.Object3D | undefined {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (cur.userData && typeof cur.userData.entityId === 'string') return cur;
      cur = cur.parent;
    }
    return undefined;
  }

  /** 屏幕点 → 地理坐标 */
  private pickCartographic(x: number, y: number) {
    if (!this.opts.cesiumViewer) return null;
    try {
      const cartesian = this.opts.cesiumViewer.scene.pickPosition(new Cesium.Cartesian2(x, y));
      if (!cartesian) return null;
      const carto = Cesium.Cartographic.fromCartesian(cartesian);
      return {
        longitude: Cesium.Math.toDegrees(carto.longitude),
        latitude: Cesium.Math.toDegrees(carto.latitude),
        height: carto.height,
      };
    } catch {
      return null;
    }
  }
}
