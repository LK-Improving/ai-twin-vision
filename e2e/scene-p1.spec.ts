import { createServer, type Server as HttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { BizCode } from '../packages/shared-types/src/common/error-code';
import { DEFAULT_ENGINE_CONFIG } from '../packages/shared-types/src/dto/engine';
import type { DataBinding, WidgetNode } from '../packages/shared-types/src/dto/lowcode';

// 真实页面、渲染器和 Worker；仅模拟 API 响应，不依赖本地账号或数据库。
test.use({ storageState: { cookies: [], origins: [] } });
const config = structuredClone(DEFAULT_ENGINE_CONFIG);
config.cesium.enabled = false;
config.threejs.enabled = false;

function node(id: string, index: number, binding?: DataBinding, type = 'TEXT'): WidgetNode {
  return {
    id,
    name: id,
    type,
    layerId: 'layer-ui',
    rect: { x: 240, y: 100 + index * 150, width: 480, height: 120 },
    props: { text: '默认文本' },
    dataBinding: binding,
  };
}

async function fixtures(page: Page, nodes: WidgetNode[], signedIn = true) {
  if (signedIn) {
    await page.addInitScript(() => {
      localStorage.setItem('dt_access_token', 'playwright-fixture');
      localStorage.setItem(
        'dt_profile',
        JSON.stringify({
          username: 'tester',
          roles: ['SUPER_ADMIN'],
          permissions: ['scene:edit', 'component:view'],
        }),
      );
    });
  }
  const layout = { version: '1.0.0', nodes, events: [] };
  const scene = {
    id: 'p1-scene',
    sceneId: 'p1-scene',
    name: 'P1 验证',
    config,
    components: [],
    layout,
  };
  const widget = {
    id: 'text-definition',
    name: '入库文本',
    componentType: 'TEXT',
    category: 'UI',
    isPublic: true,
  };
  await page.route('**/socket.io/**', (route) => route.fulfill({ status: 503 }));
  await page.route('**/api/v1/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const method = route.request().method();
    let data: unknown = { total: 0, dataList: [] };
    if (pathname.endsWith('/public/screens/p1-fixture') || pathname.endsWith('/scenes/p1-scene'))
      data = scene;
    if (pathname.endsWith('/components')) data = { total: 1, dataList: [widget] };
    if (pathname.endsWith('/components/text-definition'))
      data = { ...widget, configSchema: { props: [{ key: 'text', default: '原始预览' }] } };
    if (pathname.endsWith('/scenes/p1-scene') && method === 'PUT')
      Object.assign(layout, route.request().postDataJSON().layout);
    await route.fulfill({ json: { code: BizCode.SUCCESS, message: 'OK', data } });
  });
}

test('编辑器试跑时钟、切实时并保存到预览页', async ({ page }) => {
  await fixtures(page, [node('clock', 0)]);
  await page.goto('/scenes/p1-scene/edit');
  await page.locator('[data-id="clock"]').click();
  await page.getByText('数据', { exact: true }).click();
  const panel = page.locator('.data-panel');
  await panel.getByRole('combobox').selectOption('script');
  await panel.getByRole('button', { name: '实时时钟' }).click();
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.locator('textarea[readonly]')).toHaveValue(
    /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/,
  );
  await panel.getByRole('switch').click();
  const rendered = page.locator('[data-id="clock"] .dt-text');
  await expect(rendered).toHaveText(/\d{2}:\d{2}:\d{2}/);
  const save = page.waitForRequest(
    (req) => req.method() === 'PUT' && req.url().endsWith('/scenes/p1-scene'),
  );
  await page.getByRole('button', { name: '保存', exact: true }).click();
  expect((await save).postDataJSON().layout.nodes[0].dataBinding).toMatchObject({
    mode: 'script',
    refreshInterval: 1000,
  });
  await page.goto('/preview/p1-scene');
  const clock = page.locator('[data-node-id="clock"] .dt-text');
  await expect(clock).toHaveText(/\d{2}:\d{2}:\d{2}/);
  await expect(clock).not.toHaveText(await clock.innerText());
});

test('切换数据源与脚本模式后，原字段映射仍可预览并保存', async ({ page }) => {
  await fixtures(page, [
    node(
      'mapped',
      0,
      {
        mode: 'static',
        staticData: { payload: { value: 66 } },
        fieldMap: { data: 'payload' },
      },
      'METRIC_CARD',
    ),
  ]);
  await page.goto('/scenes/p1-scene/edit');
  await page.locator('[data-id="mapped"]').click();
  await page.getByText('数据', { exact: true }).click();
  const panel = page.locator('.data-panel');
  const mode = panel.getByRole('combobox').first();
  await mode.selectOption('dataSource');
  await mode.selectOption('script');
  await panel.getByRole('button', { name: '实时时钟' }).click();
  await mode.selectOption('static');
  await expect(panel.getByPlaceholder('如 data.list')).toHaveValue('payload');
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.locator('textarea[readonly]')).toHaveValue(/"value": 66/);
  const save = page.waitForRequest(
    (req) => req.method() === 'PUT' && req.url().endsWith('/scenes/p1-scene'),
  );
  await page.getByRole('button', { name: '保存', exact: true }).click();
  expect((await save).postDataJSON().layout.nodes[0].dataBinding.fieldMap).toEqual({
    data: 'payload',
  });
});

test('IoT 设备属性可在数据面板试跑并由预览页轮询', async ({ page }) => {
  const deviceId = '218e3a86-66b1-4d14-9ebb-cf12dd99ba2a';
  const propertyCode = '电压 + A/B';
  await fixtures(page, [
    node(
      'iot',
      0,
      {
        mode: 'device',
        deviceId,
        propertyCode,
        fieldMap: { data: 'value' },
        refreshInterval: 200,
      },
      'METRIC_CARD',
    ),
  ]);
  const calls: URL[] = [];
  let value = 23;
  await page.route(`**/api/v1/devices/${deviceId}/properties/**`, (route) => {
    const url = new URL(route.request().url());
    calls.push(url);
    const correct =
      route.request().method() === 'GET' &&
      url.pathname.endsWith(`/devices/${deviceId}/properties/latest`) &&
      url.searchParams.get('propertyCode') === propertyCode;
    return route.fulfill(
      correct
        ? {
            json: {
              code: BizCode.SUCCESS,
              data: { propertyCode, value, timestamp: '2026-12-04T00:00:00Z' },
            },
          }
        : { status: 404, json: { code: 404, message: '设备属性路由不存在' } },
    );
  });
  await page.goto('/scenes/p1-scene/edit');
  await page.locator('[data-id="iot"]').click();
  await page.getByText('数据', { exact: true }).click();
  const panel = page.locator('.data-panel');
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.locator('textarea[readonly]')).toHaveValue(/"data": 23/);
  expect(calls).toHaveLength(1);
  await page.goto('/preview/p1-scene');
  const metric = page.locator('[data-node-id="iot"] .dt-metric__value');
  await expect(metric).toHaveText('23');
  const count = calls.length;
  value = 42;
  await expect(metric).toHaveText('42');
  expect(calls.length).toBeGreaterThan(count);
});

test('预览的 Socket.IO 遥测经真实 Worker 聚合，同一设备的两个组件共享统计', async ({ page }) => {
  const deviceId = 'fixture-device';
  const dataBinding: DataBinding = {
    mode: 'device',
    deviceId,
    propertyCode: 'temperature',
    fieldMap: { data: 'value' },
    refreshInterval: 0,
  };
  await fixtures(page, [
    node('iot-a', 0, dataBinding, 'METRIC_CARD'),
    node('iot-b', 1, dataBinding, 'METRIC_CARD'),
  ]);
  await page.route(`**/api/v1/devices/${deviceId}/properties/**`, (route) =>
    route.fulfill({
      json: { code: BizCode.SUCCESS, data: { propertyCode: 'temperature', value: 1 } },
    }),
  );
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.op === 'aggregate-telemetry') {
        this.addEventListener('message', function onResponse(event) {
          if (event.data.id !== message.id) return;
          Object.assign(window, { telemetryResult: event.data.aggregates });
          this.removeEventListener('message', onResponse);
        });
      }
      Reflect.apply(post, this, [message, transfer ?? []]);
    };
  });
  const requireBackend = createRequire(resolve('apps/backend/widget-server/package.json'));
  interface TelemetrySocket {
    once(event: string, listener: (payload: { deviceIds?: string[] }) => void): void;
    emit(event: string, payload: unknown): void;
  }
  const { Server } = requireBackend('socket.io') as {
    Server: new (http: HttpServer) => {
      on(event: 'connection', listener: (socket: TelemetrySocket) => void): void;
      close(callback: () => void): void;
    };
  };
  const http = createServer();
  const io = new Server(http);
  io.on('connection', (socket) => {
    socket.once('subscribe', (payload) => {
      if (!payload.deviceIds?.includes(deviceId)) return;
      socket.emit('telemetry', {
        deviceId,
        deviceCode: deviceId,
        tenantId: 'fixture',
        points: [10, 30].map((value, index) => ({
          propertyCode: 'temperature',
          value,
          timestamp: `2026-12-07T10:00:0${index}Z`,
        })),
      });
    });
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('未获取到本地遥测服务端口');
  try {
    await page.addInitScript((port) => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          const target = new URL(url, location.href);
          if (target.pathname === '/socket.io/') target.port = String(port);
          super(target, protocols);
        }
      };
    }, address.port);
    await page.goto('/preview/p1-scene');
    for (const id of ['iot-a', 'iot-b']) {
      await expect(page.locator(`[data-node-id="${id}"] .dt-metric__value`)).toHaveText('30');
    }
    await expect
      .poll(() =>
        page.evaluate(() => (window as Window & { telemetryResult?: unknown }).telemetryResult),
      )
      .toEqual([
        {
          deviceId,
          propertyCode: 'temperature',
          count: 2,
          last: 30,
          min: 10,
          max: 30,
          avg: 20,
          timestamp: '2026-12-07T10:00:01Z',
        },
      ]);
  } finally {
    await new Promise<void>((done) => io.close(done));
  }
});

test('公开大屏自动刷新，异常脚本不阻断其他节点', async ({ page }) => {
  await fixtures(
    page,
    [
      node(
        'clock',
        0,
        { mode: 'script', script: 'return { value: formatDate(ctx.now) };', refreshInterval: 1000 },
        'METRIC_CARD',
      ),
      node('invalid', 1, {
        mode: 'script',
        script: 'const count = 1;\n\nconst value = ;\nreturn count;',
      }),
      node('timeout', 2, { mode: 'script', script: 'while (true) {}' }),
      node('network', 3, { mode: 'script', script: "return fetch('/p1-should-not-send');" }),
    ],
    false,
  );
  const errors: string[] = [];
  const outbound: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('request', (request) => {
    if (request.url().endsWith('/p1-should-not-send')) outbound.push(request.url());
  });
  await page.goto('/screen/p1-fixture');
  const clock = page.locator('[data-node-id="clock"] .dt-metric__value');
  await expect(clock).toHaveText(/\d{2}:\d{2}:\d{2}/);
  await expect(page.locator('[data-node-id="invalid"] .dt-widget__script-error')).toHaveAttribute(
    'title',
    /第 3 行：SyntaxError/,
  );
  await expect(page.locator('[data-node-id="timeout"] .dt-widget__script-error')).toHaveAttribute(
    'title',
    /超时.*1000ms/,
  );
  await expect(page.locator('[data-node-id="network"] .dt-widget__script-error')).toHaveAttribute(
    'title',
    /禁止直连网络/,
  );
  await expect(clock).not.toHaveText(await clock.innerText());
  expect(outbound).toEqual([]);
  expect(errors).toEqual([]);
});

test('数据面板报告语法错误的源码行号，修正后可重新试跑', async ({ page }) => {
  await fixtures(page, [
    node('script', 0, { mode: 'script', script: 'const value = 1;\nreturn ; )' }),
  ]);
  await page.goto('/scenes/p1-scene/edit');
  await page.locator('[data-id="script"]').click();
  await page.getByText('数据', { exact: true }).click();
  const panel = page.locator('.data-panel');
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.getByRole('alert')).toHaveText(/第 2 行：SyntaxError/);
  const editor = panel.locator('[data-testid="data-script-editor"] .cm-content');
  await editor.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText(
    'const value = await Promise.resolve(7);\nreturn { text: value };',
  );
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel.locator('textarea[readonly]')).toHaveValue(/"text": 7/);
});

test('告警列表实时预览优先自定义条目，显式空数组不显示样例', async ({ page }) => {
  await fixtures(page, []);
  await page.route('**/api/v1/components/text-definition', (route) =>
    route.fulfill({
      json: {
        code: BizCode.SUCCESS,
        data: {
          name: '告警列表',
          componentType: 'ALERT_LIST',
          category: 'UI',
          isPublic: true,
          configSchema: {},
        },
      },
    }),
  );
  await page.goto('/components');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const items = page.locator('.dialog-preview .dt-alert-list__name');
  const schema = page.locator('.form-stack textarea').last();
  await expect(items.first()).toHaveText('设备温度异常');
  await schema.fill(
    JSON.stringify({ props: [{ key: 'items', default: [{ level: 'red', name: '配置告警' }] }] }),
  );
  await expect(items).toHaveText(['配置告警']);
  await schema.fill(JSON.stringify({ props: [{ key: 'items', default: [] }] }));
  await expect(items).toHaveCount(0);
  await schema.fill('{}');
  await expect(items.first()).toHaveText('设备温度异常');
});

test('组件库卡片、编辑配置与侧栏悬浮都使用真实渲染', async ({ page }) => {
  await fixtures(page, [node('clock', 0)]);
  await page.goto('/components');
  await expect(page.locator('.card .dt-text')).toHaveText('文本内容');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.locator('.dialog-preview .dt-text')).toHaveText('原始预览');
  await page
    .locator('.form-stack textarea')
    .last()
    .fill('{"props":[{"key":"text","default":"实时改动"}]}');
  await expect(page.locator('.dialog-preview .dt-text')).toHaveText('实时改动');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '内置二维组件' }).click();
  await expect(page.locator('.card')).toHaveCount(17);
  const chart = page.locator('.card').filter({ hasText: 'CHART_LINE' });
  await chart.scrollIntoViewIfNeeded();
  await expect(chart.locator('canvas')).toBeVisible();
  const poi = page.locator('.card').filter({ hasText: 'POI_MARKER' });
  await poi.scrollIntoViewIfNeeded();
  await expect(chart.locator('canvas')).toHaveCount(0);
  await page.goto('/scenes/p1-scene/edit');
  await page.getByText('组件库', { exact: true }).click();
  await page.getByRole('button', { name: '文本，回车添加' }).hover();
  await expect(page.locator('.widget-hover .dt-text')).toHaveText('文本内容');
  await page.mouse.move(0, 0);
  await expect(page.locator('.widget-hover')).toHaveCount(0);
});
