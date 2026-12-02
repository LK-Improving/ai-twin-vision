import { Column, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { BaseEntity, CreateOnlyEntity } from '../../common/entities/base.entity';
import type { EngineConfig, PageSchema, SceneType, Transform } from '@dt/shared-types';

/** 场景表 biz_scene */
@Entity('biz_scene')
@Index('idx_scene_tenant_status', ['tenantId', 'status'])
// 发布令牌用于 /screen/:token 公开访问，需唯一；Postgres 唯一索引允许多个 NULL
@Index('idx_scene_publish_token', ['publishToken'], { unique: true })
export class SceneEntity extends BaseEntity {
  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId: string;

  @Column({ name: 'name', length: 200 })
  name: string;

  @Column({ name: 'description', type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'varchar', name: 'cover_image', length: 255, nullable: true })
  coverImage: string | null;

  /** MACRO / MICRO / HYBRID */
  @Column({ name: 'scene_type', length: 20, default: 'HYBRID' })
  sceneType: SceneType | string;

  /** Cesium 与 Three.js 引擎配置 */
  @Column({ name: 'engine_config', type: 'jsonb', default: () => "'{}'::jsonb" })
  engineConfig: EngineConfig;

  /** 低代码 2D 画布 Schema */
  @Column({ name: 'layout', type: 'jsonb', default: () => "'{}'::jsonb" })
  layout: PageSchema;

  /** 0-草稿 1-已发布 2-已归档 */
  @Column({ name: 'status', type: 'smallint', default: 0 })
  status: number;

  /** 当前编辑版本号，每次保存自增 */
  @Column({ name: 'version', type: 'int', default: 1 })
  version: number;

  /** 已发布版本号 */
  @Column({ name: 'publish_version', type: 'int', nullable: true })
  publishVersion: number | null;

  /**
   * 发布访问令牌：首次发布时生成，之后保持不变，
   * 避免已发出的分享链接因重新发布而失效。
   */
  @Column({ type: 'varchar', name: 'publish_token', length: 64, nullable: true })
  publishToken: string | null;

  @Column({ name: 'creator_id', type: 'uuid' })
  creatorId: string;
}

/** 场景组件实例表 biz_scene_component */
@Entity('biz_scene_component')
@Index('idx_scene_component_scene', ['sceneId', 'sortOrder'])
export class SceneComponentEntity extends BaseEntity {
  @Column({ name: 'scene_id', type: 'uuid' })
  sceneId: string;

  @Column({ name: 'component_id', type: 'uuid' })
  componentId: string;

  @Column({ type: 'varchar', name: 'name', length: 200, nullable: true })
  name: string | null;

  /** 组件实例化配置（对应 config_schema 的取值） */
  @Column({ name: 'component_config', type: 'jsonb', default: () => "'{}'::jsonb" })
  componentConfig: Record<string, unknown>;

  /** 空间变换 */
  @Column({ name: 'position', type: 'jsonb', default: () => "'{}'::jsonb" })
  position: Transform;

  @Column({ type: 'varchar', name: 'layer_id', length: 64, nullable: true })
  layerId: string | null;

  @Column({ name: 'sort_order', type: 'int', default: 0 })
  sortOrder: number;

  @Column({ name: 'visible', type: 'boolean', default: true })
  visible: boolean;

  @Column({ name: 'locked', type: 'boolean', default: false })
  locked: boolean;
}

/** 场景版本表 biz_scene_version */
@Entity('biz_scene_version')
@Index('uk_scene_version', ['sceneId', 'versionNo'], { unique: true })
export class SceneVersionEntity extends CreateOnlyEntity {
  @Column({ name: 'scene_id', type: 'uuid' })
  sceneId: string;

  @Column({ name: 'version_no', type: 'int' })
  versionNo: number;

  /** 场景完整快照：引擎配置 + 组件 + 画布 */
  @Column({ name: 'snapshot_data', type: 'jsonb' })
  snapshotData: Record<string, unknown>;

  @Column({ name: 'change_log', type: 'text', nullable: true })
  changeLog: string | null;

  @Column({ name: 'creator_id', type: 'uuid' })
  creatorId: string;
}

/**
 * 场景 Yjs 多人协同文档持久化表 biz_scene_collab_doc（阶段 5 首版）。
 * 每个场景仅保留一行合并压缩后的完整 Yjs 二进制状态（Y.encodeStateAsUpdate），
 * 用于服务端重启恢复与离线重连同步。
 */
@Entity('biz_scene_collab_doc')
@Index('idx_scene_collab_doc_tenant', ['tenantId'])
export class SceneCollabDocEntity {
  @PrimaryColumn({ name: 'scene_id', type: 'uuid' })
  sceneId: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId: string;

  /** Y.encodeStateAsUpdate(doc) 的二进制快照 */
  @Column({ name: 'doc_state', type: 'bytea' })
  docState: Buffer;

  /** 落盘递增版本号（便于追踪重启与持久化状态） */
  @Column({ name: 'version', type: 'int', default: 1 })
  version: number;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
