import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { disposeObject3D, disposeMaterial } from '../utils/dispose';
import { measureModel, type ModelMetrics } from './model-metrics';

/** 支持的模型格式 */
export type ModelFormat = 'GLTF' | 'GLB' | 'FBX' | 'OBJ' | 'AUTO';

/** Three 包内解码器由 Builder 分发到站点根路径 */
export const MODEL_DECODER_PATHS = {
  draco: '/draco/',
  ktx2: '/basis/',
} as const;

export interface ModelLoadOptions {
  /** 显式指定格式，缺省按扩展名推断 */
  format?: ModelFormat;
  /** 进度回调，0-100 */
  onProgress?: (percent: number) => void;
}

export interface ModelLoaderOptions {
  /** DRACO 解码器路径（gltf 压缩几何），默认 /draco/ */
  dracoPath?: string;
  /** KTX2 / Basis 转码器路径，默认 /basis/ */
  ktx2Path?: string;
  /** 用于 KTX2 能力探测的渲染器 */
  renderer?: THREE.WebGLRenderer;
  /** 按需渲染的视口在 FBX 依赖贴图加载结束后补帧。 */
  onFbxTexture?: (modelUrl: string) => void;
}

export interface ParsedModel {
  /** 调用方独占的对象，可 disposeObject3D；不会进入 URL 引用计数 */
  object: THREE.Object3D;
  animations: THREE.AnimationClip[];
  meta: ModelMetrics;
}

const DISPOSED_MESSAGE = 'ModelLoader 已释放，忽略晚到的模型结果';

/**
 * 模型加载器。
 *
 * - 支持 GLTF/GLB（可选 DRACO 压缩几何、KTX2 压缩贴图）、FBX、OBJ；
 * - load() 仍返回源对象的 clone，并按 url 做引用计数；
 * - 动画轨道会按 clone 后的节点 uuid 重写，挂在返回对象的 userData.animations；
 * - 文件空间元数据挂在 userData.modelMeta；
 * - dispose 会抬高代次，晚到的解码结果直接释放，不再写入缓存。
 */
export class ModelLoader {
  private readonly gltfLoader = new GLTFLoader();
  private readonly fbxLoader = new FBXLoader();
  private readonly objLoader = new OBJLoader();
  private readonly dracoLoader?: DRACOLoader;
  private readonly ktx2Loader?: KTX2Loader;

  /** url → 已解码的源对象（尚未加入场景，供 clone 使用） */
  private readonly sources = new Map<string, THREE.Object3D>();
  /** url → 引用计数 */
  private readonly refCounts = new Map<string, number>();
  /** url → 源动画（不可直接绑到 clone，uuid 会变） */
  private readonly clips = new Map<string, THREE.AnimationClip[]>();
  /** url → 文件空间测量，源对象保持加载时的姿态 */
  private readonly metas = new Map<string, ModelMetrics>();
  /** url → 正在进行的加载 Promise（并发去重，避免同 URL 重复下载和解码） */
  private readonly inFlight = new Map<string, Promise<THREE.Object3D>>();
  /** 已注册的 onProgress（按 url 暂存） */
  private readonly progressMap = new Map<string, (percent: number) => void>();
  /** dispose 后递增，丢弃仍在飞的解码回调 */
  private epoch = 0;

  private readonly onFbxTexture?: ModelLoaderOptions['onFbxTexture'];

  constructor(opts: ModelLoaderOptions = {}) {
    this.onFbxTexture = opts.onFbxTexture;
    const dracoPath = opts.dracoPath ?? MODEL_DECODER_PATHS.draco;
    const ktx2Path = opts.ktx2Path ?? MODEL_DECODER_PATHS.ktx2;

    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath(dracoPath);
    this.gltfLoader.setDRACOLoader(this.dracoLoader);

    if (opts.renderer) {
      this.ktx2Loader = new KTX2Loader();
      this.ktx2Loader.setTranscoderPath(ktx2Path);
      this.ktx2Loader.detectSupport(opts.renderer);
      this.gltfLoader.setKTX2Loader(this.ktx2Loader);
    }
  }

  /** 按扩展名推断模型格式 */
  static guessFormat(url: string): ModelFormat {
    const lower = url.toLowerCase().split('?')[0].split('#')[0];
    if (lower.endsWith('.glb')) return 'GLB';
    if (lower.endsWith('.gltf')) return 'GLTF';
    if (lower.endsWith('.fbx')) return 'FBX';
    if (lower.endsWith('.obj')) return 'OBJ';
    return 'AUTO';
  }

  /** 加载模型，返回已加入场景可用的对象（源的 clone）。支持同 URL 并发去重。 */
  load(url: string, options: ModelLoadOptions = {}): Promise<THREE.Object3D> {
    const format = options.format ?? ModelLoader.guessFormat(url);
    const epoch = this.epoch;
    if (options.onProgress) this.progressMap.set(url, options.onProgress);

    const cached = this.sources.get(url);
    if (cached) {
      // 旧实例可能在本轮同步归还最后一个引用，先为待交付的实例保留源。
      this.bumpRef(url);
      return Promise.resolve().then(() => {
        if (epoch !== this.epoch || this.sources.get(url) !== cached)
          throw new Error(DISPOSED_MESSAGE);
        return this.decorate(url, cached);
      });
    }

    const pending = this.inFlight.get(url);
    if (pending) {
      return pending.then((source) => this.deliver(url, source, epoch));
    }

    const fetchPromise = new Promise<THREE.Object3D>((resolve, reject) => {
      const onProgress = (evt: ProgressEvent) => {
        const cb = this.progressMap.get(url);
        if (cb && evt.total > 0) cb(Math.round((evt.loaded / evt.total) * 100));
      };

      const onLoaded = (obj: THREE.Object3D, animations: THREE.AnimationClip[] = []) => {
        this.inFlight.delete(url);
        this.progressMap.delete(url);
        if (epoch !== this.epoch) {
          disposeObject3D(obj);
          reject(new Error(DISPOSED_MESSAGE));
          return;
        }
        this.sources.set(url, obj);
        this.clips.set(url, animations);
        const names = animations.map((clip) => clip.name).filter((name) => name.length > 0);
        this.metas.set(url, measureModel(obj, names));
        if (!this.refCounts.has(url)) this.refCounts.set(url, 0);
        resolve(obj);
      };

      const onError = (e: unknown) => {
        this.inFlight.delete(url);
        this.progressMap.delete(url);
        reject(e instanceof Error ? e : new Error(typeof e === 'string' ? e : '模型加载失败'));
      };

      try {
        switch (format) {
          case 'FBX': {
            // FBX 解析返回时贴图可能还在下载。独立 manager 避免不同源的进度互相唤醒。
            const manager = this.onFbxTexture ? new THREE.LoadingManager() : undefined;
            const loader = manager ? new FBXLoader(manager) : this.fbxLoader;
            loader.load(
              url,
              (obj) => {
                onLoaded(obj, readAnimations(obj));
                if (manager) {
                  manager.onProgress = (resource) => {
                    if (resource !== url && this.sources.get(url) === obj) this.onFbxTexture?.(url);
                  };
                }
              },
              onProgress,
              onError,
            );
            break;
          }
          case 'OBJ':
            this.objLoader.load(url, (obj) => onLoaded(obj), onProgress, onError);
            break;
          case 'GLTF':
          case 'GLB':
          case 'AUTO':
          default:
            this.gltfLoader.load(
              url,
              (gltf) => onLoaded(gltf.scene, gltf.animations ?? []),
              onProgress,
              onError,
            );
            break;
        }
      } catch (err) {
        onError(err);
      }
    });

    this.inFlight.set(url, fetchPromise);
    return fetchPromise.then((source) => this.deliver(url, source, epoch));
  }

  /**
   * 解析本地 GLB/GLTF/FBX/OBJ。
   * 返回的对象不进入 URL 缓存，调用方负责 disposeObject3D。
   * resources 的 key 是 glTF 引用的文件名，供未打包的 .gltf 找 bin 和贴图。
   */
  async parse(
    data: ArrayBuffer,
    fileName: string,
    resources?: Record<string, ArrayBuffer>,
  ): Promise<ParsedModel> {
    if (!data.byteLength) throw new Error('模型数据为空');
    const format = resolveBufferFormat(data, fileName);
    let object: THREE.Object3D;
    let animations: THREE.AnimationClip[] = [];
    if (format === 'FBX') {
      object = this.fbxLoader.parse(data, '') as THREE.Group;
      animations = readAnimations(object);
    } else if (format === 'OBJ') {
      object = this.objLoader.parse(new TextDecoder().decode(data));
    } else {
      const gltf = await this.parseGltf(data, resources);
      object = gltf.scene;
      animations = gltf.animations ?? [];
    }
    const names = animations.map((clip) => clip.name).filter((name) => name.length > 0);
    const meta = measureModel(object, names);
    object.userData.animations = animations;
    object.userData.animationNames = names;
    object.userData.modelMeta = meta;
    return { object, animations, meta };
  }

  /** 增加一次引用计数 */
  private bumpRef(url: string): void {
    const n = this.refCounts.get(url) ?? 0;
    this.refCounts.set(url, n + 1);
  }

  private deliver(url: string, source: THREE.Object3D, epoch: number): THREE.Object3D {
    if (epoch !== this.epoch) throw new Error(DISPOSED_MESSAGE);
    this.bumpRef(url);
    return this.decorate(url, source);
  }

  private decorate(url: string, source: THREE.Object3D): THREE.Object3D {
    const cloned = cloneWithAnimations(source, this.clips.get(url) ?? []);
    const meta = this.metas.get(url);
    if (meta) cloned.userData.modelMeta = meta;
    return cloned;
  }

  private async parseGltf(
    data: ArrayBuffer,
    resources?: Record<string, ArrayBuffer>,
  ): Promise<GLTF> {
    const manager = new THREE.LoadingManager();
    const blobs: string[] = [];
    if (resources && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      manager.setURLModifier((raw) => {
        const name = decodeURIComponent(raw.split('?')[0].split('/').pop() ?? raw);
        const buffer = resources[name] ?? resources[raw];
        if (!buffer) return raw;
        const blob = new Blob([buffer]);
        const objectUrl = URL.createObjectURL(blob);
        blobs.push(objectUrl);
        return objectUrl;
      });
    }
    const loader = new GLTFLoader(manager);
    if (this.dracoLoader) loader.setDRACOLoader(this.dracoLoader);
    if (this.ktx2Loader) loader.setKTX2Loader(this.ktx2Loader);
    try {
      return await new Promise<GLTF>((resolve, reject) => {
        loader.parse(data, '', resolve, (err) => reject(err));
      });
    } finally {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const objectUrl of blobs) URL.revokeObjectURL(objectUrl);
      }
    }
  }

  /**
   * 释放一个实体持有的模型引用。
   * 计数归零时真正 dispose 源资源（几何体 / 材质 / 贴图）。
   * load() 的 clone 与源共享几何，不要对 clone 调用 disposeObject3D。
   */
  unref(url: string): void {
    const n = this.refCounts.get(url);
    if (n === undefined) return;
    if (n <= 1) {
      const source = this.sources.get(url);
      if (source) disposeObject3D(source);
      this.sources.delete(url);
      this.refCounts.delete(url);
      this.clips.delete(url);
      this.metas.delete(url);
    } else {
      this.refCounts.set(url, n - 1);
    }
  }

  /** 是否已在缓存中 */
  has(url: string): boolean {
    return this.sources.has(url);
  }

  /** 释放该 url 对应源的全部资源（即使仍有引用也会强制清理） */
  disposeSource(url: string): void {
    const source = this.sources.get(url);
    if (source) disposeObject3D(source);
    this.sources.delete(url);
    this.refCounts.delete(url);
    this.clips.delete(url);
    this.metas.delete(url);
  }

  /** 释放全部已加载模型资源（destroy 时调用） */
  dispose(): void {
    this.epoch += 1;
    this.inFlight.clear();
    for (const source of this.sources.values()) {
      disposeObject3D(source);
    }
    this.sources.clear();
    this.refCounts.clear();
    this.clips.clear();
    this.metas.clear();
    this.progressMap.clear();
    this.dracoLoader?.dispose();
    this.ktx2Loader?.dispose();
  }
}

function readAnimations(object: THREE.Object3D): THREE.AnimationClip[] {
  const clips = (object as THREE.Object3D & { animations?: THREE.AnimationClip[] }).animations;
  return Array.isArray(clips) ? clips : [];
}

function resolveBufferFormat(data: ArrayBuffer, fileName: string): ModelFormat {
  const guessed = ModelLoader.guessFormat(fileName);
  if (guessed !== 'AUTO') return guessed;
  if (data.byteLength >= 4) {
    const magic = new Uint8Array(data, 0, 4);
    if (magic[0] === 0x67 && magic[1] === 0x6c && magic[2] === 0x54 && magic[3] === 0x46) {
      return 'GLB';
    }
  }
  return 'GLTF';
}

// 普通 clone 回退时骨骼仍属于源模型，仅记录真正独立的 Skeleton。
const cloneSkeletons = new WeakMap<THREE.Object3D, Set<THREE.Skeleton>>();

export function releaseCloneSkeletons(root: THREE.Object3D): void {
  root.traverse((node) => {
    const owned = cloneSkeletons.get(node);
    if (!owned) return;
    cloneSkeletons.delete(node);
    for (const skeleton of owned) skeleton.dispose();
  });
}

/** clone 后重写动画轨道里的节点 uuid，否则剪辑仍指向源对象 */
function cloneWithAnimations(source: THREE.Object3D, clips: THREE.AnimationClip[]): THREE.Object3D {
  let cloned: THREE.Object3D;
  try {
    cloned = cloneSkinned(source);
  } catch {
    cloned = source.clone(true);
  }
  const mapping = new Map<string, string>();
  const stack: Array<[THREE.Object3D, THREE.Object3D]> = [[source, cloned]];
  while (stack.length) {
    const pair = stack.pop();
    if (!pair) break;
    const [from, to] = pair;
    mapping.set(from.uuid, to.uuid);
    if (
      to instanceof THREE.SkinnedMesh &&
      to.skeleton &&
      to.skeleton !== (from as THREE.SkinnedMesh).skeleton
    ) {
      const owned = cloneSkeletons.get(cloned) ?? new Set<THREE.Skeleton>();
      owned.add(to.skeleton);
      cloneSkeletons.set(cloned, owned);
    }
    const count = Math.min(from.children.length, to.children.length);
    for (let i = 0; i < count; i += 1) stack.push([from.children[i], to.children[i]]);
  }
  const nextClips = clips.map((clip) => {
    const tracks = clip.tracks.map((track) => {
      const clonedTrack = track.clone();
      const dot = track.name.indexOf('.');
      if (dot <= 0) return clonedTrack;
      const mapped = mapping.get(track.name.slice(0, dot));
      if (mapped) clonedTrack.name = mapped + track.name.slice(dot);
      return clonedTrack;
    });
    return new THREE.AnimationClip(clip.name, clip.duration, tracks);
  });
  cloned.userData = { ...cloned.userData };
  cloned.userData.animations = nextClips;
  cloned.userData.animationNames = nextClips
    .map((clip) => clip.name)
    .filter((name) => name.length > 0);
  return cloned;
}

/** 重新导出，便于调用方统一释放单个对象 */
export { disposeObject3D, disposeMaterial };
