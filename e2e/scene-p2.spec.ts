import { expect, test } from '@playwright/test';
import './diagnostics';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WidgetNodeLike {
  id: string;
  type: string;
  name?: string;
  layerId?: string;
  rect: Rect;
  props?: Record<string, unknown>;
  children?: WidgetNodeLike[];
}

interface SceneDetailLike {
  id: string;
  name: string;
  layout?: {
    canvas?: { width: number; height: number; background?: string };
    nodes?: WidgetNodeLike[];
    stateVars?: Record<string, unknown>;
    events?: Array<{
      id: string;
      sourceNodeId: string;
      trigger: string;
      actions: Array<{ type: string; params: Record<string, unknown> }>;
    }>;
  };
  components?: Array<{
    id: string;
    componentId?: string;
    type?: string;
    name?: string;
    componentConfig?: Record<string, unknown>;
    props?: Record<string, unknown>;
  }>;
}

function overlapArea(a: Rect, b: Rect): number {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return x * y;
}

/** 与设计文档 §4.5 一致的中央 3D 安全留白区（1920×1080 基准） */
const CENTER_3D_SAFE_ZONE: Rect = { x: 460, y: 112, width: 1000, height: 856 };

test.use({ viewport: { width: 1440, height: 1000 } });

test.describe('场景生成与编辑器体验重构 · P2 联调验收', () => {
  const createdSceneIds: string[] = [];

  test.afterAll(async ({ request }) => {
    // 尝试通过真实接口软删除本轮验收创建的场景，保持数据库干净
    // storageState 的 token 在浏览器 localStorage 中，这里仅作为兜底；主清理在用例内通过 page.evaluate 完成
    void request;
  });

  test('P2-9/10/11：AI 五区骨架防重叠与预选 3D 资产、2D/3D 模式切换、stateVars 与 {{ expr }} 联动', async ({
    page,
  }) => {
    // 生成 + 编辑器三维 + 预览串在一条里，CI 软渲染下 120s 会在切回 2D 时被总超时掐断
    test.setTimeout(180_000);
    const pageErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
    });
    let sceneId = '';
    let createdAssetId = '';

    try {
      // ==================== P2-9：AI 场景生成 ====================
      await page.goto('/scenes');
      // 路由守卫要先拉 profile，CI 冷启动 / 上一轮三维软渲染把机器打满时 20s 不够
      const aiGenerateBtn = page.getByRole('button', { name: 'AI 生成' });
      await expect(aiGenerateBtn).toBeVisible({ timeout: 45_000 });

      // CI 干净空库不含预置 3D 模型资产：先检查并按需创建一条自包含测试资产夹具
      createdAssetId = await page.evaluate(async () => {
        const token =
          localStorage.getItem('dt_access_token') || localStorage.getItem('access_token') || '';
        const authHeaders: Record<string, string> = token
          ? { Authorization: `Bearer ${token}` }
          : {};
        const listRes = await fetch('/api/v1/model-assets?page=1&pageSize=1', {
          headers: authHeaders,
        });
        const listJson = (await listRes.json()) as { data?: { dataList?: Array<{ id: string }> } };
        if ((listJson.data?.dataList?.length ?? 0) > 0) return '';

        const formData = new FormData();
        const gltfBlob = new Blob([JSON.stringify({ asset: { version: '2.0' } })], {
          type: 'model/gltf+json',
        });
        formData.append('file', gltfBlob, 'e2e-p2-fixture.gltf');
        const uploadRes = await fetch('/api/v1/files/upload', {
          method: 'POST',
          headers: authHeaders,
          body: formData,
        });
        const uploadJson = (await uploadRes.json()) as { data?: { id?: string; url?: string } };
        const fileId = uploadJson.data?.id;
        const url = uploadJson.data?.url;
        if (!fileId || !url) throw new Error(`上传测试模型失败：${JSON.stringify(uploadJson)}`);

        const createRes = await fetch('/api/v1/model-assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            assetName: `P2-E2E-夹具模型-${Date.now()}`,
            assetType: 'GLTF',
            fileId,
            url,
          }),
        });
        const createJson = (await createRes.json()) as { data?: { id?: string } };
        const assetId = createJson.data?.id;
        if (!assetId) throw new Error(`登记测试模型资产失败：${JSON.stringify(createJson)}`);
        return assetId;
      });

      await aiGenerateBtn.click();

      const dialog = page.locator('.ai-form');
      await expect(dialog).toBeVisible();

      // 等待资产列表加载，验证可预选资产库已有 3D 模型
      const assetSelect = dialog.getByTestId('ai-model-asset-select');
      await expect(assetSelect).toBeVisible();
      await expect
        .poll(async () => assetSelect.locator('option').count(), { timeout: 10_000 })
        .toBeGreaterThan(1);

      const selectedAssetId = await assetSelect.locator('option').nth(1).getAttribute('value');
      expect(selectedAssetId).toBeTruthy();
      await assetSelect.selectOption(selectedAssetId!);
      await expect(dialog.getByText(/已关联资产库 3D 模型/)).toBeVisible();

      // 填写描述与名称，选择规则规划（避免依赖外网 LLM Key）
      await dialog.locator('textarea').fill('智慧能源产业园综合调度中心，包含光伏发电与环保监测');
      await dialog.getByPlaceholder('留空则自动命名').fill(`P2-验收-AI五区骨架-${Date.now()}`);

      // 选择规划方式 = rule
      const plannerSelect = dialog.locator('select.form-select').nth(0);
      await plannerSelect.selectOption('rule');

      // 模块勾选：取消「底部导航」
      const moduleChecks = dialog.getByTestId('ai-module-checks');
      const bottomCheck = moduleChecks
        .locator('label', { hasText: /底部|底栏|导航/ })
        .locator('input[type="checkbox"]');
      if ((await bottomCheck.count()) > 0 && (await bottomCheck.isChecked())) {
        await bottomCheck.uncheck();
      }

      // 取消自动发布（避免额外发布污染）
      const autoPubCheck = dialog.locator('.switch-row input[type="checkbox"]');
      if (await autoPubCheck.isChecked()) {
        await autoPubCheck.uncheck();
      }

      // 触发生成
      const generateBtn = page.getByRole('button', { name: /开始生成|生成场景|确认生成/ }).first();
      await generateBtn.click();

      // 等待生成成功结果区出现
      await expect(page.locator('.ai-result .scene-id code')).toBeVisible({ timeout: 60_000 });
      sceneId = (await page.locator('.ai-result .scene-id code').innerText()).trim();
      expect(sceneId).toBeTruthy();
      createdSceneIds.push(sceneId);

      // 通过浏览器会话真实回读场景与资产详情
      const { scene, asset } = await page.evaluate(
        async ({ sid, aid }) => {
          const token =
            localStorage.getItem('dt_access_token') || localStorage.getItem('access_token') || '';
          const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
          const [sceneRes, assetsRes] = await Promise.all([
            fetch(`/api/v1/scenes/${sid}`, { headers }).then((r) => r.json()),
            fetch(`/api/v1/files/model-assets?page=1&pageSize=50`, { headers }).then((r) =>
              r.json(),
            ),
          ]);
          const list = assetsRes?.data?.items ?? assetsRes?.data?.list ?? [];
          const found = list.find((it: { id: string }) => it.id === aid) ?? null;
          return { scene: sceneRes.data as SceneDetailLike, asset: found };
        },
        { sid: sceneId, aid: selectedAssetId! },
      );

      const topNodes = scene.layout?.nodes ?? [];
      expect(topNodes.length).toBeGreaterThanOrEqual(3);
      const contentNodes = topNodes.filter((n) => n.id !== 'ai-bg-vignette');
      expect(contentNodes.length).toBeGreaterThanOrEqual(3);

      // 1) 所有顶层 2D 节点归属 DOM 图层（layerId 非空）
      for (const n of topNodes) {
        expect(n.layerId, `节点 ${n.id}(${n.name}) 缺少 layerId`).toBeTruthy();
      }

      // 2) 顶层普通 2D 面板两两无重叠（排除全屏暗角背景 ai-bg-vignette）
      for (let i = 0; i < contentNodes.length; i++) {
        for (let j = i + 1; j < contentNodes.length; j++) {
          const area = overlapArea(contentNodes[i].rect, contentNodes[j].rect);
          expect(
            area,
            `节点 ${contentNodes[i].id} 与 ${contentNodes[j].id} 存在重叠（面积 ${area}）`,
          ).toBe(0);
        }
      }

      // 3) 中央 3D 安全留白区无普通 2D 面板落入
      for (const n of contentNodes) {
        const area = overlapArea(n.rect, CENTER_3D_SAFE_ZONE);
        expect(area, `节点 ${n.id}(${n.name}) 侵入中央 3D 安全留白区（面积 ${area}）`).toBe(0);
      }

      // 4) 取消勾选底栏后，y >= 975 不应有底栏节点
      const bottomNodes = contentNodes.filter((n) => n.rect.y >= 975);
      expect(bottomNodes.length).toBe(0);

      // 5) 预选 3D 资产已挂载到场景 3D 组件中
      const modelComps = (scene.components ?? []).filter(
        (c) =>
          c.componentId === '50000000-0000-4000-8000-000000000001' ||
          typeof c.componentConfig?.modelUrl === 'string',
      );
      expect(modelComps.length).toBeGreaterThanOrEqual(1);
      const expectedUrl = asset?.url ?? asset?.fileUrl;
      if (expectedUrl) {
        const hasAsset = modelComps.some((c) => c.componentConfig?.modelUrl === expectedUrl);
        expect(hasAsset, `未在场景 3D 组件中找到预选资产 ${expectedUrl}`).toBe(true);
      }

      // ==================== P2-10：编辑器 2D / 3D 模式切换与隐藏 2D 面板 ====================
      await page.goto(`/scenes/${sceneId}/edit`);
      const widgetLayer = page.locator('.widget-layer');
      await expect(widgetLayer).toBeVisible({ timeout: 30_000 });

      const mode2dBtn = page.getByTestId('editor-mode-2d');
      const mode3dBtn = page.getByTestId('editor-mode-3d');
      const toggleOverlayBtn = page.getByTestId('editor-toggle-2d-overlay');
      await expect(mode2dBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(mode3dBtn).toHaveAttribute('aria-pressed', 'false');

      const nodeHits = page.locator('.widget-layer > .node-hit');
      await expect(nodeHits).toHaveCount(topNodes.length, { timeout: 15_000 });

      // 2D 模式下可点击选中顶栏节点（无子节点干扰）
      const targetHit = page.locator('.widget-layer > .node-hit[data-id="ai-topbar"]');
      await expect(targetHit).toBeVisible();
      await targetHit.click({ position: { x: 20, y: 10 } });
      await expect(targetHit).toHaveClass(/is-selected/);

      // 记录该节点当前 style.left / style.top
      const beforePos = await targetHit.evaluate((el) => ({
        left: (el as HTMLElement).style.left,
        top: (el as HTMLElement).style.top,
      }));
      const box = await targetHit.boundingBox();
      expect(box).not.toBeNull();

      // 切换到 3D 视角模式
      await mode3dBtn.click();
      await expect(mode3dBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(widgetLayer).toHaveClass(/is-3d-mode/);
      await expect(widgetLayer).toHaveCSS('pointer-events', 'none', { timeout: 20_000 });
      await expect
        .poll(async () => widgetLayer.evaluate((el) => Number(getComputedStyle(el).opacity)), {
          timeout: 20_000,
        })
        .toBeCloseTo(0.35, 2);

      // 在该 2D 节点区域拖拽鼠标，验证不会误拖 2D 组件
      const cx = box!.x + box!.width / 2;
      const cy = box!.y + box!.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 80, cy + 50, { steps: 5 });
      await page.mouse.up();

      const afterPos = await targetHit.evaluate((el) => ({
        left: (el as HTMLElement).style.left,
        top: (el as HTMLElement).style.top,
      }));
      expect(afterPos).toEqual(beforePos);

      // 隐藏 2D 面板开关
      await toggleOverlayBtn.click();
      await expect(toggleOverlayBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(widgetLayer).toHaveClass(/is-hidden/);
      await expect(widgetLayer).toHaveCSS('visibility', 'hidden', { timeout: 20_000 });

      // 恢复显示 2D 面板并切回 2D 排版模式
      await toggleOverlayBtn.click();
      await expect(widgetLayer).not.toHaveClass(/is-hidden/);
      await mode2dBtn.click();
      await expect(mode2dBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(widgetLayer).not.toHaveClass(/is-3d-mode/);

      // ==================== P2-11：stateVars 与 {{ expr }} 联动（编辑器 + 预览页） ====================
      const defaultLayerId = topNodes[0].layerId!;
      const updatedLayout = {
        canvas: scene.layout?.canvas ?? { width: 1920, height: 1080, background: '#071324' },
        stateVars: {
          activeZone: '研发北区',
          onlineCount: 18,
        },
        nodes: [
          {
            id: 'p2-expr-text',
            type: 'TEXT',
            name: '表达式文本',
            layerId: defaultLayerId,
            rect: { x: 40, y: 120, width: 380, height: 60 },
            props: {
              text: '区域：{{ activeZone }} / 在线 {{ onlineCount * 2 }}',
              fontSize: 20,
              color: '#e2f1ff',
            },
          },
          {
            id: 'p2-script-metric',
            type: 'METRIC_CARD',
            name: '脚本联动指标',
            layerId: defaultLayerId,
            rect: { x: 40, y: 200, width: 380, height: 120 },
            props: { title: '联动计数', value: 0, unit: '台' },
            dataBinding: {
              mode: 'script',
              refreshInterval: 1000,
              script: 'return { value: Number(ctx.vars.onlineCount || 0) + 100 };',
            },
          },
          {
            id: 'p2-switch-btn',
            type: 'TEXT',
            name: '切换区域按钮',
            layerId: defaultLayerId,
            rect: { x: 40, y: 340, width: 220, height: 48 },
            props: { text: '切换至南区', fontSize: 16, color: '#00d8ff' },
          },
        ],
        events: [
          {
            id: 'evt-switch-zone',
            sourceId: 'p2-switch-btn',
            event: 'click',
            actions: [
              { type: 'SET_VARIABLE', params: { variable: 'activeZone', value: '南区制造中心' } },
              { type: 'SET_VARIABLE', params: { variable: 'onlineCount', value: 25 } },
            ],
          },
        ],
      };

      const saveStatus = await page.evaluate(
        async ({ sid, layout }) => {
          const token =
            localStorage.getItem('dt_access_token') || localStorage.getItem('access_token') || '';
          const res = await fetch(`/api/v1/scenes/${sid}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              config: { cesium: { enabled: false }, threejs: { enabled: false } },
              layout,
            }),
          });
          return res.status;
        },
        { sid: sceneId, layout: updatedLayout },
      );
      expect(saveStatus).toBe(200);

      // 编辑器中打开：验证 {{ expr }} 实时求值
      await page.reload();
      await expect(page.getByText('区域：研发北区 / 在线 36')).toBeVisible({ timeout: 20_000 });

      // 预览页中打开：验证初始求值 + 脚本读取 ctx.vars + 点击事件修改 stateVars 响应式联动
      await page.goto(`/preview/${sceneId}`);
      await expect(page.getByText('区域：研发北区 / 在线 36')).toBeVisible({ timeout: 25_000 });
      try {
        await expect(page.getByText('118')).toBeVisible({ timeout: 15_000 });
      } catch (e) {
        const badgeTitle = await page
          .locator('.binding-error, [title*="错误"], [title*="超时"], [title]')
          .filter({ hasText: '脚本错误' })
          .first()
          .getAttribute('title')
          .catch(() => null);
        throw new Error(
          `未渲染 118（脚本错误提示: ${badgeTitle ?? '无'}）: ${(e as Error).message}`,
        );
      }

      // 点击事件按钮修改全局变量
      await page.getByText('切换至南区').click();
      await expect(page.getByText('区域：南区制造中心 / 在线 50')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText('125')).toBeVisible({ timeout: 10_000 });

      // 确认全程无未捕获页面错误与 5xx 响应
      expect(pageErrors).toEqual([]);
      expect(serverErrors).toEqual([]);
    } finally {
      // 清理临时 3D 模型资产夹具
      if (createdAssetId) {
        await page
          .evaluate(async (id) => {
            const token =
              localStorage.getItem('dt_access_token') || localStorage.getItem('access_token') || '';
            await fetch(`/api/v1/model-assets/${id}`, {
              method: 'DELETE',
              headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
          }, createdAssetId)
          .catch(() => {});
      }
      // 清理测试场景
      for (const sid of createdSceneIds) {
        await page
          .evaluate(async (id) => {
            const token =
              localStorage.getItem('dt_access_token') || localStorage.getItem('access_token') || '';
            await fetch(`/api/v1/scenes/${id}`, {
              method: 'DELETE',
              headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
          }, sid)
          .catch(() => {});
      }
    }
  });
});
