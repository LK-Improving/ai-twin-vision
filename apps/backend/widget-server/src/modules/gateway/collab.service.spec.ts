import * as Y from 'yjs';
import { Permissions, RoleCode } from '@dt/shared-types';
import { CollabService, type CollabClientIdentity } from './collab.service';
import type { SceneCollabDocEntity, SceneEntity } from '../scene/entities';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SCENE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function encodeDocUpdate(mutate: (doc: Y.Doc) => void, baseStateB64?: string): string {
  const doc = new Y.Doc();
  if (baseStateB64) {
    Y.applyUpdate(doc, new Uint8Array(Buffer.from(baseStateB64, 'base64')));
  }
  const before = Y.encodeStateVector(doc);
  mutate(doc);
  const diff = Y.encodeStateAsUpdate(doc, before);
  doc.destroy();
  return Buffer.from(diff).toString('base64');
}

function readNodePropsFromState(stateB64: string, nodeKey: string): Record<string, unknown> {
  const doc = new Y.Doc();
  if (stateB64) {
    Y.applyUpdate(doc, new Uint8Array(Buffer.from(stateB64, 'base64')));
  }
  const prefix = `${nodeKey}::`;
  const out: Record<string, unknown> = {};
  doc.getMap<unknown>('nodeProps').forEach((v, k) => {
    if (k.startsWith(prefix)) {
      out[k.slice(prefix.length)] = v;
    }
  });
  doc.destroy();
  return out;
}

describe('CollabService（Yjs 多人协同后端服务）', () => {
  let persistedDocs: Map<string, SceneCollabDocEntity>;
  let scenes: Map<string, Pick<SceneEntity, 'id' | 'tenantId'>>;
  let userRoles: Map<string, string[]>;
  let userPerms: Map<string, string[]>;

  function createService(): CollabService {
    const sceneRepo = {
      findOne: jest.fn(async ({ where }: { where: { id: string; tenantId: string } }) => {
        const s = scenes.get(where.id);
        if (!s || s.tenantId !== where.tenantId) return null;
        return s as SceneEntity;
      }),
    };
    const collabDocRepo = {
      findOne: jest.fn(async ({ where }: { where: { sceneId: string; tenantId: string } }) => {
        const row = persistedDocs.get(where.sceneId);
        if (!row || row.tenantId !== where.tenantId) return null;
        return { ...row, docState: Buffer.from(row.docState) };
      }),
      save: jest.fn(async (entity: Partial<SceneCollabDocEntity>) => {
        const row: SceneCollabDocEntity = {
          sceneId: entity.sceneId!,
          tenantId: entity.tenantId!,
          docState: Buffer.from(entity.docState!),
          version: entity.version ?? 1,
          updatedBy: entity.updatedBy ?? null,
          updatedAt: new Date(),
        };
        persistedDocs.set(row.sceneId, row);
        return row;
      }),
      delete: jest.fn(async ({ sceneId, tenantId }: { sceneId: string; tenantId: string }) => {
        const row = persistedDocs.get(sceneId);
        if (row && row.tenantId === tenantId) {
          persistedDocs.delete(sceneId);
        }
        return { affected: row ? 1 : 0 };
      }),
    };
    const authzService = {
      getRoleCodes: jest.fn(async (uid: string) => userRoles.get(uid) ?? []),
      getPermissionCodes: jest.fn(async (uid: string) => userPerms.get(uid) ?? []),
    };

    return new CollabService(sceneRepo as any, collabDocRepo as any, authzService as any);
  }

  beforeEach(() => {
    persistedDocs = new Map();
    scenes = new Map([[SCENE_ID, { id: SCENE_ID, tenantId: TENANT_A }]]);
    userRoles = new Map([
      ['u-admin', [RoleCode.SUPER_ADMIN]],
      ['u-editor-a', ['EDITOR']],
      ['u-editor-b', ['EDITOR']],
      ['u-viewer', ['VIEWER']],
      ['u-none', ['GUEST']],
    ]);
    userPerms = new Map([
      ['u-editor-a', [Permissions.SCENE_VIEW, Permissions.SCENE_EDIT]],
      ['u-editor-b', [Permissions.SCENE_VIEW, Permissions.SCENE_EDIT]],
      ['u-viewer', [Permissions.SCENE_VIEW]],
      ['u-none', []],
    ]);
  });

  const editorA: CollabClientIdentity = {
    clientId: 'sock-a',
    userId: 'u-editor-a',
    tenantId: TENANT_A,
    username: '张工',
  };
  const editorB: CollabClientIdentity = {
    clientId: 'sock-b',
    userId: 'u-editor-b',
    tenantId: TENANT_A,
    username: '李工',
  };
  const viewer: CollabClientIdentity = {
    clientId: 'sock-v',
    userId: 'u-viewer',
    tenantId: TENANT_A,
    username: '王工',
  };

  it('权限与租户隔离：拒绝大屏票据、跨租户、无查看权限及只读写入', async () => {
    const svc = createService();

    // 1. 大屏公开票据拒绝加入
    const screenRes = await svc.joinRoom(
      {
        clientId: 'sock-s',
        userId: 'screen:x',
        tenantId: TENANT_A,
        username: 'screen',
        isScreenTicket: true,
      },
      SCENE_ID,
    );
    expect(screenRes.ok).toBe(false);
    if (!screenRes.ok) expect(screenRes.code).toBe('FORBIDDEN');

    // 2. 跨租户场景拒绝访问
    const crossTenantRes = await svc.joinRoom(
      { clientId: 'sock-t', userId: 'u-admin', tenantId: TENANT_B, username: '跨租户' },
      SCENE_ID,
    );
    expect(crossTenantRes.ok).toBe(false);
    if (!crossTenantRes.ok) expect(crossTenantRes.code).toBe('SCENE_NOT_FOUND');

    // 3. 无 scene:view 权限拒绝加入
    const noPermRes = await svc.joinRoom(
      { clientId: 'sock-n', userId: 'u-none', tenantId: TENANT_A, username: '访客' },
      SCENE_ID,
    );
    expect(noPermRes.ok).toBe(false);
    if (!noPermRes.ok) expect(noPermRes.code).toBe('PERMISSION_DENIED');

    // 4. 仅 scene:view 允许加入（canEdit=false），但提交更新被 READ_ONLY 拦截
    const viewerJoin = await svc.joinRoom(viewer, SCENE_ID);
    expect(viewerJoin.ok).toBe(true);
    if (viewerJoin.ok) {
      expect(viewerJoin.sync.canEdit).toBe(false);
    }
    const illegalUpdate = encodeDocUpdate((doc) => {
      doc.getMap<unknown>('nodeProps').set('2D:w1::name', '非法修改');
    });
    const writeRes = await svc.applyClientUpdate(viewer, SCENE_ID, illegalUpdate);
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) expect(writeRes.code).toBe('READ_ONLY');

    // 5. 非法数据包与超大包拦截
    await svc.joinRoom(editorA, SCENE_ID);
    const badRes = await svc.applyClientUpdate(editorA, SCENE_ID, '!!!not-valid-yjs!!!');
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.code).toBe('INVALID_UPDATE');

    const hugeRes = await svc.applyClientUpdate(editorA, SCENE_ID, 'A'.repeat(750_000));
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) expect(hugeRes.code).toBe('PAYLOAD_TOO_LARGE');

    // 6. 长连接期间吊销 scene:edit 权限，下一次写入即时拦截
    userPerms.set('u-editor-a', [Permissions.SCENE_VIEW]);
    const revokedRes = await svc.applyClientUpdate(editorA, SCENE_ID, illegalUpdate);
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) expect(revokedRes.code).toBe('READ_ONLY');

    await svc.flushAllAndDestroy();
  });

  it('双客户端并发编辑同一节点不同属性自动合并，且持久化后可跨重启恢复', async () => {
    const svc1 = createService();
    const joinA = await svc1.joinRoom(editorA, SCENE_ID);
    const joinB = await svc1.joinRoom(editorB, SCENE_ID);
    expect(joinA.ok && joinB.ok).toBe(true);

    // 两个客户端从空文档开始并发修改同一节点的不同字段（无需先建子 Map）
    const updateFromA = encodeDocUpdate((doc) => {
      doc.getMap<unknown>('nodeProps').set('2D:w1::name', '能耗总览');
    });
    const updateFromB = encodeDocUpdate((doc) => {
      doc.getMap<unknown>('nodeProps').set('2D:w1::props.color', '#00eaff');
    });

    expect((await svc1.applyClientUpdate(editorA, SCENE_ID, updateFromA)).ok).toBe(true);
    expect((await svc1.applyClientUpdate(editorB, SCENE_ID, updateFromB)).ok).toBe(true);

    // 模拟服务端重启：关机刷盘并销毁全部内存文档
    await svc1.flushAllAndDestroy();
    expect(svc1.getActiveRoomCount()).toBe(0);
    expect(persistedDocs.has(SCENE_ID)).toBe(true);
    expect(persistedDocs.get(SCENE_ID)!.version).toBe(1);

    // 重启后新实例首次加入房间，自动从持久化表恢复
    const svc2 = createService();
    const afterRestart = await svc2.joinRoom(editorA, SCENE_ID);
    expect(afterRestart.ok).toBe(true);
    if (afterRestart.ok) {
      expect(afterRestart.sync.version).toBe(1);
      const props = readNodePropsFromState(afterRestart.sync.state, '2D:w1');
      expect(props['name']).toBe('能耗总览');
      expect(props['props.color']).toBe('#00eaff');
    }

    // 版本回滚后重置房间：清空持久化记录、驱逐旧在线成员、触发广播回调，且拦截旧端残留上行
    const resetNotices: Array<{ roomKey: string; sceneId: string; versionNo?: number }> = [];
    svc2.setOnRoomReset((notice) => {
      resetNotices.push({
        roomKey: notice.roomKey,
        sceneId: notice.payload.sceneId,
        versionNo: notice.payload.versionNo,
      });
    });
    await svc2.resetRoom(TENANT_A, SCENE_ID, { reason: 'rollback', versionNo: 2 });
    expect(persistedDocs.has(SCENE_ID)).toBe(false);
    expect(svc2.getActiveRoomCount()).toBe(0);
    expect(resetNotices).toEqual([
      { roomKey: svc2.collabRoomKey(TENANT_A, SCENE_ID), sceneId: SCENE_ID, versionNo: 2 },
    ]);

    // 旧端未重载前若尝试上行旧更新，立即被 NOT_JOINED 拦截，绝不污染回滚版本
    const staleUpdateRes = await svc2.applyClientUpdate(editorA, SCENE_ID, updateFromA);
    expect(staleUpdateRes.ok).toBe(false);
    if (!staleUpdateRes.ok) expect(staleUpdateRes.code).toBe('NOT_JOINED');

    const afterReset = await svc2.joinRoom(editorB, SCENE_ID);
    expect(afterReset.ok).toBe(true);
    if (afterReset.ok) {
      expect(afterReset.sync.version).toBe(0);
      expect(readNodePropsFromState(afterReset.sync.state, '2D:w1')).toEqual({});
    }

    // 所有成员断开后自动刷盘并释放内存房间
    await svc2.handleDisconnect(editorA.clientId);
    await svc2.handleDisconnect(editorB.clientId);
    expect(svc2.getActiveRoomCount()).toBe(0);
  });

  it('同一账号多个连接及颜色冲突的成员分配不同颜色，重复加入保持颜色', async () => {
    const svc = createService();
    const a = await svc.joinRoom(editorA, SCENE_ID);
    const second = await svc.joinRoom({ ...editorA, clientId: 'sock-a2' }, SCENE_ID);
    expect(a.ok && second.ok).toBe(true);
    if (a.ok && second.ok) {
      const members = second.sync.members;
      expect(members.map((m) => m.username)).toEqual(['张工', '张工']);
      expect(new Set(members.map((m) => m.color)).size).toBe(2);
      const again = await svc.joinRoom(editorA, SCENE_ID);
      if (again.ok)
        expect(again.sync.members.find((m) => m.clientId === 'sock-a')?.color).toBe(
          a.sync.members[0].color,
        );
      else throw new Error('repeat join failed');
    }
    await svc.flushAllAndDestroy();
  });

  it('异步 joinRoom 期间断开不残留幽灵成员，且 awareness 校验输入长度', async () => {
    const svc = createService();

    // 模拟客户端在 joinRoom await 完成前已断开
    const disconnectedJoin = await svc.joinRoom(editorA, SCENE_ID, () => false);
    expect(disconnectedJoin.ok).toBe(false);
    expect(svc.getActiveRoomCount()).toBe(0);

    // 正常加入后测试 awareness 超长/非法输入校验
    const okJoin = await svc.joinRoom(editorA, SCENE_ID, () => true);
    expect(okJoin.ok).toBe(true);
    const aw = svc.updateAwareness(editorA, SCENE_ID, 'x'.repeat(300));
    expect(aw?.members[0].selectedNodeId?.length).toBe(128);
    const awBad = svc.updateAwareness(editorA, SCENE_ID, { evil: true } as unknown as string);
    expect(awBad?.members[0].selectedNodeId).toBeNull();

    await svc.flushAllAndDestroy();
  });

  it('阶段 6.4：完整画布结构多 Map（节点增删、排序、事件、stateVars）并发合并并跨重启恢复', async () => {
    const svc1 = createService();
    await svc1.joinRoom(editorA, SCENE_ID);
    await svc1.joinRoom(editorB, SCENE_ID);

    const updateA = encodeDocUpdate((doc) => {
      doc.getMap('nodes2D').set('w-new-a', {
        id: 'w-new-a',
        type: 'TEXT',
        name: 'A新增卡片',
        rect: { x: 40, y: 40, width: 200, height: 80 },
        props: { text: 'Hello' },
      });
      doc.getMap('nodeMeta').set('2D:w-new-a::deleted', false);
      doc.getMap('nodeMeta').set('2D:w-new-a::order', 'N');
      doc.getMap('eventBindings').set('ev-1::exists', true);
      doc.getMap('eventBindings').set('ev-1::sourceId', 'w-new-a');
      doc.getMap('eventBindings').set('ev-1::event', 'click');
    });

    const updateB = encodeDocUpdate((doc) => {
      doc.getMap('nodes3D').set('c-new-b', {
        id: 'c-new-b',
        sceneId: SCENE_ID,
        componentId: 'comp-1',
        name: 'B新增模型',
        componentConfig: {},
        position: {},
        layerId: 'layer-model',
        sortOrder: 0,
      });
      doc.getMap('nodeMeta').set('3D:c-new-b::deleted', false);
      doc.getMap('stateVars').set('activePage::exists', true);
      doc.getMap('stateVars').set('activePage::type', 'string');
      doc.getMap('stateVars').set('activePage::value', '环保监管');
    });

    expect((await svc1.applyClientUpdate(editorA, SCENE_ID, updateA)).ok).toBe(true);
    expect((await svc1.applyClientUpdate(editorB, SCENE_ID, updateB)).ok).toBe(true);

    // 重启并由新服务实例恢复完整画布协同文档
    await svc1.flushAllAndDestroy();
    const svc2 = createService();
    const restored = await svc2.joinRoom(editorA, SCENE_ID);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      const checkDoc = new Y.Doc();
      Y.applyUpdate(checkDoc, new Uint8Array(Buffer.from(restored.sync.state, 'base64')));
      expect(checkDoc.getMap('nodes2D').has('w-new-a')).toBe(true);
      expect(checkDoc.getMap('nodes3D').has('c-new-b')).toBe(true);
      expect(checkDoc.getMap('eventBindings').get('ev-1::event')).toBe('click');
      expect(checkDoc.getMap('stateVars').get('activePage::value')).toBe('环保监管');
      checkDoc.destroy();
    }

    await svc2.flushAllAndDestroy();
  });
});
