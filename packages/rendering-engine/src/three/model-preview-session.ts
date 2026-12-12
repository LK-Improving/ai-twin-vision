import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ModelLoader, type ModelFormat } from './model-loader';
import { explainModelError } from './model-error';
import { measureModel, type ModelMetrics } from './model-metrics';
import { placeCameraForFocus } from './framing';
import { disposeObject3D } from '../utils/dispose';

export interface ModelPreviewSourceResult {
  polygonCount: number;
  textureCount: number;
  boundingBox: ModelMetrics['boundingBox'];
  animations: string[];
}

export interface ModelPreviewSession {
  mount(canvas: HTMLCanvasElement): void;
  setSource(url: string, options?: { format?: ModelFormat }): Promise<ModelPreviewSourceResult>;
  setLocal(
    data: ArrayBuffer,
    fileName: string,
    resources?: Record<string, ArrayBuffer>,
  ): Promise<ModelPreviewSourceResult>;
  setGrid(visible: boolean): void;
  setWireframe(enabled: boolean): void;
  setAnimation(name: string | null): void;
  resize(width?: number, height?: number): void;
  capturePng(width?: number, height?: number): Promise<Blob>;
  dispose(): void;
}

export interface ModelPreviewSessionOptions {
  dracoPath?: string;
  ktx2Path?: string;
}

interface CurrentModel {
  root: THREE.Object3D;
  url?: string;
  owned: boolean;
  mixer?: THREE.AnimationMixer;
}

const SUPERSEDED = '模型预览已切换，忽略晚到结果';

/**
 * 资产预览会话。一个 canvas 一个 WebGL 上下文，Y-up 观察文件空间模型。
 * 不创建 TwinViewer。关闭或换源必须走 dispose / 请求代次。
 */
export function createModelPreviewSession(
  options: ModelPreviewSessionOptions = {},
): ModelPreviewSession {
  // 解码器与预览共用同一个 renderer：KTX2 需要 renderer.detectSupport 才能转码。
  let loader: ModelLoader | undefined;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
  camera.position.set(2.4, 1.6, 2.4);
  camera.up.set(0, 1, 0);

  let renderer: THREE.WebGLRenderer | undefined;
  let controls: OrbitControls | undefined;
  let grid: THREE.GridHelper | undefined;
  let raf = 0;
  let token = 0;
  let disposed = false;
  let gridVisible = true;
  let wireframe = false;
  let pendingAnimation: string | null = null;
  let current: CurrentModel | null = null;
  let lastTime = 0;

  const ambient = new THREE.AmbientLight(0xffffff, 0.55);
  const key = new THREE.DirectionalLight(0xffffff, 1.15);
  key.position.set(4, 8, 6);
  const fill = new THREE.DirectionalLight(0xd5e4f7, 0.45);
  fill.position.set(-6, 3, -4);
  scene.add(ambient, key, fill);

  function assertAlive(): void {
    if (disposed) throw new Error('模型预览会话已释放');
  }

  function ensureMounted(): void {
    assertAlive();
    if (!renderer) throw new Error('预览画布尚未挂载');
  }

  function applyGridFlag(): void {
    if (grid) grid.visible = gridVisible;
  }

  function applyWireframe(root: THREE.Object3D): void {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        const flagged = material as THREE.Material & { wireframe?: boolean };
        if (typeof flagged.wireframe === 'boolean') flagged.wireframe = wireframe;
      }
    });
  }

  function isolateMaterials(root: THREE.Object3D): void {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map((material) => material.clone())
        : mesh.material.clone();
    });
  }

  function releaseMaterialsOnly(root: THREE.Object3D): void {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) material.dispose();
    });
  }

  function releaseCurrent(): void {
    if (!current) return;
    current.mixer?.stopAllAction();
    current.mixer?.uncacheRoot(current.root);
    scene.remove(current.root);
    if (current.owned) disposeObject3D(current.root);
    else {
      releaseMaterialsOnly(current.root);
      if (current.url) loader?.unref(current.url);
    }
    current = null;
  }

  function frame(root: THREE.Object3D, meta: ModelMetrics): void {
    const center = new THREE.Vector3(
      meta.boundingBox.center.x,
      meta.boundingBox.center.y,
      meta.boundingBox.center.z,
    );
    const radius = Math.max(meta.boundingBox.radius, 0.05);
    placeCameraForFocus(camera, center, radius, {
      zUp: false,
      viewDirection: new THREE.Vector3(1, 0.7, 1),
    });
    controls?.target.copy(center);
    controls?.update();
    if (grid) {
      const span = Math.max(meta.boundingBox.size.x, meta.boundingBox.size.z, 1);
      grid.scale.set(span / 10, 1, span / 10);
      grid.position.y = meta.boundingBox.min.y;
    }
  }

  function applyAnimation(): void {
    if (!current) return;
    if (!current.mixer) current.mixer = new THREE.AnimationMixer(current.root);
    current.mixer.stopAllAction();
    if (!pendingAnimation) return;
    const clips = (current.root.userData.animations as THREE.AnimationClip[] | undefined) ?? [];
    const clip = clips.find((item) => item.name === pendingAnimation);
    if (!clip) return;
    current.mixer.clipAction(clip).reset().play();
  }

  function attach(
    root: THREE.Object3D,
    meta: ModelMetrics,
    owned: boolean,
    url?: string,
  ): ModelPreviewSourceResult {
    isolateMaterials(root);
    root.userData.modelMeta = meta;
    scene.add(root);
    current = { root, url, owned };
    applyWireframe(root);
    frame(root, meta);
    applyAnimation();
    return {
      polygonCount: meta.polygonCount,
      textureCount: meta.textureCount,
      boundingBox: meta.boundingBox,
      animations: meta.animations,
    };
  }

  function loop(now: number): void {
    if (disposed || !renderer) return;
    const dt = Math.min(0.1, lastTime ? (now - lastTime) / 1000 : 0);
    lastTime = now;
    controls?.update();
    current?.mixer?.update(dt);
    renderer.render(scene, camera);
    raf = requestAnimationFrame(loop);
  }

  function startLoop(): void {
    if (raf || !renderer) return;
    lastTime = 0;
    raf = requestAnimationFrame(loop);
  }

  return {
    mount(canvas: HTMLCanvasElement): void {
      assertAlive();
      if (renderer) throw new Error('预览会话已挂载');
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
      });
      renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x12181f, 1);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      loader = new ModelLoader({
        dracoPath: options.dracoPath,
        ktx2Path: options.ktx2Path,
        renderer,
      });
      controls = new OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.target.set(0, 0, 0);
      grid = new THREE.GridHelper(10, 20, 0x3d6d82, 0x243848);
      grid.visible = gridVisible;
      grid.userData.ignorePick = true;
      scene.add(grid);
      const width = canvas.clientWidth || canvas.width || 320;
      const height = canvas.clientHeight || canvas.height || 200;
      this.resize(width, height);
      controls.update();
      startLoop();
    },

    async setSource(
      url: string,
      sourceOptions: { format?: ModelFormat } = {},
    ): Promise<ModelPreviewSourceResult> {
      ensureMounted();
      const activeLoader = loader;
      if (!activeLoader) throw new Error('预览加载器尚未就绪');
      const request = ++token;
      releaseCurrent();
      let object: THREE.Object3D;
      try {
        object = await activeLoader.load(url, sourceOptions);
      } catch (err) {
        if (request !== token || disposed) throw new Error(SUPERSEDED);
        throw new Error(explainModelError(err, sourceOptions.format ?? '模型'));
      }
      if (request !== token || disposed) {
        if (!disposed) activeLoader.unref(url);
        throw new Error(SUPERSEDED);
      }
      const meta =
        (object.userData.modelMeta as ModelMetrics | undefined) ??
        measureModel(object, (object.userData.animationNames as string[] | undefined) ?? []);
      return attach(object, meta, false, url);
    },

    async setLocal(
      data: ArrayBuffer,
      fileName: string,
      resources?: Record<string, ArrayBuffer>,
    ): Promise<ModelPreviewSourceResult> {
      ensureMounted();
      const activeLoader = loader;
      if (!activeLoader) throw new Error('预览加载器尚未就绪');
      const request = ++token;
      releaseCurrent();
      let parsed: Awaited<ReturnType<ModelLoader['parse']>>;
      try {
        parsed = await activeLoader.parse(data, fileName, resources);
      } catch (err) {
        if (request !== token || disposed) throw new Error(SUPERSEDED);
        throw new Error(explainModelError(err, fileName || '本地模型'));
      }
      if (request !== token || disposed) {
        disposeObject3D(parsed.object);
        throw new Error(SUPERSEDED);
      }
      parsed.object.userData.animations = parsed.animations;
      return attach(parsed.object, parsed.meta, true);
    },

    setGrid(visible: boolean): void {
      gridVisible = visible;
      applyGridFlag();
    },

    setWireframe(enabled: boolean): void {
      wireframe = enabled;
      if (current) applyWireframe(current.root);
    },

    setAnimation(name: string | null): void {
      pendingAnimation = name;
      applyAnimation();
    },

    resize(width?: number, height?: number): void {
      if (!renderer) return;
      const canvas = renderer.domElement;
      const w = width && width > 0 ? width : canvas.clientWidth || 1;
      const h = height && height > 0 ? height : canvas.clientHeight || 1;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    },

    async capturePng(width = 320, height = 200): Promise<Blob> {
      ensureMounted();
      const active = renderer;
      if (!active) throw new Error('预览画布尚未挂载');
      const canvas = active.domElement;
      const prevRatio = active.getPixelRatio() || 1;
      const prevSize = active.getSize(new THREE.Vector2());
      const prevAspect = camera.aspect;
      active.setPixelRatio(1);
      active.setSize(width, height, false);
      camera.aspect = width / Math.max(height, 1);
      camera.updateProjectionMatrix();
      active.render(scene, camera);
      try {
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((result) => {
            if (result) resolve(result);
            else reject(new Error('无法导出 PNG'));
          }, 'image/png');
        });
        return blob;
      } finally {
        // 先按 CSS 逻辑尺寸恢复，再恢复像素比：setPixelRatio 内部会再乘一次 DPR，
        // 若把设备像素宽当逻辑宽传入，每次截图都会让缓冲区翻倍。
        active.setPixelRatio(1);
        active.setSize(prevSize.x, prevSize.y, false);
        active.setPixelRatio(prevRatio);
        camera.aspect = prevAspect;
        camera.updateProjectionMatrix();
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      token += 1;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      releaseCurrent();
      controls?.dispose();
      controls = undefined;
      if (grid) {
        scene.remove(grid);
        grid.geometry.dispose();
        const material = grid.material as THREE.Material | THREE.Material[];
        if (Array.isArray(material)) material.forEach((item) => item.dispose());
        else material.dispose();
        grid = undefined;
      }
      scene.remove(ambient, key, fill);
      loader?.dispose();
      loader = undefined;
      if (renderer) {
        renderer.renderLists?.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        renderer = undefined;
      }
    },
  };
}
