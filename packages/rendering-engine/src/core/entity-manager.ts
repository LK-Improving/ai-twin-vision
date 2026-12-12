import * as THREE from 'three';
import { ComponentType } from '@dt/shared-types';
import type { TwinEntity, EngineName } from '../types';
import type { LodController, LodDetail } from '../three/lod-controller';
import { ModelLodBounds } from '../three/model-lod-bounds';

type VisibleDetail = Exclude<LodDetail, 'HIDDEN'>;

export function modelLodUrl(entity: TwinEntity, detail: VisibleDetail): string | undefined {
  const levels = entity.instance.componentConfig.lodLevels as
    Partial<Record<VisibleDetail, unknown>> | undefined;
  const url = levels?.[detail];
  return typeof url === 'string' && url.length > 0 ? url : undefined;
}

interface ModelLodStats {
  distanceTests: number;
  distanceCulled: number;
  frustumTests: number;
  frustumCulled: number;
  unknownBounds: number;
}

function isReadyModel(entity: TwinEntity): boolean {
  return (
    entity.engine === 'THREE' &&
    entity.instance.componentType === ComponentType.MODEL_3D &&
    entity.modelStatus === 'ready' &&
    !entity.threeObject?.userData.placeholder
  );
}

/**
 * 实体注册表。
 * 负责维护 id → TwinEntity 的映射，并提供按图层 / 引擎的检索能力。
 * 实体删除时的资源释放由调用方（TwinViewer）完成，这里只维护索引。
 */
export class EntityManager {
  private readonly map = new Map<string, TwinEntity>();
  private readonly modelBounds = new ModelLodBounds();
  private readonly culled = new WeakSet<THREE.Object3D>();
  private readonly worldBox = new THREE.Box3();
  private readonly distanceBox = new THREE.Box3();
  private readonly viewProjection = new THREE.Matrix4();
  private readonly cameraPosition = new THREE.Vector3();
  private readonly frustum = new THREE.Frustum();

  /** LOD 不改实体/图层的可见意图；替换后的根节点不会沿用旧根的剔除状态。 */
  applyThreeVisibility(entity: TwinEntity, lodEnabled: boolean): void {
    const root = entity.threeObject;
    if (root)
      root.visible =
        entity.visible && !(lodEnabled && isReadyModel(entity) && this.culled.has(root));
  }

  /** 一次相机快照服务整批模型，距离拒绝的模型不进入视锥检测或换模。不传 requestDetail 时仅同步可见性。 */
  updateModelLod(
    camera: THREE.PerspectiveCamera,
    lod: LodController,
    requestDetail?: (entity: TwinEntity, detail: VisibleDetail) => void,
  ): ModelLodStats {
    const stats: ModelLodStats = {
      distanceTests: 0,
      distanceCulled: 0,
      frustumTests: 0,
      frustumCulled: 0,
      unknownBounds: 0,
    };
    const validView = lod.enabled && this.prepareView(camera);
    for (const entity of this.map.values()) {
      if (entity.engine !== 'THREE' || !entity.threeObject) continue;
      const detail = this.evaluate(entity, lod, validView, stats);
      if (detail && requestDetail) requestDetail(entity, detail);
    }
    return stats;
  }

  /** 异步换模返回时用当前视角重查，过时的加载结果不得替换正在显示的模型。 */
  refreshModelLod(
    entity: TwinEntity,
    camera: THREE.PerspectiveCamera,
    lod: LodController,
  ): VisibleDetail | undefined {
    return this.evaluate(entity, lod, lod.enabled && this.prepareView(camera));
  }

  carryModelLodBounds(previous: THREE.Object3D, next: THREE.Object3D): void {
    this.modelBounds.carryDistanceReference(previous, next);
  }

  private prepareView(camera: THREE.PerspectiveCamera): boolean {
    // 与 Three 渲染共用相机：独立 Orbit 或 Cesium ECEF 已同步为 ENU 后的相机。
    camera.updateWorldMatrix(true, false);
    this.cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (!this.viewProjection.elements.every(Number.isFinite)) return false;
    this.frustum.setFromProjectionMatrix(this.viewProjection, camera.coordinateSystem);
    return this.frustum.planes.every(
      (plane) => Number.isFinite(plane.constant) && plane.normal.lengthSq() > 0,
    );
  }

  private evaluate(
    entity: TwinEntity,
    lod: LodController,
    validView: boolean,
    stats?: ModelLodStats,
  ): VisibleDetail | undefined {
    const root = entity.threeObject;
    if (!root) return undefined;
    let detail: VisibleDetail | undefined;
    let culled = false;
    if (entity.visible && isReadyModel(entity)) {
      // 单地址模型只做视锥剔除，不能因为全局默认距离突然从大场景中消失。
      const hasLevels = !!(
        modelLodUrl(entity, 'HIGH') ||
        modelLodUrl(entity, 'MEDIUM') ||
        modelLodUrl(entity, 'LOW')
      );
      if (!lod.enabled) {
        if (hasLevels) detail = 'HIGH';
      } else if (validView) {
        if (!this.modelBounds.readWorldBox(root, this.worldBox)) {
          if (stats) stats.unknownBounds++;
        } else {
          if (hasLevels) {
            // 使用到包围盒最近点的距离，避免镜头在大模型旁或内部时误剔除。
            const currentDistance = this.worldBox.distanceToPoint(this.cameraPosition);
            const baseDistance = this.modelBounds.readDistanceReference(root, this.distanceBox)
              ? this.distanceBox.distanceToPoint(this.cameraPosition)
              : currentDistance;
            if (Number.isFinite(currentDistance) && Number.isFinite(baseDistance)) {
              if (stats) stats.distanceTests++;
              const resolved = lod.resolve(baseDistance);
              // 档位依据基准盒，避免换模导致距离反复跨阈值；隐藏时若当前粗模仍在可见距离内，只保留当前模型进入视锥检测，不反向升级到高模。
              if (resolved === 'HIDDEN') {
                if (!(
                  currentDistance < baseDistance && lod.resolve(currentDistance) !== 'HIDDEN'
                )) {
                  culled = true;
                  if (stats) stats.distanceCulled++;
                }
              } else {
                detail = resolved;
              }
            }
          }
          if (!culled) {
            if (stats) stats.frustumTests++;
            culled = !this.frustum.intersectsBox(this.worldBox);
            if (culled && stats) stats.frustumCulled++;
          }
        }
      }
    }
    if (culled) this.culled.add(root);
    else this.culled.delete(root);
    this.applyThreeVisibility(entity, lod.enabled);
    return culled ? undefined : detail;
  }

  /** 注册或覆盖一条实体记录 */
  register(entity: TwinEntity): void {
    this.map.set(entity.id, entity);
  }

  /** 获取实体（不存在返回 undefined） */
  get(id: string): TwinEntity | undefined {
    return this.map.get(id);
  }

  /** 是否存在 */
  has(id: string): boolean {
    return this.map.has(id);
  }

  /** 全部实体 */
  list(): TwinEntity[] {
    return Array.from(this.map.values());
  }

  /** 按引擎检索 */
  byEngine(engine: EngineName): TwinEntity[] {
    return this.list().filter((e) => e.engine === engine);
  }

  /** 按图层检索 */
  byLayer(layerId: string): TwinEntity[] {
    return this.list().filter((e) => e.layerId === layerId);
  }

  /** 移除并返回被移除的记录（不存在返回 undefined） */
  remove(id: string): TwinEntity | undefined {
    const entity = this.map.get(id);
    if (entity) {
      this.map.delete(id);
      return entity;
    }
    return undefined;
  }

  /** 清空全部索引 */
  clear(): void {
    this.map.clear();
  }

  /** 实体数量 */
  get size(): number {
    return this.map.size;
  }
}
