import { describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import {
  ActionType,
  ComponentType,
  type CollabErrorPayload,
  type CollabMember,
  type CollabMembersPayload,
  type CollabResetPayload,
  type CollabSyncPayload,
  type CollabUpdateServerPayload,
  type EventBinding,
  type SceneComponentInstance,
  type SceneLayer,
  type WidgetNode,
} from '@dt/shared-types';
import {
  SceneCollabSession,
  base64ToUint8,
  uint8ToBase64,
  type CollabNodePropertyPatch,
  type CollabTransport,
} from '@/services/collab';
import { useEditorStore } from '@/stores/editor';

/**
 * 内存协同枢纽：模拟服务端 Y.Doc 房间、权限拦截、断线重连与服务端重启恢复，
 * 用于在单测中确定性地验证双客户端并发收敛、离线重连与本地撤销语义。
 */
class MockCollabHub {
  private doc = new Y.Doc();
  private persistedState: Uint8Array | null = null;
  private version = 0;
  private clients = new Map<
    string,
    {
      clientId: string;
      userId: string;
      username: string;
      canEdit: boolean;
      connected: boolean;
      joinedSceneId: string | null;
      selectedNodeId: string | null;
      onConn: Set<(c: boolean) => void>;
      onSync: Set<(p: CollabSyncPayload) => void>;
      onUpdate: Set<(p: CollabUpdateServerPayload) => void>;
      onMembers: Set<(p: CollabMembersPayload) => void>;
      onError: Set<(p: CollabErrorPayload) => void>;
      onReset: Set<(p: CollabResetPayload) => void>;
    }
  >();

  createClientTransport(opts: {
    clientId: string;
    userId: string;
    username: string;
    canEdit?: boolean;
  }): CollabTransport & {
    disconnect: () => void;
    reconnect: () => void;
  } {
    const entry = {
      clientId: opts.clientId,
      userId: opts.userId,
      username: opts.username,
      canEdit: opts.canEdit ?? true,
      connected: true,
      joinedSceneId: null as string | null,
      selectedNodeId: null as string | null,
      onConn: new Set<(c: boolean) => void>(),
      onSync: new Set<(p: CollabSyncPayload) => void>(),
      onUpdate: new Set<(p: CollabUpdateServerPayload) => void>(),
      onMembers: new Set<(p: CollabMembersPayload) => void>(),
      onError: new Set<(p: CollabErrorPayload) => void>(),
      onReset: new Set<(p: CollabResetPayload) => void>(),
    };
    this.clients.set(opts.clientId, entry);

    const transport: CollabTransport & { disconnect: () => void; reconnect: () => void } = {
      get connected() {
        return entry.connected;
      },
      async ensure() {
        /* 模拟已连接 */
      },
      joinCollab: (sceneId: string) => {
        entry.joinedSceneId = sceneId;
        if (!entry.connected) return;
        const members = this.listMembers(sceneId);
        const state = uint8ToBase64(Y.encodeStateAsUpdate(this.doc));
        entry.onSync.forEach((h) =>
          h({
            sceneId,
            state,
            canEdit: entry.canEdit,
            members,
            version: this.version,
          }),
        );
        this.broadcastMembers(sceneId, entry.clientId);
      },
      leaveCollab: (sceneId?: string) => {
        const target = sceneId ?? entry.joinedSceneId;
        if (!target) return;
        entry.joinedSceneId = null;
        this.broadcastMembers(target, entry.clientId);
      },
      sendCollabUpdate: (sceneId: string, update: string) => {
        if (!entry.connected) return;
        if (!entry.canEdit) {
          entry.onError.forEach((h) =>
            h({ sceneId, code: 'READ_ONLY', message: '只读权限禁止写入' }),
          );
          return;
        }
        Y.applyUpdate(this.doc, base64ToUint8(update), entry.clientId);
        this.version += 1;
        this.persistedState = Y.encodeStateAsUpdate(this.doc);
        for (const peer of this.clients.values()) {
          if (peer.clientId === entry.clientId) continue;
          if (!peer.connected || peer.joinedSceneId !== sceneId) continue;
          peer.onUpdate.forEach((h) =>
            h({
              sceneId,
              update,
              senderClientId: entry.clientId,
              senderUserId: entry.userId,
            }),
          );
        }
      },
      sendCollabAwareness: (sceneId: string, selectedNodeId: string | null) => {
        if (!entry.connected) return;
        entry.selectedNodeId = selectedNodeId;
        this.broadcastMembers(sceneId);
      },
      onConnection: (h) => {
        entry.onConn.add(h);
        return () => entry.onConn.delete(h);
      },
      onCollabSync: (h) => {
        entry.onSync.add(h);
        return () => entry.onSync.delete(h);
      },
      onCollabUpdate: (h) => {
        entry.onUpdate.add(h);
        return () => entry.onUpdate.delete(h);
      },
      onCollabMembers: (h) => {
        entry.onMembers.add(h);
        return () => entry.onMembers.delete(h);
      },
      onCollabError: (h) => {
        entry.onError.add(h);
        return () => entry.onError.delete(h);
      },
      onCollabReset: (h) => {
        entry.onReset.add(h);
        return () => entry.onReset.delete(h);
      },
      disconnect: () => {
        entry.connected = false;
        entry.onConn.forEach((h) => h(false));
      },
      reconnect: () => {
        entry.connected = true;
        entry.onConn.forEach((h) => h(true));
        if (entry.joinedSceneId) {
          transport.joinCollab(entry.joinedSceneId);
        }
      },
    };
    return transport;
  }

  /** 动态调整客户端编辑权限（用于模拟长连接期间服务端吊销 scene:edit 权限） */
  setClientCanEdit(clientId: string, canEdit: boolean): void {
    const client = this.clients.get(clientId);
    if (client) {
      client.canEdit = canEdit;
    }
  }

  /** 模拟服务端版本回滚触发 resetRoom：清空文档并向所有在线成员广播 collab:reset */
  simulateServerRollback(sceneId: string, versionNo = 1): void {
    this.doc.destroy();
    this.doc = new Y.Doc();
    this.persistedState = null;
    this.version = 0;
    for (const c of this.clients.values()) {
      if (c.connected && c.joinedSceneId === sceneId) {
        c.joinedSceneId = null;
        c.onReset.forEach((h) => h({ sceneId, reason: 'rollback', versionNo }));
      }
    }
  }

  /** 模拟服务端重启：销毁内存文档并从持久化快照重建 */
  simulateServerRestart(): void {
    this.doc.destroy();
    this.doc = new Y.Doc();
    if (this.persistedState) {
      Y.applyUpdate(this.doc, this.persistedState, 'db:restore');
    }
  }

  private listMembers(sceneId: string): CollabMember[] {
    const out: CollabMember[] = [];
    for (const c of this.clients.values()) {
      if (c.connected && c.joinedSceneId === sceneId) {
        out.push({
          clientId: c.clientId,
          userId: c.userId,
          username: c.username,
          color: '#00eaff',
          canEdit: c.canEdit,
          selectedNodeId: c.selectedNodeId,
        });
      }
    }
    return out;
  }

  private broadcastMembers(sceneId: string, excludeClientId?: string): void {
    const members = this.listMembers(sceneId);
    for (const c of this.clients.values()) {
      if (excludeClientId && c.clientId === excludeClientId) continue;
      if (c.connected && c.joinedSceneId === sceneId) {
        c.onMembers.forEach((h) => h({ sceneId, members }));
      }
    }
  }
}

describe('SceneCollabSession（Yjs 场景节点属性多人协同）', () => {
  const SCENE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('双客户端并发编辑同一节点不同属性与同一属性均可确定性收敛', async () => {
    const hub = new MockCollabHub();
    const tA = hub.createClientTransport({ clientId: 'cA', userId: 'uA', username: '张工' });
    const tB = hub.createClientTransport({ clientId: 'cB', userId: 'uB', username: '李工' });

    const patchesA: CollabNodePropertyPatch[] = [];
    const patchesB: CollabNodePropertyPatch[] = [];
    const sA = new SceneCollabSession(
      SCENE_ID,
      { onApplyNodeEntries: (p) => patchesA.push(...p) },
      tA,
    );
    const sB = new SceneCollabSession(
      SCENE_ID,
      { onApplyNodeEntries: (p) => patchesB.push(...p) },
      tB,
    );

    await sA.start();
    await sB.start();

    // 1. A 改 name 与 props.title，B 改 props.color 与 rect.x —— 细粒度无损合并
    sA.applyLocalPatch('2D', 'w1', { name: '设备卡片', props: { title: '温度监控' } });
    sB.applyLocalPatch('2D', 'w1', { props: { color: '#00eaff' }, rect: { x: 240 } });

    expect(sA.getNodeSnapshot('2D', 'w1')).toEqual(sB.getNodeSnapshot('2D', 'w1'));
    expect(sA.getNodeSnapshot('2D', 'w1')).toMatchObject({
      name: '设备卡片',
      'props.title': '温度监控',
      'props.color': '#00eaff',
      'rect.x': 240,
    });

    // 2. 离线并发修改同一属性 name，重连后两端确定性收敛到同一值
    tA.disconnect();
    tB.disconnect();
    sA.applyLocalPatch('2D', 'w1', { name: 'A-离线名称' });
    sB.applyLocalPatch('2D', 'w1', { name: 'B-离线名称' });
    tB.reconnect();
    tA.reconnect();

    const snapA = sA.getNodeSnapshot('2D', 'w1');
    const snapB = sB.getNodeSnapshot('2D', 'w1');
    expect(snapA['name']).toBe(snapB['name']);
    expect(['A-离线名称', 'B-离线名称']).toContain(snapA['name']);

    sA.destroy();
    sB.destroy();
  });

  it('断线期间离线编辑，重连与服务端重启后均完整恢复且不丢修改', async () => {
    const hub = new MockCollabHub();
    const tA = hub.createClientTransport({ clientId: 'cA', userId: 'uA', username: '张工' });
    const tB = hub.createClientTransport({ clientId: 'cB', userId: 'uB', username: '李工' });

    const sA = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tA);
    const sB = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tB);

    await sA.start();
    await sB.start();

    // A 断线后离线修改 props.unit，B 在线修改 props.precision
    tA.disconnect();
    expect(sA.getSnapshot().status).toBe('reconnecting');

    sA.applyLocalPatch('2D', 'w1', { props: { unit: 'kWh' } });
    sB.applyLocalPatch('2D', 'w1', { props: { precision: 2 } });

    // A 重连：收到服务端同步并自动回推离线增量，两端合并收敛
    tA.reconnect();
    expect(sA.getSnapshot().status).toBe('connected');
    expect(sA.getNodeSnapshot('2D', 'w1')).toMatchObject({
      'props.unit': 'kWh',
      'props.precision': 2,
    });
    expect(sB.getNodeSnapshot('2D', 'w1')).toEqual(sA.getNodeSnapshot('2D', 'w1'));

    // 模拟服务端重启，新客户端 C 加入应恢复全部持久化属性
    hub.simulateServerRestart();
    const tC = hub.createClientTransport({ clientId: 'cC', userId: 'uC', username: '赵工' });
    const appliedToC: CollabNodePropertyPatch[] = [];
    const sC = new SceneCollabSession(
      SCENE_ID,
      { onApplyNodeEntries: (p) => appliedToC.push(...p) },
      tC,
    );
    await sC.start();

    expect(sC.getNodeSnapshot('2D', 'w1')).toMatchObject({
      'props.unit': 'kWh',
      'props.precision': 2,
    });
    expect(appliedToC.length).toBeGreaterThan(0);

    sA.destroy();
    sB.destroy();
    sC.destroy();
  });

  it('本地撤销语义：A 撤销只回退 A 自己的修改并恢复旧值，绝不撤销 B 的远端修改', async () => {
    const hub = new MockCollabHub();
    const tA = hub.createClientTransport({ clientId: 'cA', userId: 'uA', username: '张工' });
    const tB = hub.createClientTransport({ clientId: 'cB', userId: 'uB', username: '李工' });

    const sA = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tA, {
      captureTimeoutMs: 0,
    });
    const sB = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tB, {
      captureTimeoutMs: 0,
    });

    await sA.start();
    await sB.start();

    // 初始节点状态：name='原始标题', props.color='#ffffff'
    const baseNode = { name: '原始标题', props: { color: '#ffffff' } };
    sA.applyLocalPatch('2D', 'w1', { name: 'A的新标题' }, baseNode);
    sA.stopCapturing();

    // B 修改同一节点的另一属性
    sB.applyLocalPatch('2D', 'w1', { props: { color: '#00eaff' } }, baseNode);
    sB.stopCapturing();

    expect(sA.getNodeSnapshot('2D', 'w1')).toMatchObject({
      name: 'A的新标题',
      'props.color': '#00eaff',
    });

    // A 执行本地撤销：name 应回到 '原始标题'，B 改的 props.color 保持 '#00eaff'，且同步到 B
    expect(sA.canUndo()).toBe(true);
    expect(sA.undo()).toBe(true);
    expect(sA.getNodeSnapshot('2D', 'w1')).toMatchObject({
      name: '原始标题',
      'props.color': '#00eaff',
    });
    expect(sB.getNodeSnapshot('2D', 'w1')).toMatchObject({
      name: '原始标题',
      'props.color': '#00eaff',
    });

    // A 执行重做：name 恢复为 'A的新标题'，props.color 依旧保留 '#00eaff'
    expect(sA.canRedo()).toBe(true);
    expect(sA.redo()).toBe(true);
    expect(sA.getNodeSnapshot('2D', 'w1')).toMatchObject({
      name: 'A的新标题',
      'props.color': '#00eaff',
    });
    expect(sB.getNodeSnapshot('2D', 'w1')).toMatchObject({
      name: 'A的新标题',
      'props.color': '#00eaff',
    });

    sA.destroy();
    sB.destroy();
  });

  it('只读成员无法提交修改，且 Pinia editor store 双实例集成验证端到端同步与本地撤销', async () => {
    const hub = new MockCollabHub();
    const tViewer = hub.createClientTransport({
      clientId: 'cV',
      userId: 'uV',
      username: '只读访客',
      canEdit: false,
    });
    const sViewer = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tViewer);
    await sViewer.start();
    expect(sViewer.getSnapshot().canEdit).toBe(false);
    expect(sViewer.applyLocalPatch('2D', 'w1', { name: '禁止修改' })).toBe(false);
    sViewer.destroy();

    // Pinia editor store 集成验证：两个独立 Pinia 实例模拟两个浏览器标签页
    const piniaA = createPinia();
    const piniaB = createPinia();

    setActivePinia(piniaA);
    const storeA = useEditorStore();
    storeA.sceneId = SCENE_ID;
    storeA.page.nodes = [
      {
        id: 'w-node-1',
        type: 'kpi-card',
        name: '原名称',
        rect: { x: 10, y: 20, width: 200, height: 120 },
        props: { title: '发电量', color: '#ffffff' },
        visible: true,
        locked: false,
      },
    ];

    setActivePinia(piniaB);
    const storeB = useEditorStore();
    storeB.sceneId = SCENE_ID;
    storeB.page.nodes = [
      {
        id: 'w-node-1',
        type: 'kpi-card',
        name: '原名称',
        rect: { x: 10, y: 20, width: 200, height: 120 },
        props: { title: '发电量', color: '#ffffff' },
        visible: true,
        locked: false,
      },
    ];

    const tEditorA = hub.createClientTransport({ clientId: 'eA', userId: 'uA', username: '张工' });
    const tEditorB = hub.createClientTransport({ clientId: 'eB', userId: 'uB', username: '李工' });

    await storeA.startCollab(SCENE_ID, tEditorA);
    await storeB.startCollab(SCENE_ID, tEditorB);

    expect(storeA.collabStatus).toBe('connected');
    expect(storeB.collabMembers.length).toBe(2);

    // A 改 title，B 改 color
    storeA.updateNode('w-node-1', { props: { title: '实时负荷' } });
    storeB.updateNode('w-node-1', { props: { color: '#51cf66' } });

    expect(storeA.page.nodes[0].props).toMatchObject({ title: '实时负荷', color: '#51cf66' });
    expect(storeB.page.nodes[0].props).toMatchObject({ title: '实时负荷', color: '#51cf66' });

    // A 本地撤销：只撤销 title，保留 B 的 color
    storeA.undo();
    expect(storeA.page.nodes[0].props).toMatchObject({ title: '发电量', color: '#51cf66' });
    expect(storeB.page.nodes[0].props).toMatchObject({ title: '发电量', color: '#51cf66' });

    // 删除本地选中节点时向其他连接清除 awareness。
    storeA.selectNodes(['w-node-1']);
    expect(storeB.collabMembers.find((m) => m.clientId === 'eA')?.selectedNodeId).toBe('w-node-1');
    storeA.removeNodes(['w-node-1']);
    expect(storeB.collabMembers.find((m) => m.clientId === 'eA')?.selectedNodeId).toBeNull();

    storeA.stopCollab();
    storeB.stopCollab();
    expect(storeA.collabStatus).toBe('idle');
  });

  it('首次删除历史字段映射会同步给在线和稍后加入的编辑器，且可撤销', async () => {
    const hub = new MockCollabHub();
    const stores = ['mapA', 'mapB', 'mapC'].map((id) => {
      const store = useEditorStore(createPinia());
      store.sceneId = SCENE_ID;
      store.page.nodes = [
        {
          id: 'mapped',
          type: 'METRIC_CARD',
          name: '指标',
          rect: { x: 0, y: 0, width: 100, height: 100 },
          props: {},
          dataBinding: { mode: 'static', fieldMap: { data: 'payload' } },
        },
      ];
      return {
        store,
        transport: hub.createClientTransport({ clientId: id, userId: id, username: id }),
      };
    });
    const [a, b, c] = stores;
    try {
      await a.store.startCollab(SCENE_ID, a.transport);
      await b.store.startCollab(SCENE_ID, b.transport);
      a.store.updateNode('mapped', { dataBinding: { mode: 'static', fieldMap: {} } });
      expect(a.store.page.nodes[0].dataBinding?.fieldMap?.data).toBeUndefined();
      expect(b.store.page.nodes[0].dataBinding?.fieldMap?.data).toBeUndefined();
      await c.store.startCollab(SCENE_ID, c.transport);
      expect(c.store.page.nodes[0].dataBinding?.fieldMap?.data).toBeUndefined();
      a.store.undo();
      for (const { store } of stores)
        expect(store.page.nodes[0].dataBinding?.fieldMap).toEqual({ data: 'payload' });
      a.store.redo();
      for (const { store } of stores)
        expect(store.page.nodes[0].dataBinding?.fieldMap?.data).toBeUndefined();
    } finally {
      for (const { store } of stores) store.stopCollab();
    }
  });

  it('CR 回归：整包表单 diff 过滤、样式键删除与单包合并发送不互相覆盖', async () => {
    const hub = new MockCollabHub();
    const tA = hub.createClientTransport({ clientId: 'fA', userId: 'uA', username: '张工' });
    const tB = hub.createClientTransport({ clientId: 'fB', userId: 'uB', username: '李工' });

    let sendCountA = 0;
    const origSendA = tA.sendCollabUpdate;
    tA.sendCollabUpdate = (sceneId, update) => {
      sendCountA += 1;
      origSendA(sceneId, update);
    };

    const sA = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tA, {
      captureTimeoutMs: 0,
    });
    const sB = new SceneCollabSession(SCENE_ID, { onApplyNodeEntries: () => {} }, tB, {
      captureTimeoutMs: 0,
    });
    await sA.start();
    await sB.start();

    const baseNode = {
      props: { title: '旧标题', color: '#ffffff' },
      style: { background: '#000', borderRadius: 4 },
    };

    // 模拟真实表单（PropFormRenderer）：A 和 B 均提交完整 props 对象，各只改了一个字段
    tA.disconnect();
    tB.disconnect();
    sA.applyLocalPatch('2D', 'w1', { props: { title: '新标题', color: '#ffffff' } }, baseNode);
    sB.applyLocalPatch('2D', 'w1', { props: { title: '旧标题', color: '#00eaff' } }, baseNode);
    tA.reconnect();
    tB.reconnect();

    // 字段级 diff 过滤后，A 只写 props.title、B 只写 props.color，两者无损合并
    expect(sA.getNodeSnapshot('2D', 'w1')).toMatchObject({
      'props.title': '新标题',
      'props.color': '#00eaff',
    });
    expect(sB.getNodeSnapshot('2D', 'w1')).toEqual(sA.getNodeSnapshot('2D', 'w1'));

    // 首次编辑单字段合并 SEED + LOCAL 为单包发送
    sendCountA = 0;
    sA.applyLocalPatch(
      '2D',
      'w1',
      { style: { borderRadius: 4 } }, // 删除了 background
      baseNode,
      { replaceSubtrees: ['style'] },
    );
    expect(sendCountA).toBe(1);
    expect(sB.getNodeSnapshot('2D', 'w1')['style.background']).toBeUndefined();

    // 撤销样式删除应准确恢复 background='#000'
    sA.undo();
    expect(sA.getNodeSnapshot('2D', 'w1')['style.background']).toBe('#000');
    expect(sB.getNodeSnapshot('2D', 'w1')['style.background']).toBe('#000');

    sA.destroy();
    sB.destroy();
  });

  it('CR 回归：拖拽/多选提交撤销恢复原 rect、只读不标 dirty、混合撤销不抹除远端属性', async () => {
    const hub = new MockCollabHub();
    const piniaA = createPinia();
    const piniaB = createPinia();
    const piniaViewer = createPinia();

    const makeNodes = () => [
      {
        id: 'w1',
        type: 'kpi-card',
        name: '卡片1',
        rect: { x: 10, y: 20, width: 200, height: 120 },
        props: { title: 'T1', color: '#fff' },
        visible: true,
        locked: false,
      },
      {
        id: 'w2',
        type: 'kpi-card',
        name: '卡片2',
        rect: { x: 300, y: 40, width: 200, height: 120 },
        props: { title: 'T2', color: '#fff' },
        visible: true,
        locked: false,
      },
    ];

    setActivePinia(piniaA);
    const storeA = useEditorStore();
    storeA.sceneId = SCENE_ID;
    storeA.page.nodes = makeNodes();
    storeA.resetHistory();

    setActivePinia(piniaB);
    const storeB = useEditorStore();
    storeB.sceneId = SCENE_ID;
    storeB.page.nodes = makeNodes();
    storeB.resetHistory();

    setActivePinia(piniaViewer);
    const storeV = useEditorStore();
    storeV.sceneId = SCENE_ID;
    storeV.page.nodes = makeNodes();
    storeV.dirty = false;

    const tA = hub.createClientTransport({ clientId: 'dA', userId: 'uA', username: '张工' });
    const tB = hub.createClientTransport({ clientId: 'dB', userId: 'uB', username: '李工' });
    const tV = hub.createClientTransport({
      clientId: 'dV',
      userId: 'uV',
      username: '访客',
      canEdit: false,
    });

    await storeA.startCollab(SCENE_ID, tA);
    await storeB.startCollab(SCENE_ID, tB);
    await storeV.startCollab(SCENE_ID, tV);

    // 1. 多选拖拽 + commitDrag(CSV) 同步到 B，且首次撤销精准还原旧 rect 不删字段
    storeA.moveNode('w1', { x: 110, y: 120 });
    storeA.moveNode('w2', { x: 400, y: 140 });
    storeA.commitDrag('w1,w2');

    expect(storeB.page.nodes[0].rect).toMatchObject({ x: 110, y: 120, width: 200, height: 120 });
    expect(storeB.page.nodes[1].rect).toMatchObject({ x: 400, y: 140, width: 200, height: 120 });

    storeA.undo();
    expect(storeA.page.nodes[0].rect).toMatchObject({ x: 10, y: 20, width: 200, height: 120 });
    expect(storeB.page.nodes[0].rect).toMatchObject({ x: 10, y: 20, width: 200, height: 120 });

    // 2. 只读端收到远端同步不标 dirty，且 moveNode 被拦截
    expect(storeV.dirty).toBe(false);
    storeV.moveNode('w1', { x: 999 });
    expect(storeV.page.nodes[0].rect.x).toBe(10);

    // 3. 混合撤销：B 改 w1.props.color，A 新增一个组件后按 Ctrl+Z 应先撤销新增组件且保留 B 的颜色
    storeB.updateNode('w1', { props: { color: '#51cf66' } });
    expect(storeA.page.nodes[0].props?.color).toBe('#51cf66');

    storeA.addWidget('kpi-card', { x: 50, y: 50 });
    expect(storeA.page.nodes.length).toBe(3);

    storeA.undo();
    expect(storeA.page.nodes.length).toBe(2);
    expect(storeA.page.nodes[0].props?.color).toBe('#51cf66');

    storeA.stopCollab();
    storeB.stopCollab();
    storeV.stopCollab();
  });
});

describe('阶段 6.4：Yjs 完整画布结构协同（2D/3D增删、图层排序、事件编排、stateVars 与撤销语义）', () => {
  const SCENE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  function createBaseSceneData(): {
    layers: SceneLayer[];
    nodes: WidgetNode[];
    components: SceneComponentInstance[];
    events: EventBinding[];
    variables: Array<{
      key: string;
      label?: string;
      type: 'string' | 'number' | 'boolean' | 'object';
      defaultValue?: unknown;
    }>;
    stateVars: Record<string, unknown>;
  } {
    return {
      layers: [
        { id: 'layer-gis', name: 'GIS 图层', visible: true, sortOrder: 0, engine: 'CESIUM' },
        { id: 'layer-model', name: '精细模型', visible: true, sortOrder: 1, engine: 'THREE' },
        { id: 'layer-ui', name: '大屏面板', visible: true, sortOrder: 2, engine: 'DOM' },
      ],
      nodes: [
        {
          id: 'wA',
          type: 'TEXT',
          name: '标题A',
          layerId: 'layer-ui',
          rect: { x: 20, y: 20, width: 200, height: 60, zIndex: 1 },
          props: { text: '初始A' },
          visible: true,
          locked: false,
        },
        {
          id: 'wB',
          type: 'PANEL',
          name: '容器B',
          layerId: 'layer-ui',
          rect: { x: 20, y: 100, width: 320, height: 220, zIndex: 2 },
          props: { title: '容器' },
          visible: true,
          locked: false,
          children: [
            {
              id: 'wB-c1',
              type: 'TEXT',
              name: '子项1',
              layerId: 'layer-ui',
              rect: { x: 10, y: 30, width: 120, height: 40, zIndex: 1 },
              props: { text: 'C1' },
              visible: true,
              locked: false,
            },
            {
              id: 'wB-c2',
              type: 'TEXT',
              name: '子项2',
              layerId: 'layer-ui',
              rect: { x: 10, y: 80, width: 120, height: 40, zIndex: 2 },
              props: { text: 'C2' },
              visible: true,
              locked: false,
            },
          ],
        },
        {
          id: 'wC',
          type: 'NAV_TABS',
          name: '导航C',
          layerId: 'layer-ui',
          rect: { x: 20, y: 360, width: 400, height: 48, zIndex: 3 },
          props: { tabs: ['综合总览', '环保监管'], activeTab: '综合总览' },
          visible: true,
          locked: false,
        },
        {
          id: 'wD',
          type: 'TEXT',
          name: '卡片D',
          layerId: 'layer-ui',
          rect: { x: 460, y: 20, width: 200, height: 60, zIndex: 4 },
          props: { text: '初始D' },
          visible: true,
          locked: false,
        },
      ],
      components: [
        {
          id: 'c1',
          sceneId: SCENE_ID,
          componentId: 'comp-model-1',
          componentType: ComponentType.MODEL_3D,
          name: '风机1',
          componentConfig: { modelUrl: '/static/a.glb' },
          position: { cartographic: { longitude: 120, latitude: 30, height: 0 } },
          layerId: 'layer-model',
          sortOrder: 0,
          visible: true,
          locked: false,
        },
        {
          id: 'c2',
          sceneId: SCENE_ID,
          componentId: 'comp-model-2',
          componentType: ComponentType.MODEL_3D,
          name: '风机2',
          componentConfig: { modelUrl: '/static/b.glb' },
          position: { cartographic: { longitude: 120.01, latitude: 30, height: 0 } },
          layerId: 'layer-model',
          sortOrder: 1,
          visible: true,
          locked: false,
        },
      ],
      events: [
        {
          id: 'ev-base-1',
          sourceId: 'wA',
          event: 'click',
          enabled: true,
          actions: [
            {
              id: 'act-base-1',
              type: ActionType.REQUEST_API,
              targetId: 'wD',
              params: { url: '/api/old', method: 'GET', timeout: 3000 },
              delay: 0,
            },
            {
              id: 'act-base-2',
              type: ActionType.TOGGLE_VISIBLE,
              targetId: 'wD',
              params: {},
            },
          ],
        },
      ],
      variables: [
        { key: 'themeMode', label: '主题', type: 'string', defaultValue: 'dark' },
        { key: 'alarmThreshold', label: '告警阈值', type: 'number', defaultValue: 80 },
      ],
      stateVars: {
        themeMode: 'dark',
        alarmThreshold: 80,
      },
    };
  }

  function createEditorClient(
    hub: MockCollabHub,
    opts: {
      clientId: string;
      userId: string;
      username: string;
      canEdit?: boolean;
      emptyBase?: boolean;
    },
  ) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.sceneId = SCENE_ID;
    if (!opts.emptyBase) {
      const base = createBaseSceneData();
      store.engineConfig.layers = base.layers;
      store.page.nodes = base.nodes;
      store.components = base.components;
      store.page.events = base.events;
      store.page.variables = base.variables;
      store.page.stateVars = base.stateVars;
    } else {
      store.engineConfig.layers = createBaseSceneData().layers;
      store.page.nodes = [];
      store.components = [];
      store.page.events = [];
      store.page.variables = [];
      store.page.stateVars = {};
    }
    store.resetHistory();
    store.dirty = false;
    const transport = hub.createClientTransport(opts);
    return { store, transport };
  }

  it('2D/3D 节点增删、容器子树复制、级联事件清理与本地精准撤销（含保存后空基线复活）', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'cA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'cB', userId: 'uB', username: '李工' });

    await a.store.startCollab(SCENE_ID, a.transport);
    await b.store.startCollab(SCENE_ID, b.transport);

    // 1. A 新增 2D 节点、B 新增 3D 组件 → 双端收敛
    a.store.addWidget('TEXT', { x: 100, y: 120 });
    const added2DId = a.store.selectedIds[0];
    await b.store.add3DComponent('comp-model-3');
    const added3DId = b.store.selectedIds[0];

    expect(b.store.page.nodes.some((n) => n.id === added2DId)).toBe(true);
    expect(a.store.components.some((c) => c.id === added3DId)).toBe(true);

    // A 本地撤销：仅撤掉 A 新增的 2D 节点，绝不误撤 B 新增的 3D 组件
    a.store.undo();
    expect(a.store.page.nodes.some((n) => n.id === added2DId)).toBe(false);
    expect(b.store.page.nodes.some((n) => n.id === added2DId)).toBe(false);
    expect(a.store.components.some((c) => c.id === added3DId)).toBe(true);
    expect(b.store.components.some((c) => c.id === added3DId)).toBe(true);

    // 2. A 复制含子节点的容器 wB → B 在 wB 之后精确渲染整棵克隆子树
    a.store.duplicateNode('wB');
    const clonedContainerId = a.store.selectedIds[0];
    const bIdxOrig = b.store.page.nodes.findIndex((n) => n.id === 'wB');
    const bIdxClone = b.store.page.nodes.findIndex((n) => n.id === clonedContainerId);
    expect(bIdxClone).toBe(bIdxOrig + 1);
    expect(b.store.page.nodes[bIdxClone].children?.length).toBe(2);

    // A 一次撤销整棵移除克隆容器及子节点
    a.store.undo();
    expect(b.store.page.nodes.some((n) => n.id === clonedContainerId)).toBe(false);

    // 3. B 选中 wA 并改属性，随后 A 删除 wA（同时级联清理 ev-base-1）
    b.store.selectNodes(['wA']);
    b.store.updateNode('wA', { props: { text: 'B改过的A' } });
    a.store.removeNodes(['wA']);

    // B 端立即移除 wA、清理引用事件 ev-base-1，且自动清空失效的 selectedIds 与 awareness
    expect(b.store.page.nodes.some((n) => n.id === 'wA')).toBe(false);
    expect(b.store.page.events.some((e) => e.id === 'ev-base-1')).toBe(false);
    expect(b.store.selectedIds).toEqual([]);
    expect(a.store.collabMembers.find((m) => m.clientId === 'cB')?.selectedNodeId).toBeNull();

    // 模拟 A 删除后已点击保存，新加入的客户端 C 拿到的是已移除 wA 的空基线，随后 A 撤销删除
    const c = createEditorClient(hub, {
      clientId: 'cC',
      userId: 'uC',
      username: '赵工',
      emptyBase: true,
    });
    await c.store.startCollab(SCENE_ID, c.transport);
    expect(c.store.page.nodes.some((n) => n.id === 'wA')).toBe(false);

    // A 撤销删除：wA（含 B 此前修改过的 props.text='B改过的A'）与 ev-base-1 在 A、B、C 三端全部完整复活！
    a.store.undo();
    for (const client of [a, b, c]) {
      const revived = client.store.page.nodes.find((n) => n.id === 'wA');
      expect(revived).toBeTruthy();
      expect(revived?.props?.text).toBe('B改过的A');
      expect(client.store.page.events.some((e) => e.id === 'ev-base-1')).toBe(true);
    }

    a.store.stopCollab();
    b.store.stopCollab();
    c.store.stopCollab();
  });

  it('图层排序（2D 顶层并发拖拽、2D 嵌套子节点、3D 图层排序）与图层显隐并发收敛及本地撤销', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'rA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'rB', userId: 'uB', username: '李工' });

    await a.store.startCollab(SCENE_ID, a.transport);
    await b.store.startCollab(SCENE_ID, b.transport);

    // 1. 离线并发重排不同顶层节点：初始 [wA, wB, wC, wD]
    //    A 把 wD 拖到 wA 和 wB 之间 → [wA, wD, wB, wC]
    //    B 把 wC 拖到最前 → [wC, wA, wB, wD]
    a.transport.disconnect();
    b.transport.disconnect();
    a.store.reorderLayer('layer-ui', ['wA', 'wD', 'wB', 'wC']);
    b.store.reorderLayer('layer-ui', ['wC', 'wA', 'wB', 'wD']);

    a.transport.reconnect();
    b.transport.reconnect();

    // 两者 LIS 最小移动集互不冲突，无损合并收敛为 [wC, wA, wD, wB] 且 zIndex 严格连续 1..4
    expect(a.store.page.nodes.map((n) => n.id)).toEqual(['wC', 'wA', 'wD', 'wB']);
    expect(b.store.page.nodes.map((n) => n.id)).toEqual(['wC', 'wA', 'wD', 'wB']);
    expect(a.store.page.nodes.map((n) => n.rect.zIndex)).toEqual([1, 2, 3, 4]);
    expect(b.store.page.nodes.map((n) => n.rect.zIndex)).toEqual([1, 2, 3, 4]);

    // A 本地撤销：仅恢复 wD 回到原位，保留 B 将 wC 移到最前的排序 → [wC, wA, wB, wD]
    a.store.undo();
    expect(a.store.page.nodes.map((n) => n.id)).toEqual(['wC', 'wA', 'wB', 'wD']);
    expect(b.store.page.nodes.map((n) => n.id)).toEqual(['wC', 'wA', 'wB', 'wD']);

    // 2. 2D 容器嵌套子节点排序 + 3D 图层排序 + 图层显隐
    a.store.reorderLayer('layer-ui', ['wB-c2', 'wB-c1']);
    b.store.reorderLayer('layer-model', ['c2', 'c1']);
    a.store.setLayerVisible('layer-gis', false);

    const panelB = b.store.page.nodes.find((n) => n.id === 'wB')!;
    expect(panelB.children?.map((c) => c.id)).toEqual(['wB-c2', 'wB-c1']);
    expect(panelB.children?.map((c) => c.rect.zIndex)).toEqual([1, 2]);
    expect(a.store.components.map((c) => c.id)).toEqual(['c2', 'c1']);
    expect(a.store.components.map((c) => c.sortOrder)).toEqual([0, 1]);
    expect(b.store.layers.find((l) => l.id === 'layer-gis')?.visible).toBe(false);

    // A 撤销图层隐藏，不影响 B 的 3D 排序
    a.store.undo();
    expect(b.store.layers.find((l) => l.id === 'layer-gis')?.visible).toBe(true);
    expect(a.store.components.map((c) => c.id)).toEqual(['c2', 'c1']);

    a.store.stopCollab();
    b.store.stopCollab();
  });

  it('事件编排并发修改 params、删键、动作重排、删除与本地撤销', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'eA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'eB', userId: 'uB', username: '李工' });

    await a.store.startCollab(SCENE_ID, a.transport);
    await b.store.startCollab(SCENE_ID, b.transport);

    // 1. 离线并发修改同一动作 act-base-1 的不同参数字段（A 改 url 且删 timeout，B 改 method 与 delay）
    a.transport.disconnect();
    b.transport.disconnect();
    a.store.updateEventAction('ev-base-1', 'act-base-1', {
      params: { url: '/api/v2/metrics', method: 'GET' }, // 删除 timeout
    });
    b.store.updateEventAction('ev-base-1', 'act-base-1', {
      params: { url: '/api/old', method: 'POST', timeout: 3000 },
      delay: 250,
    });
    a.transport.reconnect();
    b.transport.reconnect();

    const actA = a.store.page.events.find((e) => e.id === 'ev-base-1')!.actions[0];
    const actB = b.store.page.events.find((e) => e.id === 'ev-base-1')!.actions[0];
    expect(actA.params).toEqual({ url: '/api/v2/metrics', method: 'POST' });
    expect(actB.params).toEqual({ url: '/api/v2/metrics', method: 'POST' });
    expect(actA.delay).toBe(250);
    expect(actB.delay).toBe(250);

    // 2. B 新增动作 + A 移动动作顺序 + 新增事件绑定
    const newActId = b.store.addEventAction('ev-base-1', {
      type: ActionType.HIGHLIGHT_ENTITY,
      targetId: 'c1',
    });
    expect(a.store.page.events[0].actions.some((x) => x.id === newActId)).toBe(true);

    a.store.moveEventAction('ev-base-1', 2, 0);
    expect(b.store.page.events[0].actions[0].id).toBe(newActId);

    // A 撤销移动动作顺序，恢复原位且保留 B 的新增动作
    a.store.undo();
    expect(b.store.page.events[0].actions.map((x) => x.id)).toEqual([
      'act-base-1',
      'act-base-2',
      newActId,
    ]);

    // 3. A 撤销自己对 params 的修改：恢复 url='/api/old' 与 timeout=3000，保留 B 改的 method='POST' 与 delay=250
    a.store.undo();
    const afterUndoB = b.store.page.events[0].actions.find((x) => x.id === 'act-base-1')!;
    expect(afterUndoB.params).toEqual({ url: '/api/old', method: 'POST', timeout: 3000 });
    expect(afterUndoB.delay).toBe(250);

    // 4. B 删除整条绑定，后加入客户端 C 不可见；B 撤销后三端完整恢复
    b.store.removeEventBinding('ev-base-1');
    expect(a.store.page.events.some((e) => e.id === 'ev-base-1')).toBe(false);
    const c = createEditorClient(hub, { clientId: 'eC', userId: 'uC', username: '赵工' });
    await c.store.startCollab(SCENE_ID, c.transport);
    expect(c.store.page.events.some((e) => e.id === 'ev-base-1')).toBe(false);

    b.store.undo();
    expect(c.store.page.events.some((e) => e.id === 'ev-base-1')).toBe(true);

    a.store.stopCollab();
    b.store.stopCollab();
    c.store.stopCollab();
  });

  it('stateVars 并发编辑、重命名、删除，以及 quickBindNavTabsVariable 原子单步撤销与重启恢复', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'vA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'vB', userId: 'uB', username: '李工' });

    await a.store.startCollab(SCENE_ID, a.transport);
    await b.store.startCollab(SCENE_ID, b.transport);

    // 1. 离线并发修改同一变量 alarmThreshold 的不同字段（A 改 label，B 改 value/defaultValue）
    a.transport.disconnect();
    b.transport.disconnect();
    a.store.upsertStateVar({
      key: 'alarmThreshold',
      label: '温度告警上限',
      type: 'number',
      defaultValue: 80,
    });
    b.store.setStateVarValue('alarmThreshold', 95);
    a.transport.reconnect();
    b.transport.reconnect();

    const varA = a.store.page.variables?.find((v) => v.key === 'alarmThreshold');
    const varB = b.store.page.variables?.find((v) => v.key === 'alarmThreshold');
    expect(varA).toMatchObject({ key: 'alarmThreshold', label: '温度告警上限', defaultValue: 95 });
    expect(varB).toEqual(varA);
    expect(a.store.page.stateVars?.alarmThreshold).toBe(95);
    expect(b.store.page.stateVars?.alarmThreshold).toBe(95);

    // 2. A 重命名变量 themeMode → uiTheme，撤销原子还原
    a.store.upsertStateVar(
      { key: 'uiTheme', label: '界面主题', type: 'string', defaultValue: 'light' },
      'themeMode',
    );
    expect(b.store.page.stateVars?.themeMode).toBeUndefined();
    expect(b.store.page.stateVars?.uiTheme).toBe('light');

    a.store.undo();
    expect(b.store.page.stateVars?.uiTheme).toBeUndefined();
    expect(b.store.page.stateVars?.themeMode).toBe('dark');

    // 3. A 对导航节点 wC 执行 quickBindNavTabsVariable 原子操作（建 activePage + 改 activeTab + 建 change 事件）
    a.store.quickBindNavTabsVariable('wC', 'activePage', '综合总览');
    expect(b.store.page.stateVars?.activePage).toBe('综合总览');
    expect(b.store.page.nodes.find((n) => n.id === 'wC')?.props?.activeTab).toBe(
      '{{ activePage }}',
    );
    expect(b.store.page.events.some((e) => e.sourceId === 'wC' && e.event === 'change')).toBe(true);

    // A 按一次 Ctrl+Z：三项变动全部原子撤销，且 B 改的 alarmThreshold=95 完好保留！
    a.store.undo();
    expect(b.store.page.stateVars?.activePage).toBeUndefined();
    expect(b.store.page.nodes.find((n) => n.id === 'wC')?.props?.activeTab).toBe('综合总览');
    expect(b.store.page.events.some((e) => e.sourceId === 'wC' && e.event === 'change')).toBe(
      false,
    );
    expect(b.store.page.stateVars?.alarmThreshold).toBe(95);

    // A 重做并触发服务端重启：新客户端 C 加入后完整恢复
    a.store.redo();
    hub.simulateServerRestart();
    const c = createEditorClient(hub, { clientId: 'vC', userId: 'uC', username: '赵工' });
    await c.store.startCollab(SCENE_ID, c.transport);
    expect(c.store.page.stateVars?.activePage).toBe('综合总览');
    expect(c.store.page.stateVars?.alarmThreshold).toBe(95);
    expect(c.store.page.events.some((e) => e.sourceId === 'wC' && e.event === 'change')).toBe(true);

    a.store.stopCollab();
    b.store.stopCollab();
    c.store.stopCollab();
  });

  it('只读成员无法执行任何画布结构性写操作且不标 dirty', async () => {
    const hub = new MockCollabHub();
    const viewer = createEditorClient(hub, {
      clientId: 'ro-1',
      userId: 'uV',
      username: '只读访客',
      canEdit: false,
    });
    await viewer.store.startCollab(SCENE_ID, viewer.transport);

    const beforeNodes = viewer.store.page.nodes.length;
    const beforeComps = viewer.store.components.length;
    const beforeEvents = viewer.store.page.events.length;

    viewer.store.addWidget('TEXT', { x: 10, y: 10 });
    await viewer.store.add3DComponent('comp-x');
    viewer.store.removeNodes(['wA']);
    viewer.store.duplicateNode('wA');
    viewer.store.reorderLayer('layer-ui', ['wD', 'wC', 'wB', 'wA']);
    viewer.store.setLayerVisible('layer-ui', false);
    viewer.store.addEventBinding('wA', 'dblclick');
    viewer.store.upsertStateVar({ key: 'hacked', type: 'string', defaultValue: '1' });
    viewer.store.setStateVarValue('themeMode', 'hacked');
    viewer.store.removeStateVar('themeMode');
    viewer.store.quickBindNavTabsVariable('wC', 'activePage', '综合总览');

    expect(viewer.store.page.nodes.length).toBe(beforeNodes);
    expect(viewer.store.components.length).toBe(beforeComps);
    expect(viewer.store.page.events.length).toBe(beforeEvents);
    expect(viewer.store.layers.find((l) => l.id === 'layer-ui')?.visible).toBe(true);
    expect(viewer.store.page.stateVars?.themeMode).toBe('dark');
    expect(viewer.store.page.stateVars?.hacked).toBeUndefined();
    expect(viewer.store.dirty).toBe(false);

    viewer.store.stopCollab();
  });

  it('CR 回归 #1：受控高 clientID 下，删除/重命名 SEED_ORIGIN 绝不覆写远端并发 LOCAL_ORIGIN 修改', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'hiA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'loB', userId: 'uB', username: '李工' });

    // 显式强制 A 的 Y.Doc clientID 远大于 B，确保若存在非法 SEED 写入必然触发覆写
    await a.store.startCollab(SCENE_ID, a.transport, { clientId: 999_999, captureTimeoutMs: 0 });
    await b.store.startCollab(SCENE_ID, b.transport, { clientId: 1, captureTimeoutMs: 0 });

    a.transport.disconnect();
    b.transport.disconnect();

    // B 离线修改 act-base-1、删除 act-base-2、修改变量 alarmThreshold、重排 wB 子节点
    b.store.updateEventAction('ev-base-1', 'act-base-1', {
      delay: 500,
      params: { url: '/api/v2', method: 'GET', timeout: 3000 },
    });
    b.store.removeEventAction('ev-base-1', 'act-base-2');
    b.store.setStateVarValue('alarmThreshold', 120);
    b.store.reorderLayer('layer-ui', ['wB-c2', 'wB-c1']);

    // A（更高 clientID）离线删除 ev-base-1、删除容器 wB、重命名变量 alarmThreshold -> limitVal
    a.store.removeEventBinding('ev-base-1');
    a.store.removeNodes(['wB']);
    a.store.upsertStateVar(
      { key: 'limitVal', label: '告警阈值', type: 'number', defaultValue: 80 },
      'alarmThreshold',
    );

    a.transport.reconnect();
    b.transport.reconnect();

    // A 撤销三步操作：恢复 ev-base-1、wB 与 alarmThreshold，B 的并发修改必须 100% 完好保留！
    a.store.undo(); // 撤销重命名
    a.store.undo(); // 撤销删 wB
    a.store.undo(); // 撤销删 ev-base-1

    for (const client of [a, b]) {
      const ev = client.store.page.events.find((e) => e.id === 'ev-base-1');
      expect(ev).toBeTruthy();
      expect(ev!.actions.map((x) => x.id)).toEqual(['act-base-1']); // B 删除的 act-base-2 不得复活
      expect(ev!.actions[0].delay).toBe(500);
      expect(ev!.actions[0].params?.url).toBe('/api/v2');
      expect(client.store.page.stateVars?.alarmThreshold).toBe(120);
      const panelB = client.store.page.nodes.find((n) => n.id === 'wB');
      expect(panelB?.children?.map((c) => c.id)).toEqual(['wB-c2', 'wB-c1']);
    }

    a.store.stopCollab();
    b.store.stopCollab();
  });

  it('CR 回归 #2 & #6：style 删键在后加入客户端与结构投影下绝不复活；writePathValue 删键不破坏原始值', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'stA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'stB', userId: 'uB', username: '李工' });
    a.store.page.nodes[0].style = { background: '#000', borderRadius: 4 };
    b.store.page.nodes[0].style = { background: '#000', borderRadius: 4 };

    await a.store.startCollab(SCENE_ID, a.transport);
    await b.store.startCollab(SCENE_ID, b.transport);

    // 1. A 删除 style.background
    a.store.updateNode('wA', { style: { borderRadius: 4 } });
    expect(b.store.page.nodes[0].style?.background).toBeUndefined();

    // 触发一次结构变更（projectCanvas 全量投影）：已删样式不得复活
    b.store.addWidget('TEXT', { x: 10, y: 10 });
    expect(a.store.page.nodes.find((n) => n.id === 'wA')?.style?.background).toBeUndefined();
    expect(b.store.page.nodes.find((n) => n.id === 'wA')?.style?.background).toBeUndefined();

    // 后加入客户端 C（持有含旧 style 的基线）加入后，也必须看到 background 已被删除
    const c = createEditorClient(hub, { clientId: 'stC', userId: 'uC', username: '赵工' });
    c.store.page.nodes[0].style = { background: '#000', borderRadius: 4 };
    await c.store.startCollab(SCENE_ID, c.transport);
    expect(c.store.page.nodes.find((n) => n.id === 'wA')?.style?.background).toBeUndefined();

    // 2. 动作 params 对象字段切换为原始字符串：删除旧嵌套子键绝不破坏新原始值
    a.store.updateEventAction('ev-base-1', 'act-base-1', {
      params: { headers: { Authorization: 'Bearer x' } },
    });
    a.store.updateEventAction('ev-base-1', 'act-base-1', {
      params: { headers: 'none' },
    });
    expect(b.store.page.events[0].actions[0].params?.headers).toBe('none');
    expect(c.store.page.events[0].actions[0].params?.headers).toBe('none');

    a.store.stopCollab();
    b.store.stopCollab();
    c.store.stopCollab();
  });

  it('CR 回归 #3：REST 保存后 base1 漂移下连续排序保持收敛，且新建节点保存后撤销在后加入端同步移除', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'svA', userId: 'uA', username: '张工' });
    await a.store.startCollab(SCENE_ID, a.transport);

    // 1. A 将 wA 拖到末尾 → [wB, wC, wD, wA]，并新增节点 wNew
    a.store.reorderLayer('layer-ui', ['wB', 'wC', 'wD', 'wA']);
    a.store.addWidget('TEXT', { x: 20, y: 20 });
    const addedId = a.store.selectedIds[0];

    // 2. 模拟 A 点击「保存」，后加入的 C 从 REST 拿到保存后的新顺序与新节点（base1）
    const piniaC = createPinia();
    setActivePinia(piniaC);
    const storeC = useEditorStore();
    storeC.sceneId = SCENE_ID;
    storeC.engineConfig.layers = JSON.parse(JSON.stringify(a.store.engineConfig.layers));
    storeC.page.nodes = JSON.parse(JSON.stringify(a.store.page.nodes));
    storeC.components = JSON.parse(JSON.stringify(a.store.components));
    storeC.page.events = JSON.parse(JSON.stringify(a.store.page.events));
    storeC.page.variables = JSON.parse(JSON.stringify(a.store.page.variables));
    storeC.page.stateVars = JSON.parse(JSON.stringify(a.store.page.stateVars));
    const tC = hub.createClientTransport({ clientId: 'svC', userId: 'uC', username: '赵工' });
    await storeC.startCollab(SCENE_ID, tC);

    expect(storeC.page.nodes.some((n) => n.id === addedId)).toBe(true);

    // 3. A 撤销新建 wNew：即使 C 的 base1 已含 wNew，C 端也必须同步移除！
    a.store.undo();
    expect(a.store.page.nodes.some((n) => n.id === addedId)).toBe(false);
    expect(storeC.page.nodes.some((n) => n.id === addedId)).toBe(false);

    // 4. A 再次将 wA 拖到 wB 与 wC 之间 → [wB, wA, wC, wD]：A 与持有 base1 的 C 必须 100% 一致！
    a.store.reorderLayer('layer-ui', ['wB', 'wA', 'wC', 'wD']);
    expect(a.store.page.nodes.map((n) => n.id)).toEqual(['wB', 'wA', 'wC', 'wD']);
    expect(storeC.page.nodes.map((n) => n.id)).toEqual(['wB', 'wA', 'wC', 'wD']);

    a.store.stopCollab();
    storeC.stopCollab();
  });

  it('CR 回归 #4/#5/#7/#8/#11/#12：运行时权限回收回滚、共用图层不误删、混合撤销不越序、3D 数组排序与原型防护', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'mA', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'mB', userId: 'uB', username: '李工' });

    // 移除初始 DOM 图层测试共用图层创建与撤销
    a.store.engineConfig.layers = a.store.engineConfig.layers.filter((l) => l.engine !== 'DOM');
    b.store.engineConfig.layers = b.store.engineConfig.layers.filter((l) => l.engine !== 'DOM');
    a.store.page.nodes = [];
    b.store.page.nodes = [];
    // 非默认 3D sortOrder 基线测试（c1.sortOrder=1, c2.sortOrder=0 → 真实顺序应为 c2 在前）
    a.store.components[0].sortOrder = 1;
    a.store.components[1].sortOrder = 0;
    b.store.components[0].sortOrder = 1;
    b.store.components[1].sortOrder = 0;

    await a.store.startCollab(SCENE_ID, a.transport);
    await b.store.startCollab(SCENE_ID, b.transport);

    // 1. CR #5：A 首个 addWidget 自动创建 layer-ui，B 再 addWidget 共用 layer-ui；A 撤销不得删掉 layer-ui
    a.store.addWidget('TEXT', { x: 10, y: 10 });
    const wAId = a.store.selectedIds[0];
    b.store.addWidget('TEXT', { x: 40, y: 40 });
    const wBId = b.store.selectedIds[0];
    a.store.undo();
    expect(b.store.layers.some((l) => l.engine === 'DOM')).toBe(true);
    expect(b.store.page.nodes.map((n) => n.id)).toEqual([wBId]);
    expect(a.store.page.nodes.map((n) => n.id)).toEqual([wBId]);
    expect(wAId).not.toBe(wBId);

    // 2. CR #8：基线 sortOrder 尊重（c2 在 c1 前）+ reorderLayer 本地与远端 components 数组均重排
    b.store.reorderLayer('layer-model', ['c1', 'c2']);
    expect(b.store.components.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(a.store.components.map((c) => c.id)).toEqual(['c1', 'c2']);

    // 3. CR #11 & #12：stateVars 过滤原型污染键；重命名本地原位替换与远端顺序一致
    a.store.upsertStateVar({ key: '__proto__', type: 'string', defaultValue: 'evil' });
    expect(Object.prototype.hasOwnProperty.call(a.store.page.stateVars ?? {}, '__proto__')).toBe(
      false,
    );
    a.store.upsertStateVar(
      { key: 'themeRenamed', label: '主题', type: 'string', defaultValue: 'light' },
      'themeMode',
    );
    expect(a.store.page.variables?.map((v) => v.key)).toEqual(['themeRenamed', 'alarmThreshold']);
    expect(b.store.page.variables?.map((v) => v.key)).toEqual(['themeRenamed', 'alarmThreshold']);

    // 4. CR #7：500ms 窗口折叠连续 collab 编辑后，混合撤销（collab + history）严格按真实顺序不越序
    a.store.addWidget('TEXT', { x: 80, y: 80 });
    const wMixId = a.store.selectedIds[0];
    a.store.setGlobeEnabled(false); // history 第 1 步
    a.store.updateNode(wMixId, { name: '改名1' }, 'rename-mix');
    a.store.updateNode(wMixId, { name: '改名2' }, 'rename-mix'); // 与上一步合并为单条 collab 撤销项

    a.store.undo(); // 应撤销改名，wMixId 仍存活且地球仍关闭
    expect(a.store.page.nodes.some((n) => n.id === wMixId)).toBe(true);
    expect(a.store.globeEnabled).toBe(false);
    a.store.undo(); // 应撤销 history，恢复地球开启（绝不能越序先删 wMixId）
    expect(a.store.page.nodes.some((n) => n.id === wMixId)).toBe(true);
    expect(a.store.globeEnabled).toBe(true);

    // 5. CR #4：运行时权限回收（READ_ONLY）自动回滚本地未授权修改并清零 dirty，且禁止保存/撤销
    hub.setClientCanEdit('mA', false);
    a.store.removeNodes([wMixId]); // 服务端拒绝并返回 READ_ONLY，客户端自动重建并拉取权威同步
    expect(a.store.collabCanEdit).toBe(false);
    expect(a.store.dirty).toBe(false);
    expect(a.store.canUndo).toBe(false);
    expect(a.store.page.nodes.some((n) => n.id === wMixId)).toBe(true);
    expect(await a.store.save()).toBe(false);

    a.store.stopCollab();
    b.store.stopCollab();
  });

  it('CR2 回归 #2/#3/#4/#6/#7：params 原始值→对象切换、duplicateNode 保存漂移、历史 stateVars 撤销、混合 redo 清空与自定义 zIndex 保护', async () => {
    const hub = new MockCollabHub();
    const a = createEditorClient(hub, { clientId: 'r2A', userId: 'uA', username: '张工' });
    const b = createEditorClient(hub, { clientId: 'r2B', userId: 'uB', username: '李工' });

    // 设置自定义 zIndex（wA=1, wD=99）与仅存在于 page.stateVars 的历史变量 legacyFlag
    a.store.page.nodes[0].rect.zIndex = 1;
    a.store.page.nodes[3].rect.zIndex = 99;
    b.store.page.nodes[0].rect.zIndex = 1;
    b.store.page.nodes[3].rect.zIndex = 99;
    a.store.page.stateVars = { ...a.store.page.stateVars, legacyFlag: 'v1' };
    b.store.page.stateVars = { ...b.store.page.stateVars, legacyFlag: 'v1' };

    await a.store.startCollab(SCENE_ID, a.transport, { captureTimeoutMs: 0 });
    await b.store.startCollab(SCENE_ID, b.transport, { captureTimeoutMs: 0 });

    // 1. CR2 #7：新增 2D 组件不覆写同层历史节点的自定义 rect.zIndex（wD 保持 99）
    a.store.addWidget('TEXT', { x: 30, y: 30 });
    expect(b.store.page.nodes.find((n) => n.id === 'wD')?.rect.zIndex).toBe(99);
    a.store.undo();

    // 2. CR2 #2：eventActions.params 从原始值切换为对象（'none' -> { Authorization: 'Bearer x' }）不得丢失
    a.store.updateEventAction('ev-base-1', 'act-base-1', { params: { headers: 'none' } });
    expect(b.store.page.events[0].actions[0].params?.headers).toBe('none');
    a.store.updateEventAction('ev-base-1', 'act-base-1', {
      params: { headers: { Authorization: 'Bearer x' } },
    });
    expect(b.store.page.events[0].actions[0].params?.headers).toEqual({
      Authorization: 'Bearer x',
    });

    // 3. CR2 #4：仅存在于 page.stateVars 的历史变量 legacyFlag 编辑后撤销应还原为 'v1' 而非被删除
    a.store.setStateVarValue('legacyFlag', 'v2');
    expect(b.store.page.stateVars?.legacyFlag).toBe('v2');
    a.store.undo();
    expect(a.store.page.stateVars?.legacyFlag).toBe('v1');
    expect(b.store.page.stateVars?.legacyFlag).toBe('v1');

    // 重命名覆盖已有目标 key（themeMode -> alarmThreshold），撤销后两者均完整恢复
    a.store.upsertStateVar(
      { key: 'alarmThreshold', label: '覆盖后', type: 'number', defaultValue: 999 },
      'themeMode',
    );
    expect(b.store.page.stateVars?.themeMode).toBeUndefined();
    expect(b.store.page.stateVars?.alarmThreshold).toBe(999);
    a.store.undo();
    expect(b.store.page.stateVars?.themeMode).toBe('dark');
    expect(b.store.page.stateVars?.alarmThreshold).toBe(80);

    // 4. CR2 #6：混合历史栈一侧撤销后执行另一侧新操作，立即清空废弃 redo 栈
    a.store.addWidget('TEXT', { x: 15, y: 15 });
    a.store.undo();
    expect(a.store.canRedo).toBe(true);
    a.store.setGlobeEnabled(false); // 在 history 侧开启新分支
    expect(a.store.canRedo).toBe(false);
    a.store.undo(); // 恢复地球开启

    // 5. CR2 #3：未执行过 reorderLayer 时删除顶部节点 wA 并模拟保存，新成员 C 拿到下标漂移的 base1 后复制 wB 仍一致
    a.store.removeNodes(['wA']);
    const piniaC = createPinia();
    setActivePinia(piniaC);
    const storeC = useEditorStore();
    storeC.sceneId = SCENE_ID;
    storeC.engineConfig.layers = JSON.parse(JSON.stringify(a.store.engineConfig.layers));
    storeC.page.nodes = JSON.parse(JSON.stringify(a.store.page.nodes));
    storeC.components = JSON.parse(JSON.stringify(a.store.components));
    storeC.page.events = JSON.parse(JSON.stringify(a.store.page.events));
    storeC.page.variables = JSON.parse(JSON.stringify(a.store.page.variables));
    storeC.page.stateVars = JSON.parse(JSON.stringify(a.store.page.stateVars));
    const tC = hub.createClientTransport({ clientId: 'r2C', userId: 'uC', username: '赵工' });
    await storeC.startCollab(SCENE_ID, tC);

    a.store.duplicateNode('wB');
    const dupId = a.store.selectedIds[0];
    expect(a.store.page.nodes.map((n) => n.id)).toEqual(['wB', dupId, 'wC', 'wD']);
    expect(storeC.page.nodes.map((n) => n.id)).toEqual(['wB', dupId, 'wC', 'wD']);

    a.store.stopCollab();
    b.store.stopCollab();
    storeC.stopCollab();
  });

  it('CR2 回归 #5：多人在线版本回滚广播 collab:reset，在线成员立即清零 dirty 并停止旧会话', async () => {
    const hub = new MockCollabHub();
    const tA = hub.createClientTransport({ clientId: 'rbA', userId: 'uA', username: '张工' });
    const receivedResets: CollabResetPayload[] = [];
    const sA = new SceneCollabSession(
      SCENE_ID,
      {
        onApplyNodeEntries: () => {},
        onRemoteReset: (p) => receivedResets.push(p),
      },
      tA,
    );
    await sA.start();
    sA.applyLocalPatch('2D', 'wA', { name: '回滚前未保存修改' });

    hub.simulateServerRollback(SCENE_ID, 3);
    expect(receivedResets).toEqual([{ sceneId: SCENE_ID, reason: 'rollback', versionNo: 3 }]);
    sA.destroy();
  });
});
