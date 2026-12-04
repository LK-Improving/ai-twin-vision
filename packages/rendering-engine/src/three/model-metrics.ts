import * as THREE from 'three';
import { boundsFromBox, type ModelBounds } from './framing';

/** 与资产库字段对齐：polygonCount 是三角面数，boundingBox 在测量时的模型空间 */
export interface ModelMetrics {
  polygonCount: number;
  textureCount: number;
  boundingBox: ModelBounds;
  animations: string[];
}

export function countTriangles(root: THREE.Object3D): number {
  let count = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
    if (!geometry) return;
    const index = geometry.getIndex();
    if (index) {
      count += Math.floor(index.count / 3);
      return;
    }
    const position = geometry.getAttribute('position');
    if (position) count += Math.floor(position.count / 3);
  });
  return count;
}

export function countTextures(root: THREE.Object3D): number {
  const seen = new Set<string>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      const record = material as unknown as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const value = record[key];
        if (value instanceof THREE.Texture) seen.add(value.uuid);
      }
    }
  });
  return seen.size;
}

/** 在当前世界矩阵下测量。加载器源对象位于原点时，结果就是文件空间包围盒。 */
export function measureModel(root: THREE.Object3D, animationNames: string[] = []): ModelMetrics {
  root.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(root);
  return {
    polygonCount: countTriangles(root),
    textureCount: countTextures(root),
    boundingBox: boundsFromBox(box),
    animations: animationNames.filter((name) => name.length > 0),
  };
}
