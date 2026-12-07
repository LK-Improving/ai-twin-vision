import { randomUUID } from 'node:crypto';
import { SceneService } from './scene.service';
import type { SceneComponentEntity } from './entities';

/**
 * 阶段 6.4 CR2 P0 回归测试：
 * 验证 SceneService.syncComponents 在协同 3D 组件新增保存、软删除后撤销复活再保存、
 * 以及跨场景 UUID 冲突防御下的行为，防止保存后产生永久重复 3D 实体。
 */
describe('SceneService.syncComponents（3D 协同保存 UUID 保留与防越权回归）', () => {
  const SCENE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const SCENE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const COMP_DEF_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const CLIENT_UUID_1 = '11111111-1111-4111-8111-111111111111';
  const FOREIGN_UUID = '22222222-2222-4222-8222-222222222222';

  function createHarness() {
    const rows = new Map<string, SceneComponentEntity>([
      [
        FOREIGN_UUID,
        {
          id: FOREIGN_UUID,
          sceneId: SCENE_B,
          componentId: COMP_DEF_ID,
          name: '其他场景组件',
          componentConfig: {},
          position: {},
          layerId: 'layer-model',
          sortOrder: 0,
          visible: true,
          locked: false,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
        } as SceneComponentEntity,
      ],
    ]);

    const repo = {
      find: jest.fn(async (opts: { where?: any; withDeleted?: boolean }) => {
        const list = [...rows.values()].filter((r) => (opts.withDeleted ? true : !r.deletedAt));
        const where = opts.where ?? {};
        if (where.sceneId) {
          return list.filter((r) => r.sceneId === where.sceneId).map((r) => ({ ...r }));
        }
        if (where.id?._value) {
          const ids = new Set<string>(where.id._value);
          return list.filter((r) => ids.has(r.id)).map((r) => ({ ...r }));
        }
        return list.map((r) => ({ ...r }));
      }),
      merge: jest.fn((target: SceneComponentEntity, patch: Partial<SceneComponentEntity>) => {
        Object.assign(target, patch);
        return target;
      }),
      create: jest.fn((data: Partial<SceneComponentEntity>) => ({
        id: data.id ?? randomUUID(),
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      })),
      save: jest.fn(async (entity: SceneComponentEntity) => {
        const stored: SceneComponentEntity = {
          ...entity,
          id: entity.id || randomUUID(),
          updatedAt: new Date(),
        };
        rows.set(stored.id, stored);
        return stored;
      }),
      softDelete: jest.fn(async (criteria: { id?: { _value?: string[] } }) => {
        const ids = criteria.id?._value ?? [];
        for (const id of ids) {
          const row = rows.get(id);
          if (row) row.deletedAt = new Date();
        }
        return { affected: ids.length };
      }),
    };

    const componentRepo = {
      find: jest.fn(async () => [{ id: COMP_DEF_ID }]),
    };

    const svc = new SceneService(
      {} as any,
      repo as any,
      {} as any,
      componentRepo as any,
      {} as any,
      {} as any,
      undefined,
    );

    const callSync = (components: Array<Record<string, unknown>>) =>
      (svc as any).syncComponents(repo, SCENE_A, components);

    return { rows, repo, callSync };
  }

  it('保留前端协同新建的合法 UUID，软删后撤销复活再保存原位恢复且零重复', async () => {
    const { rows, callSync } = createHarness();

    // 1. 首次保存前端协同新增的 3D 组件（带 CLIENT_UUID_1）
    await callSync([
      {
        id: CLIENT_UUID_1,
        componentId: COMP_DEF_ID,
        name: '协同新增风机',
        componentConfig: { modelUrl: '/static/fan.glb' },
        position: { cartographic: { longitude: 120, latitude: 30, height: 0 } },
        layerId: 'layer-model',
        sortOrder: 0,
      },
    ]);

    const activeAfterFirstSave = [...rows.values()].filter(
      (r) => r.sceneId === SCENE_A && !r.deletedAt,
    );
    expect(activeAfterFirstSave).toHaveLength(1);
    expect(activeAfterFirstSave[0].id).toBe(CLIENT_UUID_1);

    // 2. 删除该组件并保存 → 软删除
    await callSync([]);
    expect(rows.get(CLIENT_UUID_1)?.deletedAt).not.toBeNull();

    // 3. 协同端 Ctrl+Z 撤销删除复活同一 CLIENT_UUID_1 后再次保存 → 原位恢复 deletedAt=null，无重复
    await callSync([
      {
        id: CLIENT_UUID_1,
        componentId: COMP_DEF_ID,
        name: '复活风机',
        componentConfig: { modelUrl: '/static/fan.glb' },
        position: {},
        layerId: 'layer-model',
        sortOrder: 0,
      },
    ]);

    const activeAfterRevive = [...rows.values()].filter(
      (r) => r.sceneId === SCENE_A && !r.deletedAt,
    );
    expect(activeAfterRevive).toHaveLength(1);
    expect(activeAfterRevive[0].id).toBe(CLIENT_UUID_1);
    expect(activeAfterRevive[0].name).toBe('复活风机');
  });

  it('拒绝跨场景抢占已存在的其他场景 UUID，自动分配新 ID 且不篡改其他场景数据', async () => {
    const { rows, callSync } = createHarness();

    await callSync([
      {
        id: FOREIGN_UUID,
        componentId: COMP_DEF_ID,
        name: '试图跨场景覆盖',
        componentConfig: {},
        position: {},
      },
    ]);

    // 其他场景原记录完好无损
    expect(rows.get(FOREIGN_UUID)?.sceneId).toBe(SCENE_B);
    expect(rows.get(FOREIGN_UUID)?.name).toBe('其他场景组件');

    // 本场景生成了独立新 UUID
    const sceneARows = [...rows.values()].filter((r) => r.sceneId === SCENE_A && !r.deletedAt);
    expect(sceneARows).toHaveLength(1);
    expect(sceneARows[0].id).not.toBe(FOREIGN_UUID);
  });
});
