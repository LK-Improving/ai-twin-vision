import sharp from 'sharp';
import { ComponentType, type WidgetNode } from '@dt/shared-types';
import { validateVisualPlan, visualToLayout } from './visual-plan';
import type { VisualPlan, VisualWidget } from './types';
import { dslToLayout } from './dsl-to-layout';
import { validateSceneDsl } from './validate';
import { RulePlanner } from '../planner/rule.planner';
import { LlmPlanner } from '../planner/llm.planner';
import { AiSceneService } from '../ai-scene.service';
import type { SceneService } from '../../scene/scene.service';
import type { FileService } from '../../file/file.service';
import type { RequestUser } from '../../../common/decorators/current-user.decorator';
import * as registry from '../gen/generator-registry';

const user: RequestUser = { userId: 'u', tenantId: 't', username: 'u', roles: [] };
const palette = { background: '#071521', foreground: '#e2f4ff', accent: '#16c7de' };
const simple = (): VisualPlan => ({
  title: '独立布局',
  canvas: { width: 2172, height: 724, ...palette },
  widgets: [{ type: 'TEXT', title: '标注', text: '示例', x: 12, y: 18, w: 300, h: 90 }],
});
const points = [
  { name: '一月', value: 12 },
  { name: '二月', value: 39 },
];
const chart = (type: 'CHART_LINE' | 'CHART_BAR' | 'CHART_PIE', x = 12): VisualWidget => ({
  type,
  title: `模型${type}`,
  x,
  y: 40,
  w: 180,
  h: 180,
  data: points,
  colors: ['#00ffee', '#ef9210'],
  legend: false,
});
function wide(): VisualPlan {
  return {
    title: '模型识别的监控中心',
    canvas: { width: 2172, height: 724, ...palette },
    widgets: [
      {
        type: 'BACKGROUND_REGION',
        title: '园区主视区',
        x: 450,
        y: 170,
        w: 1270,
        h: 540,
        style: { background: '#102839' },
      },
      {
        type: 'TOP_BAR',
        title: '模型识别的监控中心',
        subtitle: '运营中心',
        x: 0,
        y: 0,
        w: 2172,
        h: 90,
        tabs: ['总览', '能耗', '告警'],
        activeIndex: 1,
      },
      ...Array.from({ length: 6 }, (_, i): VisualWidget => ({
        type: 'METRIC_CARD',
        title: `指标${i}`,
        value: 100 + i,
        unit: '家',
        trend: i === 0 ? 0 : -i,
        compact: true,
        x: 500 + i * 190,
        y: 100,
        w: 170,
        h: 60,
      })),
      {
        type: 'PANEL',
        title: '左上混合面板',
        tabs: ['月度', '年度'],
        x: 20,
        y: 180,
        w: 400,
        h: 250,
        children: [chart('CHART_LINE'), chart('CHART_PIE', 202)],
      },
      {
        type: 'PANEL',
        title: '左下分析',
        x: 20,
        y: 450,
        w: 400,
        h: 250,
        children: [
          chart('CHART_BAR'),
          {
            type: 'CHART_GAUGE',
            title: '完成率',
            value: 78,
            max: 100,
            unit: '%',
            x: 202,
            y: 40,
            w: 185,
            h: 180,
          },
        ],
      },
      {
        type: 'PANEL',
        title: '右上表格',
        x: 1752,
        y: 180,
        w: 400,
        h: 250,
        children: [
          {
            type: 'TABLE',
            title: '企业',
            x: 12,
            y: 40,
            w: 376,
            h: 198,
            columns: [
              { key: 'name', label: '名称' },
              { key: 'revenue', label: '产值' },
            ],
            rows: [{ name: '甲企业', revenue: 368 }],
          },
        ],
      },
      {
        type: 'PANEL',
        title: '右下告警',
        x: 1752,
        y: 450,
        w: 400,
        h: 250,
        children: [
          {
            type: 'ALERT_LIST',
            title: '设备告警',
            x: 12,
            y: 40,
            w: 376,
            h: 198,
            alerts: [{ level: 'orange', name: '水压异常', time: '12:30', status: '待处理' }],
          },
        ],
      },
    ],
  };
}
const flatten = (nodes: WidgetNode[]): WidgetNode[] =>
  nodes.flatMap((n) => [n, ...flatten(n.children ?? [])]);
const reply = (value: unknown, finish_reason = 'stop') =>
  new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason,
          message: { reasoning_content: 'not the JSON payload', content: JSON.stringify(value) },
        },
      ],
    }),
  );

describe('restricted visual canvas', () => {
  it('maps all model regions and heterogeneous children without fixed slots or coordinate changes', () => {
    const p = wide();
    const nodes = visualToLayout(p);
    expect(nodes).toHaveLength(p.widgets.length);
    p.widgets.forEach((w, i) =>
      expect(nodes[i].rect).toMatchObject({ x: w.x, y: w.y, width: w.w, height: w.h }),
    );
    const all = flatten(nodes);
    expect(new Set(all.map((n) => n.id)).size).toBe(all.length);
    expect(all.filter((n) => n.type === ComponentType.PANEL)).toHaveLength(4);
    expect(all.filter((n) => n.type === ComponentType.METRIC_CARD)).toHaveLength(6);
    expect(all.filter((n) => String(n.type).startsWith('CHART_'))).toHaveLength(4);
    expect(nodes.find((n) => n.name === '左上混合面板')?.children?.map((n) => n.type)).toEqual([
      'CHART_LINE',
      'CHART_PIE',
    ]);
    expect(nodes[0]).toMatchObject({
      type: 'TEXT',
      props: { text: expect.stringContaining('需配置真实底图') },
      style: { backgroundColor: '#102839' },
      locked: false,
    });
    expect(JSON.stringify(nodes)).not.toMatch(
      /data:image|image_url|https?:|__data|transformScript/,
    );
    expect(nodes.some((n) => n.id === 'ai-bg-vignette' || n.id === 'ai-topbar')).toBe(false);
  });

  it('maps data to real editing paths, with no props.data shadowing static-data edits', () => {
    const nodes = flatten(visualToLayout(wide()));
    for (const type of ['CHART_LINE', 'CHART_PIE', 'CHART_BAR']) {
      const n = nodes.find((n) => n.type === type)!;
      expect(n.dataBinding).toEqual({ staticData: points, fieldMap: {}, refreshInterval: 0 });
      expect(n.props.data).toBeUndefined();
      n.dataBinding!.staticData = [{ name: '已编辑', value: 999 }];
      expect(n.dataBinding!.staticData).toEqual([{ name: '已编辑', value: 999 }]);
    }
    const table = nodes.find((n) => n.type === 'TABLE')!;
    expect(table.props.columns).toEqual([
      { key: 'name', label: '名称' },
      { key: 'revenue', label: '产值' },
    ]);
    expect(table.props.rows).toEqual([]);
    expect(table.dataBinding!.staticData).toEqual([{ name: '甲企业', revenue: 368 }]);
    expect(nodes.find((n) => n.type === 'ALERT_LIST')!.dataBinding!.staticData).toEqual([
      { level: 'orange', name: '水压异常', time: '12:30', status: '待处理' },
    ]);
    expect(nodes.find((n) => n.type === 'CHART_GAUGE')!.dataBinding!.staticData).toEqual([
      { value: 78 },
    ]);
    const kpi = nodes.find((n) => n.type === 'METRIC_CARD')!;
    expect(kpi.props).toMatchObject({ title: '指标0', value: 100, unit: '家', compact: true });
    expect(kpi.dataBinding).toBeUndefined(); // MetricCard reads config, so its property editor is authoritative.
    kpi.props.value = 888;
    expect(kpi.props.value).toBe(888);
  });

  it('maps bounded model table row arrays into editable records without accepting nested values', () => {
    const p = simple();
    p.widgets = [
      {
        type: 'TABLE',
        title: '项目表',
        x: 0,
        y: 0,
        w: 500,
        h: 250,
        columns: [
          { key: 'name', label: '项目' },
          { key: 'value', label: '投资额' },
        ],
        rows: [['智能制造项目', 12.6], { name: '新能源项目', value: 8.2 }],
      },
    ];
    expect(visualToLayout(p)[0].dataBinding!.staticData).toEqual([
      { name: '智能制造项目', value: 12.6 },
      { name: '新能源项目', value: 8.2 },
    ]);
    const table = p.widgets[0] as Extract<VisualWidget, { type: 'TABLE' }>;
    table.rows = [['缺列']];
    expect(() => validateVisualPlan(p)).toThrow('column_count_match');
    table.rows = [['多列', 1, 2]];
    expect(() => validateVisualPlan(p)).toThrow('column_count_match');
    table.rows = [['嵌套', { secret: 'bad' }]] as any;
    expect(() => validateVisualPlan(p)).toThrow('plain_text_0_100_or_number');
    table.rows = [['恶意', 'https://evil.test']];
    expect(() => validateVisualPlan(p)).toThrow('plain_text_0_100_or_number');
  });

  it('uses compact stat blocks for short regions without losing units or editing data', () => {
    const p = simple();
    const items = [{ label: '工业产值', value: 492.53, unit: '亿元' }];
    p.widgets = [{ type: 'STAT_BLOCK', title: '指标组', x: 0, y: 0, w: 900, h: 40, items }];
    expect(visualToLayout(p)[0].props).toEqual({ items, compact: true });
    p.widgets[0].h = 148;
    expect(visualToLayout(p)[0].props.compact).toBe(false);
  });

  it('keeps genuinely different aspect ratios and layouts instead of reusing a template', () => {
    const portrait: VisualPlan = {
      title: '竖屏',
      canvas: { width: 720, height: 1280, ...palette },
      widgets: [
        { type: 'TEXT', title: '底部文字', text: '竖屏内容', x: 44, y: 1160, w: 600, h: 80 },
        {
          type: 'CHART_BAR',
          title: '顶部排行',
          data: [{ name: '甲', value: 901 }],
          horizontal: true,
          x: 10,
          y: 100,
          w: 700,
          h: 800,
        },
      ],
    };
    const landscape = visualToLayout(wide());
    const vertical = visualToLayout(portrait);
    expect(vertical).toHaveLength(2);
    expect(vertical[0].rect).toMatchObject({ x: 44, y: 1160, width: 600, height: 80 });
    expect(vertical[1]).toMatchObject({
      type: 'CHART_BAR',
      props: { horizontal: true },
      dataBinding: { staticData: [{ name: '甲', value: 901 }] },
    });
    expect(landscape).not.toEqual(vertical);
    expect(() => validateVisualPlan(portrait, { width: 2172, height: 724 })).toThrow('安全约束');
  });

  it('allows bounded nested panels, with coordinates relative to each panel including its header', () => {
    const p = simple();
    p.widgets = [
      {
        type: 'PANEL',
        title: '外层',
        x: 50,
        y: 60,
        w: 600,
        h: 500,
        children: [
          {
            type: 'PANEL',
            title: '内层',
            x: 10,
            y: 40,
            w: 580,
            h: 440,
            children: [
              { type: 'TEXT', title: '说明', text: '嵌套内容', x: 20, y: 40, w: 500, h: 80 },
            ],
          },
        ],
      },
    ];
    expect(visualToLayout(p)[0].children![0].children![0].rect).toMatchObject({ x: 20, y: 40 });
  });

  it('reports code-owned validation paths without reflecting rejected payloads', () => {
    const p = simple();
    p.widgets[0].h = 724;
    expect(() => validateVisualPlan(p)).toThrow('$.widgets[0].h: y_plus_h_within_parent');
    const payload = simple() as any;
    payload.widgets[0].SECRET_PROVIDER_TOKEN = 'secret';
    try {
      validateVisualPlan(payload);
      throw new Error('应拒绝额外字段');
    } catch (error) {
      expect((error as Error).message).toContain('$.widgets[0]: allowed_fields');
      expect((error as Error).message).not.toContain('SECRET_PROVIDER_TOKEN');
      expect((error as Error).message).not.toContain('secret');
    }
  });

  const invalid: Array<[string, (p: any) => void]> = [
    [
      'unknown root field',
      (p) => {
        p.props = {};
      },
    ],
    [
      'script field',
      (p) => {
        p.widgets[0].script = 'alert(1)';
      },
    ],
    [
      'URL',
      (p) => {
        p.widgets[0].text = 'https://evil.test';
      },
    ],
    [
      'data URI',
      (p) => {
        p.widgets[0].text = 'data:image/png;base64,abc';
      },
    ],
    [
      'HTML',
      (p) => {
        p.widgets[0].text = '<img src=x onerror=alert(1)>';
      },
    ],
    [
      'control character',
      (p) => {
        p.widgets[0].text = '文字\u0000';
      },
    ],
    [
      'delete character',
      (p) => {
        p.widgets[0].text = '文字\u007f';
      },
    ],
    [
      'CSS injection',
      (p) => {
        p.widgets[0].style = { background: 'url(https://evil.test)' };
      },
    ],
    [
      'arbitrary style',
      (p) => {
        p.widgets[0].style = { position: 'fixed' };
      },
    ],
    [
      'arbitrary props',
      (p) => {
        p.widgets[0].props = { onClick: 'alert(1)' };
      },
    ],
    [
      'non-hex color',
      (p) => {
        p.canvas.background = 'red';
      },
    ],
    [
      'negative coordinate',
      (p) => {
        p.widgets[0].x = -1;
      },
    ],
    [
      'right overflow',
      (p) => {
        p.widgets[0].x = 2100;
      },
    ],
    [
      'bottom overflow',
      (p) => {
        p.widgets[0].h = 724;
      },
    ],
    [
      'nonfinite coordinate',
      (p) => {
        p.widgets[0].x = NaN;
      },
    ],
    [
      'zero size',
      (p) => {
        p.widgets[0].w = 0;
      },
    ],
    [
      'oversized canvas',
      (p) => {
        p.canvas.width = 5000;
      },
    ],
    [
      'fractional canvas',
      (p) => {
        p.canvas.height = 724.5;
      },
    ],
    [
      'invalid z',
      (p) => {
        p.widgets[0].z = 51;
      },
    ],
    [
      'image type',
      (p) => {
        p.widgets[0].type = 'IMAGE';
      },
    ],
    [
      'prototype type',
      (p) => {
        p.widgets[0].type = '__proto__';
      },
    ],
    [
      'leaf children',
      (p) => {
        p.widgets[0].children = [];
      },
    ],
    [
      'empty layout',
      (p) => {
        p.widgets = [];
      },
    ],
    [
      'root count',
      (p) => {
        p.widgets = Array(41).fill(p.widgets[0]);
      },
    ],
    [
      'child count',
      (p) => {
        p.widgets = [
          {
            type: 'PANEL',
            title: '面板',
            x: 0,
            y: 0,
            w: 1000,
            h: 700,
            children: Array(25).fill({ ...p.widgets[0], y: 40 }),
          },
        ];
      },
    ],
    [
      'child boundary',
      (p) => {
        p.widgets = [
          {
            type: 'PANEL',
            title: '面板',
            x: 0,
            y: 0,
            w: 100,
            h: 200,
            children: [{ ...p.widgets[0], y: 40 }],
          },
        ];
      },
    ],
    [
      'header overlap',
      (p) => {
        p.widgets = [
          {
            type: 'PANEL',
            title: '面板',
            x: 0,
            y: 0,
            w: 600,
            h: 400,
            children: [{ ...p.widgets[0], y: 20 }],
          },
        ];
      },
    ],
    [
      'depth',
      (p) => {
        let w = { ...p.widgets[0], y: 40 };
        for (let i = 0; i < 3; i++)
          w = {
            type: 'PANEL',
            title: '深层',
            x: 0,
            y: 40,
            w: 500 + i * 100,
            h: 200 + i * 120,
            children: [w],
          };
        p.widgets = [w];
      },
    ],
    [
      'total nodes',
      (p) => {
        const leaf = { ...p.widgets[0], y: 40 };
        p.widgets = Array.from({ length: 4 }, () => ({
          type: 'PANEL',
          title: '面板',
          x: 0,
          y: 0,
          w: 1000,
          h: 700,
          children: Array(24).fill(leaf),
        }));
      },
    ],
    [
      'chart count',
      (p) => {
        p.widgets = [{ ...chart('CHART_LINE'), data: Array(49).fill(points[0]) }];
      },
    ],
    [
      'chart data injection',
      (p) => {
        p.widgets = [
          { ...chart('CHART_LINE'), data: [{ name: '甲', value: 1, formatter: 'alert(1)' }] },
        ];
      },
    ],
    [
      'too many total cells',
      (p) => {
        p.widgets = Array.from({ length: 21 }, () => ({
          ...chart('CHART_LINE'),
          data: Array(48).fill(points[0]),
        }));
      },
    ],
    [
      'invalid tabs index',
      (p) => {
        p.widgets = [
          {
            type: 'NAV_TABS',
            title: '导航',
            x: 0,
            y: 0,
            w: 400,
            h: 60,
            tabs: ['一'],
            activeIndex: 2,
          },
        ];
      },
    ],
    [
      'negative metric',
      (p) => {
        p.widgets = [{ type: 'METRIC_CARD', title: '指标', x: 0, y: 0, w: 300, h: 80, value: -1 }];
      },
    ],
    [
      'invalid gauge',
      (p) => {
        p.widgets = [
          { type: 'CHART_GAUGE', title: '仪表', x: 0, y: 0, w: 300, h: 180, value: 120, max: 100 },
        ];
      },
    ],
    [
      'table prototype key',
      (p) => {
        p.widgets = [
          {
            type: 'TABLE',
            title: '表',
            x: 0,
            y: 0,
            w: 300,
            h: 200,
            columns: [{ key: '__proto__', label: '原型' }],
            rows: [],
          },
        ];
      },
    ],
    [
      'table extra row fields',
      (p) => {
        p.widgets = [
          {
            type: 'TABLE',
            title: '表',
            x: 0,
            y: 0,
            w: 300,
            h: 200,
            columns: [{ key: 'name', label: '名称' }],
            rows: [{ name: '甲', url: 'evil' }],
          },
        ];
      },
    ],
    [
      'table nested values',
      (p) => {
        p.widgets = [
          {
            type: 'TABLE',
            title: '表',
            x: 0,
            y: 0,
            w: 300,
            h: 200,
            columns: [{ key: 'name', label: '名称' }],
            rows: [{ name: { script: 'bad' } }],
          },
        ];
      },
    ],
    [
      'invalid alert level',
      (p) => {
        p.widgets = [
          {
            type: 'ALERT_LIST',
            title: '告警',
            x: 0,
            y: 0,
            w: 300,
            h: 200,
            alerts: [{ name: '错误', level: 'critical' }],
          },
        ];
      },
    ],
  ];
  it.each(invalid)('rejects %s without sanitizing or falling back', (_name, change) => {
    const p = simple();
    change(p);
    expect(() => validateVisualPlan(p)).toThrow('安全约束');
    expect(() => visualToLayout(p)).toThrow('安全约束');
  });
});

describe('vision provider and scene persistence', () => {
  const env = { ...process.env };
  let image: Buffer;
  beforeAll(async () => {
    image = await sharp({
      create: { width: 2172, height: 724, channels: 3, background: '#010203' },
    })
      .png()
      .toBuffer();
  });
  beforeEach(() => {
    process.env.VISION_API_URL = 'https://vision.example.test/v1';
    process.env.VISION_API_KEY = 'test-key';
    process.env.VISION_MODEL = 'deepseek-test';
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('uses a bounded JSON-only visual request and never calls RulePlanner', async () => {
    const request = jest.spyOn(global, 'fetch').mockResolvedValue(reply(wide()));
    const rule = jest.spyOn(RulePlanner.prototype, 'parse');
    const dsl = await new LlmPlanner().parse('参考图', {}, image);
    expect(rule).not.toHaveBeenCalled();
    expect(dsl.panels).toEqual([]);
    expect(dsl.buildings).toEqual([]);
    expect(validateSceneDsl(dsl).ok).toBe(true);
    expect(dslToLayout(dsl)).toEqual(visualToLayout(wide()));
    const body = JSON.parse(request.mock.calls[0][1]!.body as string);
    expect(body.max_tokens).toBe(8192);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].content).toContain('BACKGROUND_REGION');
    expect(body.messages[1].content[0].text).toContain('width=2172, height=724');
    expect(body.messages[1].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(JSON.stringify(dsl)).not.toContain(image.toString('base64'));
  });

  it('disables default DeepSeek thinking only for official vision requests', async () => {
    process.env.VISION_API_URL = 'https://api.deepseek.com/v1';
    const request = jest.spyOn(global, 'fetch').mockImplementation(async () => reply(wide()));
    await new LlmPlanner().parse('参考图', {}, image);
    const body = JSON.parse(request.mock.calls[0][1]!.body as string);
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.max_tokens).toBe(8192);
    expect(body.response_format).toEqual({ type: 'json_object' });

    process.env.VISION_API_URL = 'https://vision.example.test/v1';
    await new LlmPlanner().parse('参考图', {}, image);
    expect(JSON.parse(request.mock.calls[1][1]!.body as string).thinking).toBeUndefined();
  });

  it('saves exactly the snapshot canvas/background and editable node tree with 3D off', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(reply(wide()));
    const generator = jest.spyOn(registry, 'resolveGenerator');
    const scene = {
      create: jest.fn().mockResolvedValue({ id: 'scene' }),
      update: jest.fn(),
      publish: jest.fn(),
    };
    const files = { upload: jest.fn() };
    const svc = new AiSceneService(
      scene as unknown as SceneService,
      files as unknown as FileService,
    );
    const patches: any[] = [];
    await svc.generate(
      user,
      { prompt: '画布', strategy: 'off' },
      '00000000-0000-4000-8000-000000000000',
      (p) => patches.push(p),
      image,
    );
    const snapshot = patches.find((p) => p.layoutNodes);
    const config = scene.create.mock.calls[0][2].config;
    expect(snapshot.canvas).toEqual({ width: 2172, height: 724, background: palette.background });
    expect(config.canvas).toEqual({ ...snapshot.canvas, fitMode: 'CONTAIN' });
    expect(config.cesium).toMatchObject({
      enabled: false,
      imageryLayers: [],
      scene: { globeShow: false },
    });
    expect(config.threejs).toMatchObject({
      enabled: false,
      environment: { background: palette.background },
    });
    expect(scene.update.mock.calls[0][3].layout.nodes).toEqual(snapshot.layoutNodes);
    expect(scene.update.mock.calls[0][3].components).toEqual([]);
    expect(scene.publish).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
    expect(generator).not.toHaveBeenCalled();
    expect(
      JSON.stringify([scene.create.mock.calls, scene.update.mock.calls, patches]),
    ).not.toContain(image.toString('base64'));
  });

  it('does not invent geometry for a visual-only plan even with auto 3D; sync snapshots include canvas', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(reply(wide()));
    const generator = jest.spyOn(registry, 'resolveGenerator');
    const svc = new AiSceneService({} as SceneService, {} as FileService);
    const result = await svc.generate(
      user,
      { prompt: '参考图', strategy: 'auto', dryRun: true },
      undefined,
      undefined,
      image,
    );
    expect(generator).not.toHaveBeenCalled();
    expect(result.warnings.join()).toContain('不包含可验证建筑几何');
    expect(result.stats).toMatchObject({ buildings: 0, pois: 0, bytes: 0 });
    expect(svc.getTask(user, result.taskId).canvas).toEqual({
      width: 2172,
      height: 724,
      background: palette.background,
    });
  });

  it.each([
    'legacy template',
    'wrong aspect',
    'malicious input',
    'truncated',
    'oversized response',
  ])('fails %s explicitly before generation/save, without RulePlanner fallback', async (kind) => {
    let p: any = wide();
    if (kind === 'legacy template')
      p = { title: '旧结构', buildings: [], metrics: [], panelTitle: '旧图' };
    if (kind === 'wrong aspect') p.canvas.height = 1080;
    if (kind === 'malicious input') p.widgets[0].props = { src: 'https://evil.test' };
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () =>
        kind === 'oversized response'
          ? new Response('x'.repeat(196609))
          : reply(p, kind === 'truncated' ? 'length' : 'stop'),
      );
    const rule = jest.spyOn(RulePlanner.prototype, 'parse');
    const generator = jest.spyOn(registry, 'resolveGenerator');
    const scene = { create: jest.fn() };
    const svc = new AiSceneService(scene as unknown as SceneService, {} as FileService);
    await expect(
      svc.generate(user, { prompt: '参考图', strategy: 'off' }, undefined, undefined, image),
    ).rejects.toThrow();
    expect(rule).not.toHaveBeenCalled();
    expect(generator).not.toHaveBeenCalled();
    expect(scene.create).not.toHaveBeenCalled();
  });

  it('retains the existing text layout and text DSL minimum-building constraint', () => {
    const dsl = new RulePlanner().parse('园区');
    expect(dsl.visual).toBeUndefined();
    expect(validateSceneDsl(dsl).ok).toBe(true);
    expect(dslToLayout(dsl).find((n) => n.id === 'ai-topbar')?.rect).toMatchObject({
      x: 0,
      y: 0,
      width: 1920,
    });
    dsl.buildings = [];
    expect(validateSceneDsl(dsl).errors).toContain('至少需要 1 栋建筑');
  });
});
