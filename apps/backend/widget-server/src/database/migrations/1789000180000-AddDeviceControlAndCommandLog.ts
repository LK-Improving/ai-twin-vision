import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 增量迁移（阶段 6.3）：
 * 1. 新增受控设备写指令审计与回执表 iot_device_command；
 * 2. 补充细粒度设备写控制权限 device:control，默认仅授予 SUPER_ADMIN / TENANT_ADMIN。
 */
export class AddDeviceControlAndCommandLog1789000180000 implements MigrationInterface {
  name = 'AddDeviceControlAndCommandLog1789000180000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "iot_device_command" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "tenant_id" uuid NOT NULL,
        "device_id" uuid NOT NULL,
        "device_code" character varying(100) NOT NULL,
        "protocol" character varying(20) NOT NULL,
        "property_code" character varying(100) NOT NULL,
        "target_value" jsonb NOT NULL,
        "previous_value" jsonb,
        "actual_value" jsonb,
        "status" character varying(20) NOT NULL DEFAULT 'PENDING',
        "receipt_code" character varying(64),
        "receipt_message" character varying(500),
        "reason" character varying(300),
        "operator_id" uuid NOT NULL,
        "operator_name" character varying(100) NOT NULL,
        "client_ip" character varying(45),
        "latency_ms" integer,
        "requested_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "completed_at" TIMESTAMPTZ,
        CONSTRAINT "pk_iot_device_command" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_device_command_device_time" ON "iot_device_command" ("device_id", "requested_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_device_command_tenant_time" ON "iot_device_command" ("tenant_id", "requested_at" DESC)`,
    );

    // 归一化历史 OPC_UA 设备协议名
    await queryRunner.query(`
      UPDATE "iot_device"
      SET "protocol" = 'OPC-UA'
      WHERE UPPER("protocol") = 'OPC_UA'
    `);

    // 幂等补充 device:control 细粒度写控制权限（按 permission_code 动态查找父级，仅授予超级管理员与租户管理员）
    await queryRunner.query(`
      INSERT INTO sys_permission (id, permission_code, permission_name, resource_type, parent_id, path, sort_order)
      VALUES (
        '20000000-0000-4000-8000-000000000035',
        'device:control',
        '设备写控制',
        'BUTTON',
        (SELECT id FROM sys_permission WHERE permission_code = 'menu:data' LIMIT 1),
        '/api/v1/devices/:id/commands',
        45
      )
      ON CONFLICT DO NOTHING
    `);
    await queryRunner.query(`
      INSERT INTO sys_role_permission (role_id, permission_id)
      SELECT r.id, p.id
      FROM sys_role r
      INNER JOIN sys_permission p ON p.permission_code = 'device:control'
      WHERE r.role_code IN ('SUPER_ADMIN', 'TENANT_ADMIN')
      ON CONFLICT DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM sys_role_permission
      WHERE permission_id IN (SELECT id FROM sys_permission WHERE permission_code = 'device:control')
    `);
    await queryRunner.query(`DELETE FROM sys_permission WHERE permission_code = 'device:control'`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_device_command_tenant_time"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_device_command_device_time"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "iot_device_command"`);
  }
}
