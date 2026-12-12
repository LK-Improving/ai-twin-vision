import * as THREE from 'three';

/** 取景留白系数：d = R / sin(fov/2) * padding */
export const FOCUS_PADDING = 1.6;

/** Cesium / Three 默认竖直视场（60°） */
export const DEFAULT_VERTICAL_FOV = Math.PI / 3;

/** 文件空间或世界空间包围盒（米） */
export interface ModelBounds {
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
  center: { x: number; y: number; z: number };
  size: { x: number; y: number; z: number };
  radius: number;
}

const EMPTY_VEC = { x: 0, y: 0, z: 0 };

/**
 * 把相机视场统一成竖直视场。
 * Cesium PerspectiveFrustum.fov 在宽>高时表示水平视场；有 fovy 时直接用它。
 */
export function toVerticalFov(fovRad: number, aspect: number, fovyRad?: number): number {
  const v =
    Number.isFinite(fovyRad) && (fovyRad as number) > 0.01 ? (fovyRad as number) : undefined;
  if (v !== undefined) return v;
  if (!Number.isFinite(fovRad) || fovRad <= 0.01) return DEFAULT_VERTICAL_FOV;
  if (!Number.isFinite(aspect) || aspect <= 0) return fovRad;
  return aspect > 1 ? 2 * Math.atan(Math.tan(fovRad / 2) / aspect) : fovRad;
}

/** 竖直视场与宽高比中更窄的那个（弧度），窄视口不会把模型裁出画面 */
export function narrowerFov(verticalFovRad: number, aspect: number): number {
  const v =
    Number.isFinite(verticalFovRad) && verticalFovRad > 0.01
      ? verticalFovRad
      : DEFAULT_VERTICAL_FOV;
  const aspectSafe = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const horizontal = 2 * Math.atan(Math.tan(v / 2) * aspectSafe);
  return Math.min(v, horizontal);
}

/** 相机到包围球心的距离，使球体落在较窄视场内并留出 padding */
export function focusDistance(
  radius: number,
  verticalFovRad: number,
  aspect: number,
  padding = FOCUS_PADDING,
): number {
  const safeRadius = Math.max(radius, 1e-3);
  const half = narrowerFov(verticalFovRad, aspect) / 2;
  const sinHalf = Math.sin(half);
  if (sinHalf < 1e-4) return safeRadius * padding * 8;
  return (safeRadius / sinHalf) * padding;
}

/** 按距离和半径收紧近远裁剪，避免小模型深度精度丢失、大模型被远裁剪切掉 */
export function clippingPlanes(distance: number, radius: number): { near: number; far: number } {
  const safeDistance = Math.max(distance, 0.05);
  const safeRadius = Math.max(radius, 0);
  const front = Math.max(0.01, safeDistance - safeRadius * 2);
  const near = Math.max(0.01, Math.min(safeDistance * 0.01, front));
  const far = Math.max(near * 100, safeDistance + safeRadius * 8);
  return { near, far };
}

export function boundsFromBox(box: THREE.Box3): ModelBounds {
  if (box.isEmpty() || !Number.isFinite(box.min.x) || !Number.isFinite(box.max.x)) {
    return { min: EMPTY_VEC, max: EMPTY_VEC, center: EMPTY_VEC, size: EMPTY_VEC, radius: 0 };
  }
  const min = box.min;
  const max = box.max;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  return {
    min: { x: min.x, y: min.y, z: min.z },
    max: { x: max.x, y: max.y, z: max.z },
    center: { x: center.x, y: center.y, z: center.z },
    size: { x: size.x, y: size.y, z: size.z },
    radius: Number.isFinite(radius) ? radius : 0,
  };
}

export interface ObjectFocus {
  center: THREE.Vector3;
  radius: number;
  box: THREE.Box3;
  empty: boolean;
}

/**
 * 用已经应用到物体上的世界矩阵取景。
 * 无几何时退回世界原点位置，半径给一个可观察的最小值，避免相机穿进点里。
 */
export function resolveObjectFocus(object: THREE.Object3D): ObjectFocus {
  object.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(object);
  const center = new THREE.Vector3();
  if (box.isEmpty() || !Number.isFinite(box.min.x)) {
    object.getWorldPosition(center);
    return { center, radius: 1, box, empty: true };
  }
  box.getCenter(center);
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  return {
    center,
    radius: Number.isFinite(radius) && radius > 0 ? radius : 1,
    box,
    empty: false,
  };
}

const DEFAULT_Z_UP_DIR = new THREE.Vector3(1, -1, 0.72);
const DEFAULT_Y_UP_DIR = new THREE.Vector3(1, 0.7, 1);

/** 把透视相机摆到能看全包围球的位置。zUp 用于 ENU 场景，否则保持模型空间 Y-up。 */
export function placeCameraForFocus(
  camera: THREE.PerspectiveCamera,
  center: THREE.Vector3,
  radius: number,
  options?: { viewDirection?: THREE.Vector3; zUp?: boolean },
): { distance: number; near: number; far: number } {
  const zUp = options?.zUp !== false;
  camera.up.set(0, zUp ? 0 : 1, zUp ? 1 : 0);
  const aspect = camera.aspect > 0 ? camera.aspect : 1;
  const distance = focusDistance(radius, THREE.MathUtils.degToRad(camera.fov), aspect);
  const { near, far } = clippingPlanes(distance, radius);
  const dir = (options?.viewDirection ?? (zUp ? DEFAULT_Z_UP_DIR : DEFAULT_Y_UP_DIR)).clone();
  if (dir.lengthSq() < 1e-8) dir.set(1, zUp ? -1 : 0.7, zUp ? 0.72 : 1);
  dir.normalize();
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.near = near;
  camera.far = far;
  camera.lookAt(center);
  camera.updateProjectionMatrix();
  return { distance, near, far };
}

/**
 * 使世界包围盒 min.z 落到 0 的平移。只改位置、不改旋转和缩放。
 * 要求物体父节点没有旋转（场景根下的实体满足）。
 */
export function groundSnapOf(
  object: THREE.Object3D,
): { deltaZ: number; position: { x: number; y: number; z: number } } | null {
  object.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty() || !Number.isFinite(box.min.z)) return null;
  const deltaZ = -box.min.z;
  return {
    deltaZ,
    position: {
      x: object.position.x,
      y: object.position.y,
      z: object.position.z + deltaZ,
    },
  };
}

/**
 * 历史/AI 场景可能已把 Y-up→Z-up 写进 rotation.x=±90。
 * 命中时不再自动包裹，避免叠加成 180°。
 */
export function isLegacyYUpRotation(
  rotation?: { x: number; y: number; z: number } | null,
): boolean {
  return (
    !!rotation &&
    Math.abs(Math.abs(rotation.x) - 90) < 0.01 &&
    Math.abs(rotation.y) < 0.01 &&
    Math.abs(rotation.z) < 0.01
  );
}

/**
 * glTF / FBX / OBJ 是 Y-up。包一层后绕 X 转 +90°，模型高度进入 ENU 的 +Z。
 * 不修改调用方持有的 instance.rotation。
 */
export function wrapYUpForEnu(content: THREE.Object3D): THREE.Group {
  const root = new THREE.Group();
  root.name = 'enu-root';
  content.rotation.x = Math.PI / 2;
  content.name = content.name || 'y-up-content';
  root.add(content);
  root.userData.enuAligned = true;
  return root;
}
