import { ComponentType, type WidgetNode } from '@dt/shared-types';
import { applyLayoutSkeleton, computeSkeletonZones, rectsOverlap } from './layout-skeleton';
import { dslToLayout } from './dsl-to-layout';
import { RulePlanner } from '../planner/rule.planner';
import { AiSceneService } from '../ai-scene.service';
import type { SceneService } from '../../scene/scene.service';
import type { FileService } from '../../file/file.service';
import type { RequestUser } from '../../../common/decorators/current-user.decorator';

const user: RequestUser = { userId: 'u1', tenantId: 't1', username: 'tester', roles: [] };

describe('layout-skeleton 五区骨架与防重叠', () => {
  it('将落入中央 3D 安全留白区的普通面板迁出到左右栏，且同区节点互不重叠', () => {
    const zones = computeSkeletonZones(1920, 1080);
    const overlappingNodes: WidgetNode[] = [
      {
        id: 'top',
        type: ComponentType.TOP_BAR,
        name: '顶部通栏',
        rect: { x: 0, y: 0, width: 1920, height: 120, zIndex: 30 },
        props: { title: '测试大屏' },
      },
      {
        id: 'center-intruder-1',
        type: ComponentType.PANEL,
        name: '侵入中央面板1',
        rect: { x: 600, y: 200, width: 500, height: 320, zIndex: 5 },
        props: { title: '企业列表' },
        children: [
          {
            id: 'c1',
            type: ComponentType.TEXT,
            name: '子文本1',
            rect: { x: 0, y: 10, width: 480, height: 180 },
            props: { text: '长文本' },
          },
          {
            id: 'c2',
            type: ComponentType.TEXT,
            name: '子文本2',
            rect: { x: 0, y: 40, width: 480, height: 180 },
            props: { text: '重叠子文本' },
          },
        ],
      },
      {
        id: 'left-1',
        type: ComponentType.PANEL,
        name: '左侧面板1',
        rect: { x: 20, y: 120, width: 420, height: 420, zIndex: 5 },
        props: { title: '趋势' },
      },
      {
        id: 'left-2',
        type: ComponentType.PANEL,
        name: '左侧面板2（与1重叠）',
        rect: { x: 20, y: 200, width: 420, height: 420, zIndex: 5 },
        props: { title: '分布' },
      },
      {
        id: 'left-3',
        type: ComponentType.PANEL,
        name: '左侧面板3（超界）',
        rect: { x: 20, y: 500, width: 420, height: 420, zIndex: 5 },
        props: { title: '告警' },
      },
      {
        id: 'bottom-stat',
        type: ComponentType.STAT_BLOCK,
        name: '底部统计',
        rect: { x: 500, y: 860, width: 900, height: 160, zIndex: 12 },
        props: { items: [{ label: '总数', value: 12 }] },
      },
    ];

    const result = applyLayoutSkeleton(overlappingNodes, 1920, 1080);
    const top = result.find((n) => n.id === 'top')!;
    expect(top.rect.height).toBeLessThanOrEqual(zones.top.height);

    // 所有非顶栏/非背景节点不得侵入中央 3D 安全留白区
    const nonTop = result.filter((n) => n.id !== 'top');
    for (const node of nonTop) {
      expect(rectsOverlap(node.rect, zones.centerSafe)).toBe(false);
      expect(node.style?.overflow).toBe('hidden');
    }

    // 任意两个普通节点互不重叠
    for (let i = 0; i < nonTop.length; i++) {
      for (let j = i + 1; j < nonTop.length; j++) {
        expect(rectsOverlap(nonTop[i].rect, nonTop[j].rect)).toBe(false);
      }
    }

    // 面板内部子节点也互不重叠且在父容器高度范围内
    const intruder = result.find((n) => n.id === 'center-intruder-1')!;
    const [c1, c2] = intruder.children!;
    expect(rectsOverlap(c1.rect, c2.rect)).toBe(false);
    expect(c2.rect.y + c2.rect.height).toBeLessThanOrEqual(intruder.rect.height);
  });

  it('dslToLayout 支持按 modules 勾选过滤并满足五区防重叠', () => {
    const dsl = new RulePlanner().parse('智慧产业园，包含办公楼和厂房，展示告警与图表');
    const allNodes = dslToLayout(dsl);
    expect(allNodes.some((n) => n.type === ComponentType.TOP_BAR)).toBe(true);
    expect(allNodes.some((n) => n.id === 'ai-alert')).toBe(true);

    const filtered = dslToLayout(dsl, { modules: ['topbar', 'kpi'] });
    expect(filtered.some((n) => n.type === ComponentType.TOP_BAR)).toBe(true);
    expect(filtered.some((n) => n.id === 'ai-alert')).toBe(false);
    expect(filtered.some((n) => n.id === 'ai-line')).toBe(false);
  });

  it('AiSceneService 支持 modelAssetId 预选资产库 3D 模型并跳过重复生成', async () => {
    const findModelAssetById = jest.fn().mockResolvedValue({
      id: 'asset-1',
      assetName: '工业园区精模',
      assetType: 'GLB',
      fileId: 'file-1',
      url: '/static/2026/12/04/park.glb',
      polygonCount: 12345,
      createdAt: '',
      updatedAt: '',
    });
    const service = new AiSceneService(
      {} as SceneService,
      { findModelAssetById } as unknown as FileService,
    );

    const res = await service.generate(user, {
      prompt: '智慧产业园区',
      planner: 'rule',
      strategy: 'off',
      modelAssetId: 'asset-1',
      dryRun: true,
    });

    expect(findModelAssetById).toHaveBeenCalledWith('t1', 'asset-1');
    expect(res.modelUrl).toBe('/static/2026/12/04/park.glb');
    expect(res.stats.triangles).toBe(12345);
    expect(res.warnings.some((w) => w.includes('工业园区精模'))).toBe(true);
  });

  it('AiSceneService 在 modelAssetId 不存在时抛出异常', async () => {
    const findModelAssetById = jest.fn().mockResolvedValue(null);
    const service = new AiSceneService(
      {} as SceneService,
      { findModelAssetById } as unknown as FileService,
    );

    await expect(
      service.generate(user, {
        prompt: '智慧产业园区',
        planner: 'rule',
        modelAssetId: 'missing-id',
        dryRun: true,
      }),
    ).rejects.toThrow('指定的三维模型资产不存在');
  });
});
