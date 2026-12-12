import { expect, test, type Page } from '@playwright/test';
import { BizCode } from '../packages/shared-types/src/common/error-code';
import { DEFAULT_ENGINE_CONFIG } from '../packages/shared-types/src/dto/engine';
import type {
  EventBinding,
  PageSchema,
  WidgetNode,
} from '../packages/shared-types/src/dto/lowcode';

// 真实页面、渲染器、CodeMirror 6 与隔离 Worker；仅拦截 API 响应，不依赖本地数据库或账号。
test.use({ storageState: { cookies: [], origins: [] } });

interface FixtureOptions {
  nodes: WidgetNode[];
  events?: EventBinding[];
  stateVars?: Record<string, unknown>;
  enableThree?: boolean;
}

async function setupFixtures(page: Page, opts: FixtureOptions) {
  await page.addInitScript(() => {
    // 跳过 sandbox="allow-scripts" 隔离 iframe（无 allow-same-origin，禁止访问 localStorage）
    if (window.self !== window.top) return;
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

  const config = structuredClone(DEFAULT_ENGINE_CONFIG);
  config.cesium.enabled = false;
  config.threejs.enabled = Boolean(opts.enableThree);

  const layout: PageSchema = {
    version: '1.0.0',
    nodes: opts.nodes,
    events: opts.events ?? [],
    variables: [],
    stateVars: opts.stateVars ?? {},
  };

  const scene = {
    id: 'p3-scene',
    sceneId: 'p3-scene',
    name: 'P3 联动与沙箱验收',
    config,
    components: [],
    layout,
  };

  await page.route('**/socket.io/**', (route) => route.fulfill({ status: 503 }));
  await page.route('**/api/v1/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const method = route.request().method();
    let data: unknown = { total: 0, dataList: [] };
    if (pathname.endsWith('/scenes/p3-scene')) {
      if (method === 'PUT') {
        const body = route.request().postDataJSON();
        if (body?.layout) Object.assign(layout, body.layout);
      }
      data = scene;
    }
    await route.fulfill({ json: { code: BizCode.SUCCESS, message: 'OK', data } });
  });

  return { layout };
}

test('stateVars 可视化配置 + NavTabs 多页条件显隐与脚本联动全闭环', async ({ page }) => {
  const nodes: WidgetNode[] = [
    {
      id: 'summary-title',
      name: '总览标题',
      type: 'TEXT',
      layerId: 'layer-ui',
      rect: { x: 100, y: 40, width: 520, height: 60 },
      props: { text: '专题：{{ activePage }} / 在线 {{ onlineCount }}' },
    },
    {
      id: 'env-only',
      name: '环保专题卡片',
      type: 'TEXT',
      layerId: 'layer-ui',
      rect: { x: 100, y: 140, width: 420, height: 80 },
      props: { text: '环保监测数据正常' },
      visibleExpr: "activePage === '环保监管'",
    },
    {
      id: 'script-zone',
      name: '脚本跟随卡片',
      type: 'TEXT',
      layerId: 'layer-ui',
      rect: { x: 100, y: 250, width: 420, height: 80 },
      props: { text: '待刷新' },
      dataBinding: {
        mode: 'script',
        script: "return { text: '脚本同步：' + String(ctx.vars.activePage ?? '') };",
        refreshInterval: 0,
      },
    },
    {
      id: 'bottom-nav',
      name: '底部导航',
      type: 'NAV_TABS',
      layerId: 'layer-ui',
      rect: { x: 640, y: 980, width: 560, height: 48 },
      props: {
        tabs: ['综合总览', '环保监管', '安全生产'],
        activeTab: '{{ activePage }}',
      },
    },
  ];

  await setupFixtures(page, { nodes });
  await page.goto('/scenes/p3-scene/edit');

  // 1. 场景属性面板添加多页预设 activePage 与数字变量 onlineCount
  const svPanel = page.getByTestId('state-vars-panel');
  await expect(svPanel).toBeVisible();
  await svPanel.getByRole('button', { name: '多页预设' }).click();

  await svPanel.getByRole('button', { name: '新增' }).click();
  const addForm = page.getByTestId('state-var-add-form');
  await addForm.getByPlaceholder('变量名（如 activePage）').fill('onlineCount');
  await addForm.locator('select').selectOption('number');
  await addForm.getByPlaceholder('初始值').fill('42');
  await addForm.getByRole('button', { name: '确认添加' }).click();

  // 2. 编辑态实时联动：总览标题渲染插值，环保专题显示「条件隐藏」徽标
  await expect(page.locator('[data-id="summary-title"] .dt-text')).toHaveText(
    '专题：综合总览 / 在线 42',
  );
  await expect(page.locator('[data-id="env-only"] .dt-widget__cond-badge')).toHaveText('条件隐藏');

  // 3. 开启编辑画布实时执行脚本，验证 StateVarsPanel 修改 activePage 时脚本组件与条件显隐均立即联动
  await page.locator('[data-id="script-zone"]').click();
  await page.getByText('数据', { exact: true }).click();
  await page.locator('.data-panel').getByRole('switch').click();
  await expect(page.locator('[data-id="script-zone"] .dt-text')).toHaveText('脚本同步：综合总览');

  // 取消选中回到场景属性，修改 activePage 为 环保监管，验证画布脚本与条件显隐同步响应
  await page.keyboard.press('Escape');
  await page.getByText('属性', { exact: true }).click();
  const activePageInput = svPanel.locator('[data-var-key="activePage"] input');
  await activePageInput.fill('环保监管');
  await expect(page.locator('[data-id="env-only"] .dt-widget__cond-badge')).toHaveCount(0);
  await expect(page.locator('[data-id="script-zone"] .dt-text')).toHaveText('脚本同步：环保监管');
  await activePageInput.fill('综合总览');
  await expect(page.locator('[data-id="env-only"] .dt-widget__cond-badge')).toHaveText('条件隐藏');
  await expect(page.locator('[data-id="script-zone"] .dt-text')).toHaveText('脚本同步：综合总览');

  // 4. 选中底部导航，切到事件 Tab 一键绑定 change -> SET_VARIABLE(activePage = {{ data.tab }})
  await page.locator('[data-id="bottom-nav"]').click();
  await page.getByText('事件', { exact: true }).click();
  await page.getByRole('button', { name: /一键绑定：切换标签写入 activePage/ }).click();

  // 5. 保存场景并确认请求体携带 stateVars、visibleExpr 与 change 绑定
  const saveReq = page.waitForRequest(
    (req) => req.method() === 'PUT' && req.url().endsWith('/scenes/p3-scene'),
  );
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const savedLayout = (await saveReq).postDataJSON().layout as PageSchema;
  expect(savedLayout.stateVars).toMatchObject({ activePage: '综合总览', onlineCount: 42 });
  expect(savedLayout.events.some((e) => e.sourceId === 'bottom-nav' && e.event === 'change')).toBe(
    true,
  );

  // 6. 进入预览页验证运行态多页切换与脚本联动
  await page.goto('/preview/p3-scene');
  await expect(page.locator('[data-node-id="summary-title"] .dt-text')).toHaveText(
    '专题：综合总览 / 在线 42',
  );
  await expect(page.locator('[data-node-id="script-zone"] .dt-text')).toHaveText(
    '脚本同步：综合总览',
  );
  await expect(page.locator('[data-node-id="env-only"] .dt-widget')).toBeHidden();

  // 点击「环保监管」标签，验证多页显隐、插值与脚本同步更新
  await page
    .locator('[data-node-id="bottom-nav"] button.dt-nav-tabs__item', { hasText: '环保监管' })
    .click();
  await expect(page.locator('[data-node-id="summary-title"] .dt-text')).toHaveText(
    '专题：环保监管 / 在线 42',
  );
  await expect(page.locator('[data-node-id="env-only"] .dt-widget')).toBeVisible();
  await expect(page.locator('[data-node-id="script-zone"] .dt-text')).toHaveText(
    '脚本同步：环保监管',
  );
});

test('DataBindingPanel 使用 CodeMirror 6 编辑转换脚本与全局变量 JS 脚本并试跑', async ({
  page,
}) => {
  await setupFixtures(page, {
    stateVars: { activeZone: '研发北区' },
    nodes: [
      {
        id: 'card-1',
        name: '指标文本',
        type: 'TEXT',
        layerId: 'layer-ui',
        rect: { x: 120, y: 120, width: 320, height: 80 },
        props: { text: '默认' },
        dataBinding: { mode: 'static', staticData: { score: 10 } },
      },
    ],
  });

  await page.goto('/scenes/p3-scene/edit');
  await page.locator('[data-id="card-1"]').click();
  await page.getByText('数据', { exact: true }).click();
  const panel = page.locator('.data-panel');

  // 静态模式下：转换脚本使用 CodeMirror 6
  const transformEditor = panel.locator('[data-testid="transform-script-editor"] .cm-content');
  await expect(transformEditor).toBeVisible();
  await transformEditor.click();
  await page.keyboard.insertText('return { text: "得分：" + (data.score * 2) };');
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.locator('textarea[readonly]')).toHaveValue(/得分：20/);

  // 切到 JS 脚本模式：点击「全局变量」模板并试跑，ctx.vars 读取真实 stateVars
  await panel.getByRole('combobox').selectOption('script');
  const scriptEditor = panel.locator('[data-testid="data-script-editor"] .cm-content');
  await expect(scriptEditor).toBeVisible();
  await panel.getByRole('button', { name: '全局变量' }).click();
  await expect(scriptEditor).toContainText('ctx.vars.activeZone');
  await panel.getByRole('button', { name: '预览数据' }).click();
  await expect(panel.locator('textarea[readonly]')).toHaveValue(/研发北区/);
});

test('三维引擎开启下 Worker 预热池保障周期脚本零误超时，死循环仍按 1000ms 隔离', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await setupFixtures(page, {
    enableThree: true,
    nodes: [
      {
        id: 'counter',
        name: '高频计数器',
        type: 'METRIC_CARD',
        layerId: 'layer-ui',
        rect: { x: 80, y: 80, width: 260, height: 120 },
        props: { title: 'tick' },
        dataBinding: {
          mode: 'script',
          script: 'return { value: (ctx.prev?.value ?? 0) + 1 };',
          refreshInterval: 250,
        },
      },
      {
        id: 'loop',
        name: '死循环脚本',
        type: 'TEXT',
        layerId: 'layer-ui',
        rect: { x: 80, y: 240, width: 260, height: 80 },
        props: { text: '待测' },
        dataBinding: {
          mode: 'script',
          script: 'while (true) {}',
          refreshInterval: 0,
        },
      },
    ],
  });

  await page.goto('/preview/p3-scene');
  const counterVal = page.locator('[data-node-id="counter"] .dt-metric__value');
  await expect(counterVal).toHaveText(/^[1-9]\d*$/, { timeout: 10000 });
  const firstVal = Number(await counterVal.innerText());
  await expect
    .poll(async () => Number(await counterVal.innerText()), { timeout: 6000 })
    .toBeGreaterThan(firstVal);

  // 死循环仍被精准拦截并展示 1000ms 超时角标，不影响计数节点继续刷新
  await expect(page.locator('[data-node-id="loop"] .dt-widget__script-error')).toHaveAttribute(
    'title',
    /脚本执行超时.*1000ms/,
    { timeout: 10000 },
  );
  expect(pageErrors).toEqual([]);
});
