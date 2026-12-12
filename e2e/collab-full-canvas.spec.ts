import { createServer, type Server as HttpServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { BizCode } from '../packages/shared-types/src/common/error-code';
import { DEFAULT_ENGINE_CONFIG } from '../packages/shared-types/src/dto/engine';
import type { PageSchema, WidgetNode } from '../packages/shared-types/src/dto/lowcode';
import {
  RealtimeClientEvent,
  RealtimeServerEvent,
  type CollabMember,
} from '../packages/shared-types/src/dto/realtime';

// 真实双标签页 Chromium + 真实 socket.io-client ↔ 真实本地 Socket.IO + Yjs 协同中继服务；
// 仅拦截 REST API 返回固定测试场景，不依赖本地数据库。
test.use({ storageState: { cookies: [], origins: [] } });

const SCENE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COLLAB_PORT = Number(process.env.E2E_COLLAB_PORT ?? '3921');

const backendRequire = createRequire(
  path.resolve(process.cwd(), 'apps/backend/widget-server/package.json'),
);
const { Server: SocketIOServer } = backendRequire('socket.io') as {
  Server: new (
    httpServer: HttpServer,
    opts?: Record<string, unknown>,
  ) => {
    on: (event: string, listener: (socket: SocketLike) => void) => void;
    to: (room: string) => { emit: (event: string, payload: unknown) => void };
    close: (cb?: () => void) => void;
  };
};
interface YDocLike {
  destroy: () => void;
}
const Y = backendRequire('yjs') as {
  Doc: new () => YDocLike;
  applyUpdate: (doc: YDocLike, update: Uint8Array, origin?: unknown) => void;
  encodeStateAsUpdate: (doc: YDocLike) => Uint8Array;
};

interface SocketLike {
  id: string;
  handshake: { auth?: { token?: string } };
  join: (room: string) => Promise<void> | void;
  leave: (room: string) => Promise<void> | void;
  emit: (event: string, payload: unknown) => void;
  to: (room: string) => { emit: (event: string, payload: unknown) => void };
  on: (event: string, listener: (...args: any[]) => void) => void;
}

interface CollabRelay {
  close: () => Promise<void>;
}

/** 启动与 CollabService / RealtimeGateway 协议一致的轻量真实 Socket.IO + Yjs 中继服务 */
async function startCollabRelay(port: number): Promise<CollabRelay> {
  const httpServer = createServer();
  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: { origin: '*' },
  });

  const doc = new Y.Doc();
  let version = 0;
  const members = new Map<string, CollabMember>();
  const colors = ['#00eaff', '#51cf66', '#ffcc00', '#ff6b6b'];

  const listMembers = (): CollabMember[] => [...members.values()];

  io.on('connection', (socket: SocketLike) => {
    const rawToken = String(socket.handshake.auth?.token ?? 'user-a');
    const isViewer = rawToken.includes('viewer');
    const username = rawToken.includes('user-b') ? '李工' : isViewer ? '访客' : '张工';
    const userId = rawToken;
    const color = colors[members.size % colors.length];

    socket.on(RealtimeClientEvent.COLLAB_JOIN, async (payload: { sceneId?: string }) => {
      const sceneId = payload?.sceneId ?? '';
      if (sceneId !== SCENE_ID) return;
      const roomKey = `collab:${sceneId}`;
      await socket.join(roomKey);
      members.set(socket.id, {
        clientId: socket.id,
        userId,
        username,
        color,
        canEdit: !isViewer,
        selectedNodeId: null,
      });
      const state = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
      socket.emit(RealtimeServerEvent.COLLAB_SYNC, {
        sceneId,
        state,
        canEdit: !isViewer,
        members: listMembers(),
        version,
      });
      socket.to(roomKey).emit(RealtimeServerEvent.COLLAB_MEMBERS, {
        sceneId,
        members: listMembers(),
      });
    });

    socket.on(
      RealtimeClientEvent.COLLAB_UPDATE,
      (payload: { sceneId?: string; update?: string }) => {
        const sceneId = payload?.sceneId ?? '';
        const member = members.get(socket.id);
        if (!member || sceneId !== SCENE_ID) return;
        if (!member.canEdit) {
          socket.emit(RealtimeServerEvent.COLLAB_ERROR, {
            sceneId,
            code: 'READ_ONLY',
            message: '当前账号仅有只读权限，无法修改协同场景',
          });
          return;
        }
        const buf = Buffer.from(payload.update ?? '', 'base64');
        if (buf.byteLength === 0) return;
        Y.applyUpdate(doc, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), socket.id);
        version += 1;
        socket.to(`collab:${sceneId}`).emit(RealtimeServerEvent.COLLAB_UPDATE, {
          sceneId,
          update: payload.update,
          senderClientId: socket.id,
          senderUserId: member.userId,
        });
      },
    );

    socket.on(
      RealtimeClientEvent.COLLAB_AWARENESS,
      (payload: { sceneId?: string; selectedNodeId?: string | null }) => {
        const member = members.get(socket.id);
        if (!member || payload?.sceneId !== SCENE_ID) return;
        member.selectedNodeId = payload.selectedNodeId ?? null;
        io.to(`collab:${SCENE_ID}`).emit(RealtimeServerEvent.COLLAB_MEMBERS, {
          sceneId: SCENE_ID,
          members: listMembers(),
        });
      },
    );

    const handleLeave = (): void => {
      if (!members.delete(socket.id)) return;
      io.to(`collab:${SCENE_ID}`).emit(RealtimeServerEvent.COLLAB_MEMBERS, {
        sceneId: SCENE_ID,
        members: listMembers(),
      });
    };

    socket.on(RealtimeClientEvent.COLLAB_LEAVE, handleLeave);
    socket.on('disconnect', handleLeave);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', () => resolve());
  });

  return {
    close: async () => {
      doc.destroy();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function makeFixtureNodes(): WidgetNode[] {
  return [
    {
      id: 'card-a',
      name: '标题卡片',
      type: 'TEXT',
      layerId: 'layer-ui',
      rect: { x: 80, y: 60, width: 420, height: 64, zIndex: 1 },
      props: { text: '当前专题：{{ activePage }}' },
      visible: true,
      locked: false,
    },
    {
      id: 'nav-a',
      name: '底部导航',
      type: 'NAV_TABS',
      layerId: 'layer-ui',
      rect: { x: 80, y: 180, width: 520, height: 48, zIndex: 2 },
      props: { tabs: ['综合总览', '环保监管'], activeTab: '综合总览' },
      visible: true,
      locked: false,
    },
  ];
}

async function openEditorSession(
  browser: Browser,
  userToken: string,
  username: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();

  await page.addInitScript(
    ({ token, name, socketOrigin }) => {
      if (window.self !== window.top) return;
      (window as unknown as { __DT_SOCKET_ORIGIN__?: string }).__DT_SOCKET_ORIGIN__ = socketOrigin;
      localStorage.setItem('dt_access_token', token);
      localStorage.setItem('dt_token_expires_at', String(Date.now() + 3600_000));
      localStorage.setItem(
        'dt_profile',
        JSON.stringify({
          username: name,
          roles: ['SUPER_ADMIN'],
          permissions: ['scene:view', 'scene:edit', 'component:view'],
        }),
      );
    },
    { token: userToken, name: username, socketOrigin: `http://127.0.0.1:${COLLAB_PORT}` },
  );

  const config = structuredClone(DEFAULT_ENGINE_CONFIG);
  config.cesium.enabled = false;
  config.threejs.enabled = false;

  const layout: PageSchema = {
    version: '1.0.0',
    nodes: makeFixtureNodes(),
    events: [],
    variables: [],
    stateVars: {},
  };

  const scene = {
    id: SCENE_ID,
    sceneId: SCENE_ID,
    name: '阶段6.4完整画布协同验收',
    config,
    components: [],
    layout,
  };

  await page.route('**/api/v1/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    let data: unknown = { total: 0, dataList: [] };
    if (pathname.endsWith(`/scenes/${SCENE_ID}`)) {
      data = scene;
    }
    await route.fulfill({ json: { code: BizCode.SUCCESS, message: 'OK', data } });
  });

  await page.goto(`/scenes/${SCENE_ID}/edit`);
  await expect(page.locator('[data-id="card-a"]')).toBeVisible({ timeout: 15_000 });
  return { context, page };
}

test('双端 Chromium + 只读访客真实 Socket.IO：节点增删、图层显隐、stateVars、一键事件绑定与隔离本地撤销全闭环', async ({
  browser,
}) => {
  const relay = await startCollabRelay(COLLAB_PORT);
  let ctxA: BrowserContext | null = null;
  let ctxB: BrowserContext | null = null;
  let ctxViewer: BrowserContext | null = null;

  try {
    const sessA = await openEditorSession(browser, 'token-user-a', '张工');
    const sessB = await openEditorSession(browser, 'token-user-b', '李工');
    const sessV = await openEditorSession(browser, 'token-viewer', '访客');
    ctxA = sessA.context;
    ctxB = sessB.context;
    ctxViewer = sessV.context;
    const pageA = sessA.page;
    const pageB = sessB.page;
    const pageV = sessV.page;

    // 1. 三端建立真实 Socket.IO Yjs 协同连接：编辑端显示 3 人在线，只读端显示「协同只读」且保存/发布禁用
    await expect(pageA.getByText('协同中 (3)')).toBeVisible({ timeout: 15_000 });
    await expect(pageB.getByText('协同中 (3)')).toBeVisible({ timeout: 15_000 });
    await expect(pageV.getByText('协同只读')).toBeVisible({ timeout: 15_000 });
    await expect(pageV.getByRole('button', { name: '保存' })).toBeDisabled();
    await expect(pageV.getByRole('button', { name: '发布' })).toBeDisabled();

    // 只读访客尝试删除节点必须被拦截，三端均不受影响
    await pageV.locator('.node-hit[data-id="card-a"]').click();
    await pageV.keyboard.press('Delete');
    await expect(pageV.locator('.node-hit[data-id="card-a"]')).toBeVisible();
    await expect(pageA.locator('.node-hit[data-id="card-a"]')).toBeVisible();

    // 2. A 从组件库双击新增 2D 组件 → B 与只读访客画布实时出现第 3 个组件
    await expect(pageB.locator('.node-hit[data-id]')).toHaveCount(2);
    await pageA.locator('.lib-item').first().dblclick();
    await expect(pageA.locator('.node-hit[data-id]')).toHaveCount(3);
    await expect(pageB.locator('.node-hit[data-id]')).toHaveCount(3);
    await expect(pageV.locator('.node-hit[data-id]')).toHaveCount(3);

    // 3. B 在右侧 StateVarsPanel 点击「多页预设」新增全局变量 activePage → A、B、只读访客画布同步渲染插值
    const svPanelB = pageB.getByTestId('state-vars-panel');
    await expect(svPanelB).toBeVisible();
    await svPanelB.getByRole('button', { name: '多页预设' }).click();

    await expect(pageA.locator('[data-id="card-a"] .dt-text')).toHaveText('当前专题：综合总览');
    await expect(pageB.locator('[data-id="card-a"] .dt-text')).toHaveText('当前专题：综合总览');
    await expect(pageV.locator('[data-id="card-a"] .dt-text')).toHaveText('当前专题：综合总览');

    // 4. A 选中导航标签 nav-a，切到事件 Tab 执行「一键绑定」→ B 选中 nav-a 后事件面板实时出现绑定
    await pageA.locator('[data-id="nav-a"]').click();
    await pageA.getByText('事件', { exact: true }).click();
    await pageA.getByRole('button', { name: /一键绑定：切换标签写入 activePage/ }).click();

    await pageB.locator('[data-id="nav-a"]').click();
    await pageB.getByText('事件', { exact: true }).click();
    await expect(pageB.locator('.ep-binding')).toHaveCount(1);

    // 5. A 点击撤销按钮：仅撤销 A 的一键绑定，绝不误撤 B 创建的全局变量 activePage
    await pageA.getByRole('button', { name: '撤销' }).click();
    await expect(pageA.locator('.ep-binding')).toHaveCount(0);
    await expect(pageB.locator('.ep-binding')).toHaveCount(0);
    await expect(pageA.locator('[data-id="card-a"] .dt-text')).toHaveText('当前专题：综合总览');
    await expect(pageB.locator('[data-id="card-a"] .dt-text')).toHaveText('当前专题：综合总览');

    // 6. A 切到左侧「图层」面板隐藏「大屏面板」图层 → B 画布 2D 节点同步隐藏，A 撤销后双端恢复可见
    await pageA.locator('.editor-left').getByRole('button', { name: '图层' }).click();
    await pageB.locator('.editor-left').getByRole('button', { name: '图层' }).click();
    const domLayerToggleA = pageA
      .locator('.group-head', { hasText: '大屏面板' })
      .locator('.group-eye');
    await domLayerToggleA.click();
    await expect(pageB.locator('.node-hit[data-id="card-a"]')).toHaveCount(0);

    await pageA.getByRole('button', { name: '撤销' }).click();
    await expect(pageA.locator('.node-hit[data-id="card-a"]')).toBeVisible();
    await expect(pageB.locator('.node-hit[data-id="card-a"]')).toBeVisible();

    // 7. A 选中 card-a 按 Delete 删除 → B 与只读访客画布立即移除；A 撤销 → 三端精准复活 card-a
    await pageA.locator('.node-hit[data-id="card-a"]').click();
    await pageA.keyboard.press('Delete');
    await expect(pageA.locator('.node-hit[data-id="card-a"]')).toHaveCount(0);
    await expect(pageB.locator('.node-hit[data-id="card-a"]')).toHaveCount(0);
    await expect(pageV.locator('.node-hit[data-id="card-a"]')).toHaveCount(0);

    await pageA.getByRole('button', { name: '撤销' }).click();
    await expect(pageA.locator('.node-hit[data-id="card-a"]')).toBeVisible();
    await expect(pageB.locator('.node-hit[data-id="card-a"]')).toBeVisible();
    await expect(pageV.locator('.node-hit[data-id="card-a"]')).toBeVisible();
    await expect(pageB.locator('.node-hit[data-id="card-a"] .dt-text')).toHaveText(
      '当前专题：综合总览',
    );
  } finally {
    await ctxA?.close();
    await ctxB?.close();
    await ctxViewer?.close();
    await relay.close();
  }
});
