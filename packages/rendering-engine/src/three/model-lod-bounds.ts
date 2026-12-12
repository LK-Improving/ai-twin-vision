import * as THREE from 'three';

function isFiniteVector(v: THREE.Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function isFiniteBox(box: THREE.Box3): boolean {
  return !box.isEmpty() && isFiniteVector(box.min) && isFiniteVector(box.max);
}

/**
 * 静态模型的根局部包围盒按对象生命期缓存：每轮只变换根，不重走网格树。
 * 跳过不能用静态盒完整描述的对象；相机视锥外的投影物也可能在画内留下阴影。
 */
export class ModelLodBounds {
  private readonly local = new WeakMap<THREE.Object3D, THREE.Box3 | null>();
  private readonly reference = new WeakMap<THREE.Object3D, THREE.Box3>();
  private readonly part = new THREE.Box3();

  /** 换档沿用基准模型局部盒，不持有已卸载的根节点；重新换源则自然重置。 */
  carryDistanceReference(previous: THREE.Object3D, next: THREE.Object3D): void {
    const base = this.reference.get(previous) ?? this.local.get(previous);
    if (base) this.reference.set(next, base);
  }

  readDistanceReference(root: THREE.Object3D, target: THREE.Box3): boolean {
    const base = this.reference.get(root);
    if (!base) return false;
    target.copy(base).applyMatrix4(root.matrixWorld);
    return isFiniteBox(target);
  }

  readWorldBox(root: THREE.Object3D, target: THREE.Box3): boolean {
    let localBox = this.local.get(root);
    if (localBox === undefined) {
      const box = new THREE.Box3();
      localBox = this.collect(root, new THREE.Matrix4(), box) && isFiniteBox(box) ? box : null;
      this.local.set(root, localBox);
    }
    if (!localBox) return false;
    root.updateWorldMatrix(true, false);
    target.copy(localBox).applyMatrix4(root.matrixWorld);
    return isFiniteBox(target);
  }

  private collect(node: THREE.Object3D, relative: THREE.Matrix4, box: THREE.Box3): boolean {
    const mesh = node as THREE.Mesh & {
      isSkinnedMesh?: boolean;
      isInstancedMesh?: boolean;
      isBatchedMesh?: boolean;
    };
    if (
      node.castShadow ||
      node.animations.length > 0 ||
      node.userData.animations?.length > 0 ||
      (node as THREE.Sprite).isSprite ||
      (node as THREE.Light).isLight ||
      mesh.isSkinnedMesh ||
      mesh.isInstancedMesh ||
      mesh.isBatchedMesh
    )
      return false;

    // 线、点或自定义可绘制对象没有本调度器可确认的边界。
    if (mesh.geometry) {
      if (!mesh.isMesh || !mesh.frustumCulled || mesh.morphTargetInfluences?.length) return false;
      const geometry = mesh.geometry;
      if (geometry.boundingBox === null) geometry.computeBoundingBox();
      if (!geometry.boundingBox || !isFiniteBox(geometry.boundingBox)) return false;
      this.part.copy(geometry.boundingBox).applyMatrix4(relative);
      if (!isFiniteBox(this.part)) return false;
      box.union(this.part);
    }

    for (const child of node.children) {
      if (child.matrixAutoUpdate) child.updateMatrix();
      // 不使用根矩阵的逆：零缩放、负缩放和 ENU 包裹层也按实际变换计算。
      if (!this.collect(child, new THREE.Matrix4().multiplyMatrices(relative, child.matrix), box))
        return false;
    }
    return true;
  }
}
