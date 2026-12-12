import {
  ComponentType,
  type AiSceneModuleKey,
  type WidgetNode,
  type WidgetRect,
} from '@dt/shared-types';
import type { SceneDsl } from './types';
import { visualToLayout } from './visual-plan';
import { applyLayoutSkeleton } from './layout-skeleton';

export interface DslToLayoutOptions {
  /** 可选模块白名单；未提供时全部启用 */
  modules?: AiSceneModuleKey[];
}

function isModuleEnabled(modules: AiSceneModuleKey[] | undefined, key: AiSceneModuleKey): boolean {
  if (!modules || modules.length === 0) return true;
  return modules.includes(key);
}

/** 按模块白名单过滤 visual 布局节点 */
function filterVisualNodesByModules(
  nodes: WidgetNode[],
  modules?: AiSceneModuleKey[],
): WidgetNode[] {
  if (!modules || modules.length === 0) return nodes;
  return nodes.filter((n) => {
    if (n.type === ComponentType.TOP_BAR) return isModuleEnabled(modules, 'topbar');
    if (n.type === ComponentType.METRIC_CARD) return isModuleEnabled(modules, 'kpi');
    if (n.type === ComponentType.ALERT_LIST) return isModuleEnabled(modules, 'alerts');
    if (n.type === ComponentType.STAT_BLOCK || n.type === ComponentType.NAV_TABS) {
      return isModuleEnabled(modules, 'bottom');
    }
    if (
      n.type === ComponentType.CHART_LINE ||
      n.type === ComponentType.CHART_BAR ||
      n.type === ComponentType.CHART_PIE ||
      n.type === ComponentType.CHART_GAUGE ||
      n.type === ComponentType.TABLE
    ) {
      return isModuleEnabled(modules, 'charts');
    }
    if (n.type === ComponentType.PANEL && n.children?.length) {
      const hasAlert = n.children.some((c) => c.type === ComponentType.ALERT_LIST);
      const hasKpi = n.children.every((c) => c.type === ComponentType.METRIC_CARD);
      if (hasAlert && !isModuleEnabled(modules, 'alerts')) return false;
      if (hasKpi && !isModuleEnabled(modules, 'kpi')) return false;
      if (!hasAlert && !hasKpi && !isModuleEnabled(modules, 'charts')) return false;
    }
    return true;
  });
}

/** 设计稿尺寸 */
const W = 1920;
const H = 1080;

let seq = 0;
const uid = (p: string) => `${p}-${++seq}`;

function node(o: {
  id?: string;
  type: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
  props?: Record<string, unknown>;
  style?: Record<string, string | number>;
  children?: WidgetNode[];
}): WidgetNode {
  const n: WidgetNode = {
    id: o.id ?? uid('node'),
    type: o.type,
    name: o.name,
    rect: { x: o.x, y: o.y, width: o.w, height: o.h, zIndex: o.z ?? 5 } as WidgetRect,
    props: o.props ?? {},
  };
  if (o.style) n.style = o.style;
  if (o.children && o.children.length) n.children = o.children;
  return n;
}

function panel(o: {
  id?: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
  borderColor?: string;
  glow?: boolean;
  headerTabs?: string[];
  children: WidgetNode[];
}): WidgetNode {
  return node({
    id: o.id,
    type: ComponentType.PANEL,
    name: o.title,
    x: o.x,
    y: o.y,
    w: o.w,
    h: o.h,
    z: o.z ?? 5,
    props: {
      title: o.title,
      borderColor: o.borderColor ?? '#2ea8d8',
      glow: o.glow ?? true,
      icon: '',
      headerTabs: o.headerTabs ?? [],
      activeTab: 0,
    },
    children: o.children,
  });
}

const ICON_BUILDING = 'M3 21h18M5 21V7l8-4 8 4v14M8 21v-9h8v9';
const ICON_MONEY = 'M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6';
const ICON_TARGET = 'M12 2a10 10 0 1 0 10 10h-10z';
const ICON_LEAF = 'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2z';

/**
 * DSL（panels 段）→ 2D 大屏 WidgetNode 树。
 * 槽位映射（详细设计 §9.2）：
 *   topbar → TOP_BAR；kpi-row/METRIC_CARD → 一排指标卡；
 *   CHART_LINE/CHART_PIE → 左右列 PANEL 内嵌图表；
 *   ALERT_LIST → 左下列告警面板；STAT_BLOCK → 底部大数字。
 * 若规划器未产出某槽位，使用基于 meta 的安全兜底，保证大屏不为空。
 */
export function dslToLayout(dsl: SceneDsl, options?: DslToLayoutOptions): WidgetNode[] {
  const modules = options?.modules;
  if (dsl.visual !== undefined) {
    const rawVisualNodes = filterVisualNodesByModules(visualToLayout(dsl.visual), modules);
    return applyLayoutSkeleton(rawVisualNodes, dsl.visual.canvas.width, dsl.visual.canvas.height, {
      onlyWhenOverlapping: true,
    });
  }
  seq = 0;
  const nodes: WidgetNode[] = [];
  const panels = dsl.panels ?? [];

  // 底部暗角遮罩：统一三维画布色调、突出面板
  nodes.push(
    node({
      id: 'ai-bg-vignette',
      type: ComponentType.TEXT,
      name: '暗角遮罩',
      x: 0,
      y: 0,
      w: W,
      h: H,
      z: 1,
      props: { text: '' },
      style: {
        background:
          'radial-gradient(ellipse at 50% 46%, rgba(3,12,26,0.06) 0%, rgba(3,12,26,0.42) 58%, rgba(3,12,26,0.86) 100%)',
        pointerEvents: 'none',
      },
    }),
  );

  // 顶部通栏
  if (isModuleEnabled(modules, 'topbar')) {
    const topbar = panels.find((p) => p.type === 'TOP_BAR' || p.slot === 'topbar');
    nodes.push(
      node({
        id: 'ai-topbar',
        type: ComponentType.TOP_BAR,
        name: '顶部通栏',
        x: 0,
        y: 0,
        w: W,
        h: 92,
        z: 30,
        props: {
          title: topbar?.title ?? dsl.meta.title,
          subtitle: dsl.meta.summary ?? '',
          tabs: topbar?.tabs ?? ['综合总览', '招商引资', '环保监管', '安全生产', '经济运行'],
          activeIndex: 0,
          userName: '管理员',
          showTools: true,
          color: '#00e0ff',
        },
      }),
    );
  }

  // 核心 KPI 数据
  const kpi = panels.find((p) => p.type === 'METRIC_CARD' || p.slot === 'kpi-row') ?? {
    slot: 'kpi-row',
    type: 'METRIC_CARD' as const,
    items: [],
  };
  const metrics = (kpi.items ?? []) as unknown as Array<{
    title?: string;
    value?: number;
    unit?: string;
    trend?: number;
    color?: string;
  }>;

  // 左列图表 / 告警
  const pie = panels.find((p) => p.type === 'CHART_PIE');
  const line = panels.find((p) => p.type === 'CHART_LINE');
  const alert = panels.find((p) => p.type === 'ALERT_LIST' || p.slot === 'alerts');

  if (isModuleEnabled(modules, 'charts') && line) {
    nodes.push(
      panel({
        id: 'ai-line',
        title: line.title ?? '趋势',
        x: 20,
        y: 112,
        w: 420,
        h: 270,
        headerTabs: ['月度', '年度'],
        children: [
          node({
            type: ComponentType.CHART_LINE,
            name: '趋势',
            x: 10,
            y: 36,
            w: 400,
            h: 224,
            props: {
              title: '',
              xField: 'name',
              yField: 'value',
              smooth: true,
              area: true,
              legend: false,
              colors: ['#00d8ff'],
              grid: { left: 44, right: 16, top: 18, bottom: 26 },
              data: line.data ?? [],
            },
          }),
        ],
      }),
    );
  }
  if (isModuleEnabled(modules, 'charts') && pie) {
    nodes.push(
      panel({
        id: 'ai-pie',
        title: pie.title ?? '业态分布',
        x: 20,
        y: 394,
        w: 420,
        h: 260,
        children: [
          node({
            type: ComponentType.CHART_PIE,
            name: '业态分布',
            x: 10,
            y: 36,
            w: 400,
            h: 214,
            props: {
              nameField: 'name',
              valueField: 'value',
              doughnut: true,
              legend: true,
              colors: ['#00d8ff', '#36cfc9', '#ffcc00', '#ff7a45', '#9254de'],
              data: pie.data ?? [],
            },
          }),
        ],
      }),
    );
  }
  if (isModuleEnabled(modules, 'alerts') && alert) {
    nodes.push(
      panel({
        id: 'ai-alert',
        title: alert.title ?? '实时告警',
        x: 20,
        y: 666,
        w: 420,
        h: 290,
        borderColor: '#ff7a45',
        children: [
          node({
            type: ComponentType.ALERT_LIST,
            name: '告警列表',
            x: 10,
            y: 36,
            w: 400,
            h: 244,
            props: { autoScroll: true, items: alert.alerts ?? [] },
          }),
        ],
      }),
    );
  }

  // 右列：核心指标组（放在右栏顶部，确保中央 3D 安全留白区清晰无遮挡）
  if (isModuleEnabled(modules, 'kpi') && metrics.length > 0) {
    const rightMetrics = metrics.slice(0, 4);
    nodes.push(
      panel({
        id: 'ai-right-metrics',
        title: '核心指标总览',
        x: 1480,
        y: 112,
        w: 420,
        h: 44 + rightMetrics.length * 76,
        headerTabs: ['综合指标', '运行态势'],
        children: rightMetrics.map((m, i) =>
          node({
            id: `ai-kpi-${i}`,
            type: ComponentType.METRIC_CARD,
            name: m.title ?? '指标',
            x: 10,
            y: 40 + i * 74,
            w: 400,
            h: 66,
            props: {
              title: m.title ?? '指标',
              value: m.value ?? 0,
              unit: m.unit ?? '',
              trend: m.trend ?? 0,
              color: m.color ?? '#00d8ff',
              icon:
                i === 0 ? ICON_BUILDING : i === 1 ? ICON_LEAF : i === 2 ? ICON_TARGET : ICON_MONEY,
              compact: true,
            },
          }),
        ),
      }),
    );
  }

  // 底部大数字组（严格落入底栏 460..1460, y: 980..1060）
  const stat = panels.find((p) => p.type === 'STAT_BLOCK' || p.slot === 'bottom');
  if (
    isModuleEnabled(modules, 'bottom') &&
    stat &&
    Array.isArray(stat.items) &&
    stat.items.length > 0
  ) {
    nodes.push(
      node({
        id: 'ai-stat',
        type: ComponentType.STAT_BLOCK,
        name: '园区总览',
        x: 460,
        y: 980,
        w: 1000,
        h: 80,
        z: 12,
        props: { items: stat.items, compact: true },
      }),
    );
  }

  return applyLayoutSkeleton(nodes, W, H);
}
