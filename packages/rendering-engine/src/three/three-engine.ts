import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutlinePass } from 'three/examples/jsm/postprocessing/OutlinePass.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { ThreeConfig } from '@dt/shared-types';
import { EffectFactory } from './effects';
import { placeCameraForFocus } from './framing';

export interface ThreeEngineOptions {
  container: HTMLElement;
  config: ThreeConfig;
  /** 无 Cesium 时启用 ENU Z-up OrbitControls、地面网格和补光 */
  standalone?: boolean;
}

/** 色调映射枚举 → THREE 常量 */
function mapToneMapping(name?: string): THREE.ToneMapping {
  switch (name) {
    case 'LINEAR':
      return THREE.LinearToneMapping;
    case 'REINHARD':
      return THREE.ReinhardToneMapping;
    case 'CINEON':
      return THREE.CineonToneMapping;
    case 'ACES_FILMIC':
      return THREE.ACESFilmicToneMapping;
    case 'NONE':
    default:
      return THREE.NoToneMapping;
  }
}

/**
 * Three.js 微观引擎封装。
 *
 * - 使用以锚点为原点的 ENU 局部坐标；
 * - renderer 开启 alpha + autoClear:false，画布竖直流叠在 Cesium 之上且 pointer-events:none，
 *   拾取由统一 picker 处理；
 * - 可选后处理：Bloom / Outline（Outline 用于实体高亮）；
 * - 渲染循环由外部主 rAF 驱动（每帧先同步相机再 render）。
 */
export class ThreeEngine {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  renderer!: THREE.WebGLRenderer;

  private readonly container: HTMLElement;
  private config: ThreeConfig;
  private composer?: EffectComposer;
  private renderPass?: RenderPass;
  private bloomPass?: UnrealBloomPass;
  private outlinePass?: OutlinePass;
  private ambient?: THREE.AmbientLight;
  private dirLight?: THREE.DirectionalLight;
  private fillLight?: THREE.DirectionalLight;
  private grid?: THREE.GridHelper;
  private controls?: OrbitControls;
  private readonly standalone: boolean;

  /** 告警/环境特效工厂 */
  readonly effects: EffectFactory;
  private pixelRatioLimit: number;

  constructor(opts: ThreeEngineOptions) {
    this.container = opts.container;
    this.config = opts.config;
    this.standalone = !!opts.standalone;
    this.pixelRatioLimit = opts.config.renderer?.pixelRatioLimit ?? 2;
    // 近裁剪面很小、远裁剪面很大，以覆盖 ENU 局部空间（米）
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 200000);
    this.effects = new EffectFactory(this.scene);
    this.initRenderer();
    this.applyEnvironment();
    this.initPostProcessing();
    if (this.standalone) this.enableStandalone();
  }

  private initRenderer(): void {
    const canvas = document.createElement('canvas');
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: this.config.renderer?.antialias ?? true,
      // 截图需要从画布读取像素
      preserveDrawingBuffer: true,
    });
    // 双引擎叠加：关闭自动清除，由渲染循环手动控制（autoClear 为实例属性而非构造参数）
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.pixelRatioLimit));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.shadowMap.enabled = !!this.config.renderer?.shadowMap;

    // 将 Three 画布叠加在 Cesium 画布之上
    canvas.style.position = 'absolute';
    canvas.style.top = '0';
    canvas.style.left = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    this.container.appendChild(canvas);
    this.resize();
  }

  /** 纯三维：Z 轴朝天，轨道控制器、XY 地面网格、补光。相机先离开原点，避免首屏裁在模型内部。 */
  private enableStandalone(): void {
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(0, 0, 0);
    this.renderer.domElement.style.pointerEvents = 'auto';
    this.grid = new THREE.GridHelper(400, 40, 0x2f6f86, 0x1a3a48);
    this.grid.rotation.x = Math.PI / 2;
    this.grid.name = 'dt-ground-grid';
    this.grid.userData.ignorePick = true;
    this.scene.add(this.grid);
    this.fillLight = new THREE.DirectionalLight(0xd5e2f5, 0.48);
    this.fillLight.position.set(-42, -26, 36);
    this.scene.add(this.fillLight);
    if (this.dirLight) this.dirLight.position.set(36, 18, 80);
    this.frameBox(new THREE.Vector3(0, 0, 0), 40);
  }

  get hasOrbit(): boolean {
    return !!this.controls;
  }

  getOrbitTarget(): THREE.Vector3 {
    return this.controls?.target.clone() ?? new THREE.Vector3();
  }

  /** 只移动相机和裁剪面。zUp 与当前模式一致。 */
  frameBox(center: THREE.Vector3, radius: number): void {
    placeCameraForFocus(this.camera, center, radius, { zUp: this.standalone });
    if (this.controls) {
      this.controls.target.copy(center);
      this.controls.update();
    }
  }

  setGridVisible(visible: boolean): void {
    if (this.grid) this.grid.visible = visible;
  }

  /** 纯三维时关闭指针，把拖拽交还 2D 控件；融合模式始终不接管指针。 */
  setPointerEnabled(enabled: boolean): void {
    if (!this.standalone) return;
    this.renderer.domElement.style.pointerEvents = enabled ? 'auto' : 'none';
    if (this.controls) this.controls.enabled = enabled;
  }

  /**
   * 透明时清掉 scene.background，让画布 alpha 露出组件底色。
   * 不透明时用背景色铺满。后处理合成会变成不透明黑底，沙盘要透明时不要开 Bloom/Outline。
   */
  setBackground(options: { transparent: boolean; color?: string }): void {
    if (options.transparent) {
      this.scene.background = null;
      this.renderer.setClearColor(0x000000, 0);
      return;
    }
    const color = new THREE.Color(options.color ?? this.config.environment.background ?? '#0b1220');
    this.scene.background = color;
    this.renderer.setClearColor(color, 1);
  }

  private controlActivity: (() => void) | undefined;
  private readonly onControlSignal = (): void => {
    this.controlActivity?.();
  };

  /** 轨道开始或相机仍在变化时通知外部。沙盘用它维持阻尼期间的按需帧。 */
  bindControlActivity(listener: (() => void) | null): void {
    this.controlActivity = listener ?? undefined;
    if (!this.controls) return;
    this.controls.removeEventListener('start', this.onControlSignal);
    this.controls.removeEventListener('change', this.onControlSignal);
    if (!listener) return;
    this.controls.addEventListener('start', this.onControlSignal);
    this.controls.addEventListener('change', this.onControlSignal);
  }

  private applyEnvironment(): void {
    const env = this.config.environment;
    const ambientIntensity = env?.ambientIntensity ?? 0.6;
    this.ambient = new THREE.AmbientLight(0xffffff, ambientIntensity);
    this.scene.add(this.ambient);

    const dirIntensity = env?.directionalIntensity ?? 1.2;
    this.dirLight = new THREE.DirectionalLight(0xffffff, dirIntensity);
    const dp = env?.directionalPosition ?? { x: 50, y: 80, z: 50 };
    this.dirLight.position.set(dp.x, dp.y, dp.z);
    this.dirLight.castShadow = !!this.config.renderer?.shadowMap;
    this.scene.add(this.dirLight);

    this.renderer.toneMapping = mapToneMapping(env?.toneMapping);
    this.renderer.toneMappingExposure = env?.exposure ?? 1;
  }

  private initPostProcessing(): void {
    const pp = this.config.postProcessing;
    if (!pp) return;
    // 双引擎叠加时 Three 画布必须保持透明：EffectComposer 的离屏合成会输出
    // 不透明黑底，把下面的 Cesium 地球整块盖住（Bloom / Outline 都会，实测）。
    // 后处理只服务纯三维，叠加模式下直接走透明直出渲染。
    if (!this.standalone) return;
    const size = new THREE.Vector2(
      this.container.clientWidth || 1,
      this.container.clientHeight || 1,
    );
    const composer = new EffectComposer(this.renderer);
    composer.setPixelRatio(this.renderer.getPixelRatio());
    this.renderPass = new RenderPass(this.scene, this.camera);
    composer.addPass(this.renderPass);

    if (pp.bloom) {
      // strength/radius 拉高一档：大屏场景的楼体棱线、发光描边需要明显泛光
      // threshold 0.8：略高于白模漫反射亮度，只让 emissive 元素起光晕
      this.bloomPass = new UnrealBloomPass(size, 1.25, 0.55, 0.8);
      composer.addPass(this.bloomPass);
    }
    if (pp.outline) {
      this.outlinePass = new OutlinePass(size, this.scene, this.camera);
      this.outlinePass.edgeStrength = 3;
      this.outlinePass.edgeGlow = 0.4;
      composer.addPass(this.outlinePass);
    }
    this.composer = composer;
    this.resize();
  }

  /** 设置 OutlinePass 高亮目标（空数组清除高亮） */
  setOutlineTarget(objects: THREE.Object3D[]): void {
    if (this.outlinePass) {
      this.outlinePass.selectedObjects = objects;
    }
  }

  /** 设置 Outline 颜色（如高亮告警色） */
  setOutlineColor(color: string): void {
    if (this.outlinePass) {
      this.outlinePass.visibleEdgeColor.set(color);
      this.outlinePass.hiddenEdgeColor.set(color);
    }
  }

  /**
   * 推进特效动画并渲染一帧（autoClear=false，手动清后渲染）。
   * 返回值表示 Orbit 阻尼仍在改相机，调用方需要继续要帧。
   */
  render(dt: number): boolean {
    this.effects.update(dt);
    const moving = this.controls?.update() ?? false;
    // 仅当存在生效的后处理需求（Bloom 开启或有 Outline 高亮目标）时走 EffectComposer；
    // 否则直出渲染，避免无意义的离屏多遍 Pass，并保持 renderer.info 的 drawCalls/triangles 统计准确。
    const needComposer = Boolean(
      this.composer &&
      (this.bloomPass || (this.outlinePass && this.outlinePass.selectedObjects.length > 0)),
    );
    if (needComposer && this.composer) {
      this.composer.render();
    } else {
      this.renderer.clear();
      this.renderer.render(this.scene, this.camera);
    }
    return moving;
  }

  /** 同步尺寸（容器变化或窗口缩放时调用） */
  resize(): void {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    if (this.composer) {
      this.composer.setSize(w, h);
    }
  }

  /** 运行时更新环境/光照配置 */
  update(config: ThreeConfig): void {
    this.config = config;
    const env = config.environment;
    if (this.ambient && env?.ambientIntensity !== undefined) {
      this.ambient.intensity = env.ambientIntensity;
    }
    if (this.dirLight && env?.directionalIntensity !== undefined) {
      this.dirLight.intensity = env.directionalIntensity;
    }
    if (env?.toneMapping !== undefined) {
      this.renderer.toneMapping = mapToneMapping(env.toneMapping);
    }
    if (env?.exposure !== undefined) {
      this.renderer.toneMappingExposure = env.exposure;
    }
  }

  /** 释放全部 Three 资源与 WebGL 上下文 */
  destroy(): void {
    this.effects.clear();
    if (this.outlinePass) {
      this.outlinePass.selectedObjects = [];
      this.outlinePass.dispose();
      this.outlinePass = undefined;
    }
    if (this.bloomPass) {
      this.bloomPass.dispose();
      this.bloomPass = undefined;
    }
    this.composer?.dispose();
    this.composer = undefined;
    this.renderPass = undefined;
    if (this.ambient) {
      this.scene.remove(this.ambient);
      this.ambient = undefined;
    }
    if (this.dirLight) {
      this.scene.remove(this.dirLight);
      this.dirLight = undefined;
    }
    if (this.fillLight) {
      this.scene.remove(this.fillLight);
      this.fillLight = undefined;
    }
    this.controls?.dispose();
    this.controls = undefined;
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.geometry.dispose();
      const gridMaterial = this.grid.material as THREE.Material | THREE.Material[];
      if (Array.isArray(gridMaterial)) gridMaterial.forEach((material) => material.dispose());
      else gridMaterial.dispose();
      this.grid = undefined;
    }
    this.scene.clear();
    if (this.renderer) {
      this.renderer.renderLists?.dispose();
      this.renderer.dispose();
      // 显式通知浏览器释放 WebGL 上下文，防止 SPA 反复切换场景触达上下文上限
      this.renderer.forceContextLoss();
      const canvas = this.renderer.domElement;
      if (canvas.parentElement === this.container) {
        this.container.removeChild(canvas);
      }
    }
  }
}
