import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { SandboxSession, getSandboxContextCount } from '../three/sandbox-session';
import type { SandboxLoader, SandboxView } from '../three/sandbox-session';
import { ModelLoader } from '../three/model-loader';

class FakeElement {
  readonly listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, handler: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(handler);
  }

  removeEventListener(type: string, handler: EventListener): void {
    this.listeners.get(type)?.delete(handler);
  }

  getBoundingClientRect(): DOMRect {
    return {
      left: 0,
      top: 0,
      width: 400,
      height: 300,
      right: 400,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  }

  dispatch(type: string, init: { clientX: number; clientY: number; buttons?: number }): void {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(init as unknown as Event);
    }
  }
}

interface Harness {
  element: FakeElement;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  view: SandboxView;
  loader: SandboxLoader & { dispose: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> };
  queue: Array<{ id: number; cb: (time: number) => void }>;
  frames: number[];
  backgrounds: Array<{ transparent: boolean; color?: string }>;
  resizes: number;
  framed: Array<{ radius: number }>;
  activity: (() => void) | null;
  moving: number;
}

function harness(): Harness {
  const element = new FakeElement();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 400 / 300, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const queue: Harness['queue'] = [];
  const frames: number[] = [];
  const backgrounds: Harness['backgrounds'] = [];
  const framed: Harness['framed'] = [];
  let resizes = 0;
  const state = {
    activity: null as (() => void) | null,
    moving: 0,
  };
  const view: SandboxView = {
    scene,
    camera,
    render() {
      frames.push(1);
      const keep = state.moving > 0;
      if (state.moving > 0) state.moving -= 1;
      return keep;
    },
    resize() {
      resizes += 1;
    },
    frameBox(_center, radius) {
      framed.push({ radius });
    },
    setBackground(options) {
      backgrounds.push(options);
    },
    bindControlActivity(listener) {
      state.activity = listener;
    },
    setPointerEnabled() {
      return undefined;
    },
    destroy() {
      return undefined;
    },
  };
  const loader = {
    load: vi.fn(async () => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))),
    unref: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    element,
    scene,
    camera,
    view,
    loader,
    queue,
    frames,
    backgrounds,
    framed,
    get resizes() {
      return resizes;
    },
    get activity() {
      return state.activity;
    },
    set activity(value) {
      state.activity = value;
    },
    get moving() {
      return state.moving;
    },
    set moving(value) {
      state.moving = value;
    },
  };
}

function session(
  box: Harness,
  extra: { trackContext?: boolean; loader?: SandboxLoader } = {},
): SandboxSession {
  let seq = 1;
  return new SandboxSession({
    container: box.element as unknown as HTMLElement,
    view: box.view,
    loader: extra.loader ?? box.loader,
    autoStart: false,
    trackContext: extra.trackContext,
    scheduleFrame: (cb) => {
      const id = seq;
      seq += 1;
      box.queue.push({ id, cb });
      return id;
    },
    cancelFrame: (id) => {
      const index = box.queue.findIndex((item) => item.id === id);
      if (index >= 0) box.queue.splice(index, 1);
    },
  });
}

function flush(box: Harness, time = 16): void {
  const item = box.queue.shift();
  item?.cb(time);
}

describe('SandboxSession', () => {
  it('默认透明背景，静止时 invalidate 只画到阻尼结束', () => {
    const box = harness();
    box.moving = 2;
    const view = session(box);
    expect(box.backgrounds).toEqual([{ transparent: true, color: undefined }]);
    view.invalidate();
    expect(box.queue).toHaveLength(1);
    view.invalidate();
    expect(box.queue).toHaveLength(1);

    flush(box, 0);
    flush(box, 32);
    flush(box, 48);
    expect(box.frames).toHaveLength(3);
    expect(box.queue).toHaveLength(0);

    view.invalidate();
    view.setRenderingEnabled(false);
    expect(box.queue).toHaveLength(0);
    flush(box);
    expect(box.frames).toHaveLength(3);
    view.destroy();
  });

  it('轨道活动在空闲时重新要帧，隐藏后不再渲染', () => {
    const box = harness();
    const view = session(box);
    box.activity?.();
    expect(box.queue).toHaveLength(1);
    view.setRenderingEnabled(false);
    expect(box.queue).toHaveLength(0);
    box.activity?.();
    flush(box);
    expect(box.frames).toHaveLength(0);
    view.setRenderingEnabled(true);
    flush(box);
    expect(box.frames).toHaveLength(1);
    view.destroy();
  });

  it('resize 转发到视图并要一帧', () => {
    const box = harness();
    const view = session(box);
    view.resize();
    expect(box.resizes).toBe(1);
    expect(box.queue).toHaveLength(1);
    view.destroy();
  });

  it('Y-up 模型包进 Z-up，legacy 旋转和 Z_UP 不再套一层', async () => {
    const box = harness();
    const view = session(box);
    await view.setModels([{ id: 'gltf', url: 'park.glb' }]);
    const wrapped = box.scene.children.find((item) => item.userData.enuAligned);
    expect(wrapped).toBeTruthy();
    expect(wrapped?.userData.entityId).toBe('gltf');
    expect(wrapped?.children[0]?.rotation.x).toBeCloseTo(Math.PI / 2);
    expect(box.framed.length).toBe(1);

    await view.setModels([{ id: 'legacy', url: 'legacy.glb', rotation: { x: 90, y: 0, z: 0 } }]);
    const legacy = box.scene.children[0];
    expect(legacy.userData.enuAligned).toBeUndefined();
    expect(legacy.userData.entityId).toBe('legacy');
    expect(legacy.rotation.x).toBeCloseTo(Math.PI / 2);
    expect(box.scene.children.some((item) => item.userData.enuAligned)).toBe(false);

    await view.setModels([{ id: 'z', url: 'z.glb', axis: 'Z_UP' }]);
    expect(box.scene.children[0].userData.entityId).toBe('z');
    expect(box.scene.children[0].rotation.x).toBe(0);
    expect(box.loader.unref).toHaveBeenCalledWith('park.glb');
    expect(box.loader.unref).toHaveBeenCalledWith('legacy.glb');
    view.destroy();
    expect(box.loader.dispose).not.toHaveBeenCalled();
  });

  it('销毁或换源之后，晚到的模型只归还引用，不写进场景', async () => {
    const box = harness();
    let resolveLate: (obj: THREE.Object3D) => void = () => undefined;
    box.loader.load = vi.fn(
      (url: string) =>
        new Promise<THREE.Object3D>((resolve) => {
          if (url === 'late.glb') resolveLate = resolve;
          else resolve(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
        }),
    );
    const view = session(box);
    const pending = view.setModels([{ id: 'late', url: 'late.glb' }]);
    view.destroy();
    const late = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    resolveLate(late);
    await pending;
    expect(box.loader.unref).toHaveBeenCalledWith('late.glb');
    expect(box.scene.children).toHaveLength(0);

    const next = harness();
    let resolveFirst: (obj: THREE.Object3D) => void = () => undefined;
    next.loader.load = vi.fn((url: string) => {
      if (url === 'a.glb') {
        return new Promise<THREE.Object3D>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
    });
    const second = session(next);
    const firstLoad = second.setModels([{ id: 'a', url: 'a.glb' }]);
    const secondLoad = second.setModels([{ id: 'b', url: 'b.glb', axis: 'Z_UP' }]);
    resolveFirst(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
    await Promise.all([firstLoad, secondLoad]);
    expect(next.loader.unref).toHaveBeenCalledWith('a.glb');
    expect(next.scene.children.map((item) => item.userData.entityId)).toEqual(['b']);
    second.destroy();
  });

  it('缺 URL 和加载失败的占位体按局部坐标变换，不叠加轴转换或互相重叠', async () => {
    const box = harness();
    box.loader.load = vi.fn(async () => {
      throw new Error('missing');
    });
    const view = session(box);
    await view.setModels([
      { id: 'empty', position: { x: -8, y: 2, z: 1 }, rotation: { x: 0, y: 0, z: 90 }, scale: 2 },
      {
        id: 'bad',
        url: 'bad.glb',
        position: { x: 8, y: 2, z: 1 },
        rotation: { x: 90, y: 0, z: 0 },
        scale: { x: 1, y: 2, z: 3 },
      },
      { id: 'bad2', url: 'bad2.glb', position: { x: 20, y: 2, z: 1 } },
    ]);
    const [empty, bad, bad2] = box.scene.children;
    expect(empty.position.toArray()).toEqual([-8, 2, 1]);
    expect(empty.rotation.x).toBe(0);
    expect(empty.rotation.z).toBeCloseTo(Math.PI / 2);
    expect(empty.scale.toArray()).toEqual([2, 2, 2]);
    expect(bad.position.toArray()).toEqual([8, 2, 1]);
    expect(bad.rotation.x).toBeCloseTo(Math.PI / 2);
    expect(bad.scale.toArray()).toEqual([1, 2, 3]);
    expect(
      new THREE.Box3().setFromObject(bad).intersectsBox(new THREE.Box3().setFromObject(bad2)),
    ).toBe(false);
    view.destroy();
  });

  it('加载失败时用占位体，占位体由会话释放而不是 unref', async () => {
    const box = harness();
    box.loader.load = vi.fn(async () => {
      throw new Error('missing');
    });
    const view = session(box);
    await view.setModels([{ id: 'missing', url: 'missing.glb' }]);
    expect(box.loader.unref).not.toHaveBeenCalled();
    expect(box.scene.children[0]?.userData.placeholder).toBe(true);
    expect(box.scene.children[0]?.userData.entityId).toBe('missing');
    view.destroy();
    expect(box.scene.children).toHaveLength(0);
  });

  it('点击视口中心能拾取模型，且不依赖整块画布', async () => {
    const box = harness();
    const view = session(box);
    const clicks: string[] = [];
    const hovers: string[] = [];
    view.on('click', (payload) => clicks.push(payload.id));
    view.on('hover', (payload) => hovers.push(payload.id));
    await view.setModels([{ id: 'box', url: 'box.glb', axis: 'Z_UP' }]);
    box.element.dispatch('click', { clientX: 200, clientY: 150 });
    box.element.dispatch('pointermove', { clientX: 200, clientY: 150, buttons: 0 });
    expect(clicks).toEqual(['box']);
    expect(hovers).toEqual(['box']);
    view.destroy();
    box.element.dispatch('click', { clientX: 200, clientY: 150 });
    expect(clicks).toEqual(['box']);
  });

  it('只有标记占用上下文的会话才计入监测，重复销毁不把计数打成负数', () => {
    expect(getSandboxContextCount()).toBe(0);
    const first = session(harness(), { trackContext: true });
    const second = session(harness(), { trackContext: true });
    const ignored = session(harness());
    expect(getSandboxContextCount()).toBe(2);
    first.destroy();
    first.destroy();
    expect(getSandboxContextCount()).toBe(1);
    second.destroy();
    ignored.destroy();
    expect(getSandboxContextCount()).toBe(0);
  });

  it('同源骨骼实例卸载、换源和重复销毁只释放各自的骨骼一次', async () => {
    const source = new THREE.Group();
    const bone = new THREE.Bone();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([0, 0, 0, 0], 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute([1, 0, 0, 0], 4));
    const skin = new THREE.SkinnedMesh(geometry);
    skin.bind(new THREE.Skeleton([bone]));
    source.add(bone, skin);
    const sourceDispose = vi.spyOn(skin.skeleton, 'dispose');
    const load = vi.spyOn(FBXLoader.prototype, 'load').mockImplementation((_url, done) => {
      queueMicrotask(() => done(source));
    });
    const loader = new ModelLoader();
    const a = harness();
    const b = harness();
    const first = session(a, { loader });
    const second = session(b, { loader });
    const entry = { id: 'skin', url: 'skin.fbx', axis: 'Z_UP' as const };
    const watchSkeleton = (box: Harness) => {
      const mesh = box.scene.children[0].children[1] as THREE.SkinnedMesh;
      expect(mesh.skeleton).not.toBe(skin.skeleton);
      mesh.skeleton.computeBoneTexture();
      mesh.parent!.add(mesh.clone());
      return vi.spyOn(mesh.skeleton, 'dispose');
    };
    try {
      await first.setModels([entry]);
      await second.setModels([entry]);
      const removed = watchSkeleton(a);
      const retained = watchSkeleton(b);
      await first.setModels([]);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(retained).not.toHaveBeenCalled();
      await first.setModels([entry]);
      const replaced = watchSkeleton(a);
      await first.setModels([{ id: 'other' }]);
      expect(replaced).toHaveBeenCalledTimes(1);
      expect(retained).not.toHaveBeenCalled();
      // 骨骼克隆失败时普通 clone 会共享源 Skeleton。
      vi.spyOn(skin.skeleton, 'clone').mockImplementationOnce(() => {
        throw new Error('clone');
      });
      await first.setModels([entry]);
      second.destroy();
      second.destroy();
      expect(retained).toHaveBeenCalledTimes(1);
      expect((a.scene.children[0].children[1] as THREE.SkinnedMesh).skeleton).toBe(skin.skeleton);
      first.destroy();
      expect(sourceDispose).not.toHaveBeenCalled();
    } finally {
      first.destroy();
      second.destroy();
      loader.dispose();
      load.mockRestore();
    }
  });

  it('同一模型的两个实例不共享材质，卸下时不释放共享几何，且只 unref 一次', async () => {
    const box = harness();
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshBasicMaterial({ color: 0xff0000 });
    const geometryDispose = vi.spyOn(geometry, 'dispose');
    const sourceDispose = vi.spyOn(material, 'dispose');
    box.loader.load = vi.fn(async () => new THREE.Mesh(geometry, material));
    const view = session(box);
    await view.setModels([
      { id: 'a', url: 'm.glb', axis: 'Z_UP' },
      { id: 'b', url: 'm.glb', axis: 'Z_UP' },
    ]);
    const meshes = box.scene.children as THREE.Mesh[];
    expect(meshes).toHaveLength(2);
    expect(meshes[0].geometry).toBe(geometry);
    expect(meshes[1].geometry).toBe(geometry);
    expect(meshes[0].material).not.toBe(meshes[1].material);
    (meshes[0].material as THREE.MeshBasicMaterial).color.set(0x00ff00);
    expect((meshes[1].material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xff0000);
    const cloneDispose = vi.spyOn(meshes[0].material as THREE.Material, 'dispose');
    await view.setModels([]);
    expect(box.loader.unref).toHaveBeenCalledTimes(2);
    expect(cloneDispose).toHaveBeenCalledTimes(1);
    expect(sourceDispose).not.toHaveBeenCalled();
    expect(geometryDispose).not.toHaveBeenCalled();
    view.destroy();
  });

  it('晚到结果只 unref 一次，销毁后的场景保持为空', async () => {
    const box = harness();
    let refs = 0;
    let resolveLate: (obj: THREE.Object3D) => void = () => undefined;
    box.loader.load = vi.fn(
      () =>
        new Promise<THREE.Object3D>((resolve) => {
          resolveLate = (obj) => {
            refs += 1;
            resolve(obj);
          };
        }),
    );
    box.loader.unref = vi.fn(() => {
      refs -= 1;
      if (refs < 0) throw new Error('重复 unref');
    });
    const view = session(box);
    const pending = view.setModels([{ id: 'late', url: 'late.glb', axis: 'Z_UP' }]);
    view.destroy();
    resolveLate(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
    await pending;
    expect(refs).toBe(0);
    expect(box.loader.unref).toHaveBeenCalledTimes(1);
    expect(box.scene.children).toHaveLength(0);
  });

  it('Orbit change 在运动帧延续 rAF，静止帧即使再派发 change 也会停', () => {
    const box = harness();
    box.view.render = () => {
      box.frames.push(1);
      if (box.moving > 0) {
        box.moving -= 1;
        box.activity?.();
        return true;
      }
      box.activity?.();
      return false;
    };
    box.moving = 2;
    const view = session(box);
    view.invalidate();
    let guard = 0;
    while (box.queue.length > 0 && guard < 8) {
      flush(box, guard * 16);
      guard += 1;
    }
    expect(guard).toBeLessThan(8);
    expect(box.frames).toHaveLength(3);
    expect(box.queue).toHaveLength(0);
    view.destroy();
  });
});

describe('ModelLoader 引用计数', () => {
  it('只通知当前 FBX 的贴图完成，忽略同址旧源和销毁后的通知', async () => {
    const notify = vi.fn();
    const loader = new ModelLoader({ onFbxTexture: notify });
    const managers: THREE.LoadingManager[] = [];
    const load = vi.spyOn(FBXLoader.prototype, 'load').mockImplementation(function (
      this: FBXLoader,
      url,
      done,
    ) {
      const manager = this.manager;
      managers.push(manager);
      manager.itemStart(url);
      manager.itemStart('late.png');
      queueMicrotask(() => {
        done(new THREE.Group());
        manager.itemEnd(url);
      });
    });
    try {
      await loader.load('a.fbx');
      loader.unref('a.fbx');
      await loader.load('a.fbx');
      managers[0].itemEnd('late.png');
      expect(notify).not.toHaveBeenCalled();
      managers[1].itemEnd('late.png');
      expect(notify).toHaveBeenCalledWith('a.fbx');
      await loader.load('b.fbx');
      loader.dispose();
      managers[2].itemEnd('late.png');
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });

  it('同一 URL 共享几何和源材质，最后一次 unref 才释放，多出来的 unref 不再 dispose', async () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshBasicMaterial();
    const source = new THREE.Mesh(geometry, material);
    const loader = new ModelLoader();
    vi.spyOn(loader['gltfLoader'], 'load').mockImplementation((_url, onLoad) => {
      queueMicrotask(() =>
        onLoad({ scene: source, animations: [] } as unknown as Parameters<typeof onLoad>[0]),
      );
    });
    const geometryDispose = vi.spyOn(geometry, 'dispose');
    const materialDispose = vi.spyOn(material, 'dispose');
    const first = (await loader.load('m.glb')) as THREE.Mesh;
    const next = loader.load('m.glb');
    loader.unref('m.glb');
    const second = (await next) as THREE.Mesh;
    expect(geometryDispose).not.toHaveBeenCalled();
    expect(loader.has('m.glb')).toBe(true);
    await loader.load('m.glb');
    expect(first).not.toBe(second);
    expect(first.geometry).toBe(geometry);
    expect(second.geometry).toBe(geometry);
    expect(first.material).toBe(material);
    expect(second.material).toBe(material);
    loader.unref('m.glb');
    expect(geometryDispose).not.toHaveBeenCalled();
    expect(materialDispose).not.toHaveBeenCalled();
    loader.unref('m.glb');
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    loader.unref('m.glb');
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    loader.dispose();
  });
});
