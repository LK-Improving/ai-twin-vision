import { describe, expect, it, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type {
  CollabErrorPayload,
  CollabMember,
  CollabMembersPayload,
  CollabSyncPayload,
  CollabUpdateServerPayload,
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
