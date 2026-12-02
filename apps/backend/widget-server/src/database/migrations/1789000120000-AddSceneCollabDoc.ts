import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 增量迁移：新增场景 Yjs 多人协同持久化表 biz_scene_collab_doc。
 * 保存每个场景的合并压缩后 Yjs 二进制快照（doc_state），支持服务端重启恢复。
 */
export class AddSceneCollabDoc1789000120000 implements MigrationInterface {
  name = 'AddSceneCollabDoc1789000120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "biz_scene_collab_doc" (
        "scene_id" uuid NOT NULL,
        "tenant_id" uuid NOT NULL,
        "doc_state" bytea NOT NULL,
        "version" integer NOT NULL DEFAULT 1,
        "updated_by" uuid,
        "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "pk_biz_scene_collab_doc" PRIMARY KEY ("scene_id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_scene_collab_doc_tenant" ON "biz_scene_collab_doc" ("tenant_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_scene_collab_doc_tenant"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "biz_scene_collab_doc"`);
  }
}
