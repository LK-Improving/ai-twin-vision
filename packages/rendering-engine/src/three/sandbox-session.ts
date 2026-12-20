/**
 * 局部三维沙盘会话。一个 Widget 视口一个会话，不进入 TwinViewer 融合循环。
 *
 * 坐标系（固定）：
 * - 世界与 ThreeEngine standalone 相同，是 Z-up 的局部米制坐标：+X 东、+Y 北、+Z 天。
 *   地面在 XY 平面。不使用经纬度，也不做 Cesium 锚点同步。
 * - glTF / GLB / FBX / OBJ 文件空间是 Y-up。默认用 wrapYUpForEnu，把模型绕 X 转 +90°，
 *   高度进入 +Z。这与 TwinViewer 放置 MODEL_3D 的规则相同。
 * - 条目 rotation 已是 x=±90°、y=0、z=0 时，视为调用方已经表达了这次 Y-up→Z-up，
 *   不再包一层，避免转成 180°。axis: 'Z_UP' 表示内容本身已是沙盘轴向，同样不包裹。
 * - 资产库的 createModelPreviewSession 仍在 Y-up 文件空间里观察模型。
 *   不要把预览相机或预览旋转直接抄进沙盘。
 *
 * 缓存所有权：
 * - 每个会话创建自己的 ModelLoader，并用本会话的 renderer 做 KTX2 detectSupport。
 *   缓存只属于这个 loader，不跨 WebGL 上下文共享。
 * - load() 返回的是源对象的 clone，几何与源材质都和缓存共享。会话挂上前会克隆材质，
 *   避免两个实例改颜色或线框时互相影响；几何仍共享。
 * - 卸下时只 dispose 这份克隆材质，再 unref。不要对 clone 调用 disposeObject3D，否则会释放仍被缓存使用的几何。
 * - 引用归零时由该 loader dispose 源几何、源材质和贴图。会话 destroy 时再 loader.dispose()，
 *   释放解码器并抬高代次，晚到的解码结果不会写入缓存。
 * - 占位体不是 loader 产物，几何由会话自己 dispose。
 *
 * 渲染：
 * - 只在 invalidate 之后画帧。Orbit 开始、阻尼未停、尺寸变化、模型换入都会 invalidate。
 * - controls.update() 仍返回 true 时继续 rAF；停下后取消 rAF。
 * - setRenderingEnabled(false) 立即停帧，用于组件隐藏。
 *
 * 指针只绑在传入的视口容器上，不监听编辑器整块画布。
 */
import * as THREE from 'three';
import type { ThreeConfig, Vector3Like } from '@dt/shared-types';
import { DEFAULT_LOD_CONFIG } from '@dt/shared-types';
import { Picker } from '../interaction/picker';
import type { PickResult } from '../core/twin-viewer';
import { disposeObject3D } from '../utils/dispose';
import { degToRad, normalizeScale } from '../utils/is';
import { isLegacyYUpRotation, resolveObjectFocus, wrapYUpForEnu } from './framing';
import { ModelLoader, releaseCloneSkeletons } from './model-loader';
import { ThreeEngine } from './three-engine';

/** 沙盘内的一个模型。第一期可以只放一条，结构按数组保留。 */
export interface SandboxModel {
  id: string;
  /** 为空时放占位体，不走 ModelLoader。 */
  url?: string;
  /** 沙盘局部坐标，米。忽略 cartographic。 */
  position?: Vector3Like;
  /** 欧拉角，度。作用在包裹层上；文件轴向转换不写进这个字段。 */
  rotation?: Vector3Like;
  scale?: Vector3Like | number;
  /**
   * 文件轴向。默认 Y_UP。
   * Z_UP 表示内容已经和沙盘世界一致。
   */
  axis?: 'Y_UP' | 'Z_UP';
}

export interface SandboxPick {
  id: string;
}

export type SandboxPointerEvent = 'click' | 'hover';

/** 会话实际依赖的视图能力。生产实现是 ThreeEngine standalone。 */
export interface SandboxView {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  render(dt: number): boolean;
  resize(): void;
  frameBox(center: THREE.Vector3, radius: number): void;
  setBackground(options: { transparent: boolean; color?: string }): void;
  bindControlActivity(listener: (() => void) | null): void;
  setPointerEnabled(enabled: boolean): void;
  destroy(): void;
}

/** load 成功后的引用必须用 unref 归还。dispose 只在会话拥有 loader 时调用。 */
export interface SandboxLoader {
  load(url: string): Promise<THREE.Object3D>;
  unref(url: string): void;
  dispose(): void;
}

export interface SandboxSessionOptions {
  /** 视口元素。会话只在这个元素上拾取，不能是整块编辑画布。 */
  container: HTMLElement;
  /** 默认透明，清掉 scene.background。 */
  transparent?: boolean;
  /** transparent 为 false 时的背景色。 */
  background?: string;
  pixelRatioLimit?: number;
  shadows?: boolean;
  /** 测试注入。不传则创建 ThreeEngine standalone。 */
  view?: SandboxView;
  /** 测试注入。不传则创建绑定本会话 renderer 的 ModelLoader。 */
  loader?: SandboxLoader;
  /** 为 true 时计入 getSandboxContextCount。默认：自己创建视图才计数。 */
  trackContext?: boolean;
  /** 构造完成后是否立刻要一帧。测试可关掉。 */
  autoStart?: boolean;
  scheduleFrame?: (callback: (time: number) => void) => number;
  cancelFrame?: (id: number) => void;
  now?: () => number;
}

interface MountedModel {
  id: string;
  root: THREE.Object3D;
  url?: string;
  owned: boolean;
}

const liveContexts = new Set<SandboxSession>();

/** 当前仍占用 WebGL 上下文的沙盘会话数。不是浏览器上限。 */
export function getSandboxContextCount(): number {
  return liveContexts.size;
}

function sandboxThreeConfig(options: SandboxSessionOptions): ThreeConfig {
  return {
    enabled: true,
    renderer: {
      antialias: true,
      pixelRatioLimit: options.pixelRatioLimit ?? 2,
      shadowMap: options.shadows === true,
    },
    environment: {
      background: options.background ?? '#0b1220',
      ambientIntensity: 0.6,
      directionalIntensity: 1.2,
      directionalPosition: { x: 36, y: 18, z: 80 },
    },
    postProcessing: { bloom: false, outline: false, ssao: false },
    lod: { ...DEFAULT_LOD_CONFIG, enabled: false },
  };
}

/**
 * 局部沙盘。模型加载用代次挡住卸载和换源；渲染循环在静止后停掉。
 */
export class SandboxSession {
  private readonly view: SandboxView;
  private readonly loader: SandboxLoader;
  private readonly ownsView: boolean;
  private readonly ownsLoader: boolean;
  private readonly trackContext: boolean;
  private readonly scheduleFrame: (callback: (time: number) => void) => number;
  private readonly cancelFrame: (id: number) => void;
  private readonly now: () => number;
  private readonly picker: Picker;
  private readonly clickHandlers = new Set<(payload: SandboxPick) => void>();
  private readonly hoverHandlers = new Set<(payload: SandboxPick) => void>();
  private readonly mounted: MountedModel[] = [];

  private disposed = false;
  private renderingEnabled = true;
  private dirty = false;
  private looping = false;
  private frameId = 0;
  private lastTime = 0;
  /** render 内部的 Orbit change 不能再把下一帧排上，是否继续只看 update() 的返回值。 */
  private insideRender = false;
  /** 换源或销毁时递增。晚到的 load 看到旧代次就只归还引用。 */
  private token = 0;

  constructor(options: SandboxSessionOptions) {
    this.ownsView = !options.view;
    this.view =
      options.view ??
      new ThreeEngine({
        container: options.container,
        config: sandboxThreeConfig(options),
        standalone: true,
      });
    this.ownsLoader = !options.loader;
    if (options.loader) {
      this.loader = options.loader;
    } else {
      const renderer = (this.view as ThreeEngine).renderer;
      if (!renderer) throw new Error('沙盘视图没有 renderer，无法创建 ModelLoader');
      this.loader = new ModelLoader({
        renderer,
        onFbxTexture: (url) => {
          if (this.mounted.some((model) => model.url === url)) this.invalidate();
        },
      });
    }
    this.trackContext = options.trackContext ?? this.ownsView;
    this.scheduleFrame =
      options.scheduleFrame ?? ((callback) => requestAnimationFrame((time) => callback(time)));
    this.cancelFrame = options.cancelFrame ?? ((id) => cancelAnimationFrame(id));
    this.now = options.now ?? (() => performance.now());

    this.view.setBackground({
      transparent: options.transparent !== false,
      color: options.background,
    });
    this.view.bindControlActivity(() => this.invalidate());
    this.picker = new Picker({
      container: options.container,
      threeScene: this.view.scene,
      threeCamera: this.view.camera,
      stopDragClickPropagation: true,
      hasHoverListener: () => this.hoverHandlers.size > 0,
      getEntityIdByObject: (obj) => {
        const id = obj.userData?.entityId;
        return typeof id === 'string' ? id : undefined;
      },
      onPick: (event, result) => this.handlePick(event, result),
    });
    this.picker.attach();
    if (this.trackContext) liveContexts.add(this);
    if (options.autoStart !== false) this.invalidate();
  }

  /** 订阅模型点击或悬停。返回取消函数。 */
  on(event: SandboxPointerEvent, handler: (payload: SandboxPick) => void): () => void {
    const set = event === 'click' ? this.clickHandlers : this.hoverHandlers;
    set.add(handler);
    return () => set.delete(handler);
  }

  /**
   * 替换视口里的模型。空 url 用占位体。
   * 调用期间如果 destroy 或又一次 setModels，这一次的结果不会挂进场景。
   */
  async setModels(entries: SandboxModel[]): Promise<void> {
    if (this.disposed) return;
    const token = ++this.token;
    this.clearMounted();
    await Promise.all(entries.map((entry) => this.loadEntry(entry, token)));
    if (this.disposed || token !== this.token) return;
    this.frameMounted();
    this.invalidate();
  }

  /** 容器尺寸变化。宽高比由 ThreeEngine.resize 写入相机。 */
  resize(): void {
    if (this.disposed) return;
    this.view.resize();
    this.invalidate();
  }

  /** 组件隐藏时停掉 rAF。重新显示后补一帧。 */
  setRenderingEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.renderingEnabled = enabled;
    if (!enabled) {
      this.stopLoop();
      return;
    }
    this.invalidate();
  }

  /** 标记下一帧需要画。已在循环中则只记账，不重复排队。 */
  invalidate(): void {
    if (this.insideRender) return;
    this.dirty = true;
    if (this.disposed || !this.renderingEnabled || this.looping) return;
    this.looping = true;
    this.frameId = this.scheduleFrame(this.pump);
  }

  /** 运行期改透明或背景色，不重建 WebGL 上下文。 */
  setBackground(options: { transparent: boolean; color?: string }): void {
    if (this.disposed) return;
    this.view.setBackground(options);
    this.invalidate();
  }

  /** 编辑态关闭时让指针穿透视口，避免 Orbit 抢走组件拖拽。 */
  setPointerEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.view.setPointerEnabled(enabled);
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.token += 1;
    this.stopLoop();
    this.picker.detach();
    this.view.bindControlActivity(null);
    this.clearMounted();
    if (this.ownsLoader) this.loader.dispose();
    if (this.ownsView) this.view.destroy();
    this.clickHandlers.clear();
    this.hoverHandlers.clear();
    liveContexts.delete(this);
  }

  private readonly pump = (time: number): void => {
    if (this.disposed || !this.renderingEnabled) {
      this.looping = false;
      this.frameId = 0;
      return;
    }
    const now = Number.isFinite(time) ? time : this.now();
    const dt = this.lastTime > 0 ? Math.min(0.1, (now - this.lastTime) / 1000) : 0;
    this.lastTime = now;
    this.dirty = false;
    this.insideRender = true;
    let moving = false;
    try {
      moving = this.view.render(dt);
    } finally {
      this.insideRender = false;
    }
    if (!this.disposed && this.renderingEnabled && (this.dirty || moving)) {
      this.frameId = this.scheduleFrame(this.pump);
      return;
    }
    this.looping = false;
    this.frameId = 0;
  };

  private stopLoop(): void {
    if (this.frameId) this.cancelFrame(this.frameId);
    this.frameId = 0;
    this.looping = false;
  }

  private stale(token: number): boolean {
    return this.disposed || token !== this.token;
  }

  private async loadEntry(entry: SandboxModel, token: number): Promise<void> {
    if (!entry.url) {
      if (this.stale(token)) return;
      this.attach(this.createPlaceholder(entry), entry, true, undefined, token);
      return;
    }
    let object: THREE.Object3D | undefined;
    try {
      object = await this.loader.load(entry.url);
    } catch {
      if (this.stale(token)) return;
      this.attach(this.createPlaceholder(entry), entry, true, undefined, token);
      return;
    }
    if (this.stale(token)) {
      releaseCloneSkeletons(object);
      this.loader.unref(entry.url);
      return;
    }
    isolateMaterials(object);
    const root = this.align(object, entry);
    if (this.stale(token)) {
      this.releaseClone(root, entry.url);
      return;
    }
    root.userData.entityId = entry.id;
    this.view.scene.add(root);
    this.mounted.push({ id: entry.id, root, url: entry.url, owned: false });
  }

  private align(content: THREE.Object3D, entry: SandboxModel): THREE.Object3D {
    const skipWrap = entry.axis === 'Z_UP' || isLegacyYUpRotation(entry.rotation);
    const root = skipWrap ? content : wrapYUpForEnu(content);
    const position = entry.position ?? { x: 0, y: 0, z: 0 };
    root.position.set(position.x, position.y, position.z);
    if (entry.rotation) {
      root.rotation.set(
        degToRad(entry.rotation.x),
        degToRad(entry.rotation.y),
        degToRad(entry.rotation.z),
      );
    }
    const scale = normalizeScale(entry.scale, 1);
    root.scale.set(scale.x, scale.y, scale.z);
    return root;
  }

  private createPlaceholder(entry: SandboxModel): THREE.Object3D {
    const group = new THREE.Group();
    group.name = `sandbox-placeholder:${entry.id}`;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({
        color: 0x00eaff,
        wireframe: true,
        transparent: true,
        opacity: 0.85,
      }),
    );
    mesh.position.z = 0.5;
    group.add(mesh);
    group.userData.placeholder = true;
    return this.align(group, { ...entry, axis: 'Z_UP' });
  }

  private attach(
    root: THREE.Object3D,
    entry: SandboxModel,
    owned: boolean,
    url: string | undefined,
    token: number,
  ): void {
    if (this.stale(token)) {
      if (owned) disposeObject3D(root);
      else if (url) this.loader.unref(url);
      return;
    }
    root.userData.entityId = entry.id;
    this.view.scene.add(root);
    this.mounted.push({ id: entry.id, root, url, owned });
  }

  private clearMounted(): void {
    for (const item of this.mounted) {
      this.view.scene.remove(item.root);
      if (item.owned) disposeObject3D(item.root);
      else this.releaseClone(item.root, item.url);
    }
    this.mounted.length = 0;
  }

  private frameMounted(): void {
    if (this.mounted.length === 0) return;
    const box = new THREE.Box3();
    for (const item of this.mounted) {
      const focus = resolveObjectFocus(item.root);
      if (focus.empty) {
        box.expandByPoint(focus.center);
        continue;
      }
      box.union(focus.box);
    }
    const center = new THREE.Vector3();
    box.getCenter(center);
    const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
    this.view.frameBox(center, Number.isFinite(radius) && radius > 0 ? radius : 1);
  }

  /** 克隆材质由会话释放；几何留给 ModelLoader 的引用计数。 */
  private releaseClone(root: THREE.Object3D, url: string | undefined): void {
    releaseCloneSkeletons(root);
    releaseMaterialsOnly(root);
    if (url) this.loader.unref(url);
  }

  private handlePick(event: 'click' | 'dblclick' | 'hover', result: PickResult): void {
    if (this.disposed || !result.entityId) return;
    const payload = { id: result.entityId };
    if (event === 'hover') {
      for (const handler of this.hoverHandlers) handler(payload);
      return;
    }
    if (event === 'click') {
      for (const handler of this.clickHandlers) handler(payload);
    }
  }
}

/** 只克隆材质。几何继续和 ModelLoader 缓存共享。 */
function isolateMaterials(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    mesh.material = Array.isArray(mesh.material)
      ? mesh.material.map((material) => material.clone())
      : mesh.material.clone();
  });
}

/** 释放 isolateMaterials 产生的材质，不碰共享几何。 */
function releaseMaterialsOnly(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) material.dispose();
  });
}
