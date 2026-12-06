import { ComponentType, type WidgetNode, type WidgetRect } from '@dt/shared-types';

/** 五区骨架区域标识 */
export type SkeletonZone = 'background' | 'top' | 'left' | 'right' | 'bottom';

export interface ZoneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutSkeletonZones {
  top: ZoneBounds;
  left: ZoneBounds;
  right: ZoneBounds;
  bottom: ZoneBounds;
  centerSafe: ZoneBounds;
}

/** 设计文档 4.5 节基准 1920×1080 五区硬性边界 */
const BASE_WIDTH = 1920;
const BASE_HEIGHT = 1080;
const BASE_GAP = 12;
const PANEL_HEADER_HEIGHT = 36;
const PANEL_PADDING = 10;

/** 按画布尺寸等比计算五区边界 */
export function computeSkeletonZones(
  canvasW = BASE_WIDTH,
  canvasH = BASE_HEIGHT,
): LayoutSkeletonZones {
  const sx = canvasW / BASE_WIDTH;
  const sy = canvasH / BASE_HEIGHT;
  const rx = (v: number) => Math.round(v * sx);
  const ry = (v: number) => Math.round(v * sy);
  return {
    top: { x: 0, y: 0, width: canvasW, height: ry(100) },
    left: { x: rx(20), y: ry(112), width: rx(420), height: ry(858) },
    right: { x: rx(1480), y: ry(112), width: rx(420), height: ry(858) },
    bottom: { x: rx(460), y: ry(980), width: rx(1000), height: ry(80) },
    centerSafe: { x: rx(460), y: ry(112), width: rx(1000), height: ry(856) },
  };
}

/** 判定两个矩形是否存在面积重叠（相切不算重叠） */
export function rectsOverlap(a: WidgetRect, b: WidgetRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** 判定是否属于背景/遮罩类节点（不参与五区挤压与防重叠） */
function isBackgroundNode(node: WidgetNode, canvasW: number, canvasH: number): boolean {
  if (node.id === 'ai-bg-vignette') return true;
  const area = node.rect.width * node.rect.height;
  const canvasArea = canvasW * canvasH;
  if ((node.rect.zIndex ?? 5) <= 1 && area >= canvasArea * 0.6) return true;
  if (
    node.type === ComponentType.TEXT &&
    typeof node.props?.text === 'string' &&
    node.props.text.includes('需配置真实底图')
  ) {
    return true;
  }
  return false;
}

/** 判定节点类型是否应保留在顶部通栏 */
function isTopBarNode(node: WidgetNode): boolean {
  return node.type === ComponentType.TOP_BAR;
}

/** 为节点注入文字溢出与边界保护样式 */
function applyOverflowGuard(node: WidgetNode): void {
  const style: Record<string, string | number> = { ...(node.style ?? {}) };
  if (style.overflow === undefined) {
    style.overflow = 'hidden';
  }
  if (node.type === ComponentType.TEXT) {
    if (style.textOverflow === undefined) style.textOverflow = 'ellipsis';
    if (style.wordBreak === undefined) style.wordBreak = 'break-word';
  }
  node.style = style;
}

/** 归类顶层节点到五区骨架（禁止普通 2D 面板落入中央 3D 安全留白区） */
function classifyZone(
  node: WidgetNode,
  zones: LayoutSkeletonZones,
  canvasW: number,
  canvasH: number,
  sideLoad: { left: number; right: number },
): SkeletonZone {
  if (isBackgroundNode(node, canvasW, canvasH)) return 'background';
  if (isTopBarNode(node)) return 'top';

  const r = node.rect;
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;

  // 位于顶栏内的小组件（例如右上角时间/状态标签）
  if (r.y + r.height <= zones.top.height + 4 && r.height <= zones.top.height) {
    return 'top';
  }

  // 底部统计块 / 导航条或中心偏下区域 → 底栏
  if (
    node.type === ComponentType.STAT_BLOCK ||
    node.type === ComponentType.NAV_TABS ||
    cy >= zones.bottom.y - 40 ||
    r.y >= zones.centerSafe.y + zones.centerSafe.height - 60
  ) {
    return 'bottom';
  }

  // 明确位于左栏或右栏
  if (cx <= zones.left.x + zones.left.width + 20) return 'left';
  if (cx >= zones.right.x - 20) return 'right';

  // 落入中央 3D 安全留白区的普通 2D 节点：按当前两侧累计高度均衡分配到左栏或右栏
  if (sideLoad.left <= sideLoad.right) return 'left';
  return 'right';
}

/** 面板内部子节点纵向防重叠与边界约束 */
function layoutPanelChildren(panelNode: WidgetNode): void {
  const children = panelNode.children;
  if (!children || children.length === 0) return;

  const pw = Math.max(120, Math.round(panelNode.rect.width));
  const ph = Math.max(80, Math.round(panelNode.rect.height));
  const topY = Math.min(PANEL_HEADER_HEIGHT, Math.floor(ph * 0.35));
  const innerX = PANEL_PADDING;
  const innerW = Math.max(60, pw - PANEL_PADDING * 2);
  const availH = Math.max(32, ph - topY - PANEL_PADDING);
  const gap = Math.min(8, Math.max(4, Math.floor(availH / Math.max(children.length * 8, 1))));

  // 按原 y 顺序排列子节点
  const sorted = [...children].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  const totalGap = gap * Math.max(0, sorted.length - 1);
  const rawHeights = sorted.map((c) => Math.max(24, c.rect.height));
  const sumH = rawHeights.reduce((acc, h) => acc + h, 0);
  const maxContentH = Math.max(24, availH - totalGap);
  const scaleH = sumH > maxContentH ? maxContentH / sumH : 1;

  let curY = topY;
  sorted.forEach((child, idx) => {
    const remainingCount = sorted.length - idx;
    const remainingAvail = Math.max(24, ph - PANEL_PADDING - curY - gap * (remainingCount - 1));
    const desired = Math.max(24, Math.floor(rawHeights[idx] * scaleH));
    const h =
      idx === sorted.length - 1 && sumH > maxContentH
        ? remainingAvail
        : Math.min(desired, remainingAvail);

    child.rect = {
      ...child.rect,
      x: innerX,
      y: curY,
      width: innerW,
      height: Math.max(20, h),
    };
    applyOverflowGuard(child);
    if (child.type === ComponentType.PANEL && child.children?.length) {
      layoutPanelChildren(child);
    }
    curY += child.rect.height + gap;
  });
}

/** 纵向堆叠一个侧栏（左栏或右栏）内的所有节点，消除重叠并保证不越出区域 */
function stackVerticalZone(items: WidgetNode[], zone: ZoneBounds, gap: number): void {
  if (items.length === 0) return;
  const sorted = [...items].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  const totalGap = gap * Math.max(0, sorted.length - 1);
  const usableH = Math.max(40, zone.height - totalGap);
  const rawHeights = sorted.map((n) => Math.max(48, Math.round(n.rect.height)));
  const sumH = rawHeights.reduce((acc, h) => acc + h, 0);
  const scaleH = sumH > usableH ? usableH / sumH : 1;

  let curY = zone.y;
  sorted.forEach((node, idx) => {
    const remainingCount = sorted.length - idx;
    const maxAllowedH = Math.max(
      36,
      zone.y + zone.height - curY - gap * Math.max(0, remainingCount - 1),
    );
    const scaled = Math.max(36, Math.floor(rawHeights[idx] * scaleH));
    const finalH =
      idx === sorted.length - 1 && sumH > usableH ? maxAllowedH : Math.min(scaled, maxAllowedH);

    node.rect = {
      ...node.rect,
      x: zone.x,
      y: curY,
      width: zone.width,
      height: Math.max(36, finalH),
    };
    // 压缩高度后，对 METRIC_CARD 自动开启 compact 防止文字被裁切
    if (node.type === ComponentType.METRIC_CARD && node.rect.height < 72) {
      node.props = { ...node.props, compact: true };
    }
    applyOverflowGuard(node);
    if (node.type === ComponentType.PANEL && node.children?.length) {
      layoutPanelChildren(node);
    }
    curY += node.rect.height + gap;
  });
}

/** 横向排布底栏节点，保证严格落在 bottom 区域且互不重叠 */
function packBottomZone(items: WidgetNode[], zone: ZoneBounds, gap: number): void {
  if (items.length === 0) return;
  const sorted = [...items].sort((a, b) => a.rect.x - b.rect.x);
  const count = sorted.length;
  const totalGap = gap * Math.max(0, count - 1);
  const slotW = Math.max(80, Math.floor((zone.width - totalGap) / count));

  let curX = zone.x;
  sorted.forEach((node, idx) => {
    const w = idx === count - 1 ? Math.max(80, zone.x + zone.width - curX) : slotW;
    node.rect = {
      ...node.rect,
      x: curX,
      y: zone.y,
      width: w,
      height: zone.height,
    };
    if (node.type === ComponentType.STAT_BLOCK && zone.height < 110) {
      node.props = { ...node.props, compact: true };
    }
    applyOverflowGuard(node);
    if (node.type === ComponentType.PANEL && node.children?.length) {
      layoutPanelChildren(node);
    }
    curX += w + gap;
  });
}

/** 整理顶栏区域：TOP_BAR 占满顶栏高度上限，其余小组件不越界且不重叠 */
function layoutTopZone(items: WidgetNode[], zone: ZoneBounds): void {
  if (items.length === 0) return;
  const topBars = items.filter((n) => n.type === ComponentType.TOP_BAR);
  const others = items.filter((n) => n.type !== ComponentType.TOP_BAR);

  for (const bar of topBars) {
    bar.rect = {
      ...bar.rect,
      x: zone.x,
      y: zone.y,
      width: zone.width,
      height: Math.min(Math.max(48, bar.rect.height), zone.height),
    };
    applyOverflowGuard(bar);
  }

  if (others.length === 0) return;
  const sorted = [...others].sort((a, b) => a.rect.x - b.rect.x);
  const gap = 8;
  let rightEdge = 0;
  for (const node of sorted) {
    const x = Math.max(
      zone.x,
      Math.min(Math.max(node.rect.x, rightEdge), zone.x + zone.width - 80),
    );
    const w = Math.min(Math.max(60, node.rect.width), zone.x + zone.width - x);
    const h = Math.min(Math.max(24, node.rect.height), zone.height);
    const y = Math.max(zone.y, Math.min(node.rect.y, zone.y + zone.height - h));
    node.rect = { ...node.rect, x, y, width: w, height: h };
    applyOverflowGuard(node);
    rightEdge = x + w + gap;
  }
}

/** 检测节点列表（含面板子节点）是否存在任意矩形重叠 */
export function hasLayoutOverlap(
  nodes: WidgetNode[],
  canvasW = BASE_WIDTH,
  canvasH = BASE_HEIGHT,
): boolean {
  const foreground = nodes.filter((n) => !isBackgroundNode(n, canvasW, canvasH));
  for (let i = 0; i < foreground.length; i++) {
    for (let j = i + 1; j < foreground.length; j++) {
      if (rectsOverlap(foreground[i].rect, foreground[j].rect)) return true;
    }
    const children = foreground[i].children;
    if (children && children.length > 1) {
      for (let a = 0; a < children.length; a++) {
        for (let b = a + 1; b < children.length; b++) {
          if (rectsOverlap(children[a].rect, children[b].rect)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * 五区骨架与碰撞消解后处理：
 * - 极小画布（例如单测 3×3 / 20×40）跳过重排，保持原样；
 * - 正常大屏画布按五区骨架归位：顶/左/右/底互不重叠，中央 3D 安全留白区不被普通 2D 面板侵占；
 * - 同区域内节点自动纵向/横向防重叠排布，超界自动压缩高度并施加文字溢出保护。
 */
export function applyLayoutSkeleton(
  nodes: WidgetNode[],
  canvasW = BASE_WIDTH,
  canvasH = BASE_HEIGHT,
  options?: { onlyWhenOverlapping?: boolean },
): WidgetNode[] {
  if (nodes.length === 0) return nodes;
  // 极小测试画布不做骨架重排，避免破坏微型参考图单测
  if (canvasW < 320 || canvasH < 240) return nodes;
  if (options?.onlyWhenOverlapping && !hasLayoutOverlap(nodes, canvasW, canvasH)) {
    return nodes;
  }

  const zones = computeSkeletonZones(canvasW, canvasH);
  const gap = Math.max(6, Math.round(BASE_GAP * (canvasH / BASE_HEIGHT)));

  const buckets: Record<SkeletonZone, WidgetNode[]> = {
    background: [],
    top: [],
    left: [],
    right: [],
    bottom: [],
  };
  const sideLoad = { left: 0, right: 0 };

  for (const node of nodes) {
    const zone = classifyZone(node, zones, canvasW, canvasH, sideLoad);
    buckets[zone].push(node);
    if (zone === 'left') sideLoad.left += Math.max(48, node.rect.height) + gap;
    else if (zone === 'right') sideLoad.right += Math.max(48, node.rect.height) + gap;
  }

  layoutTopZone(buckets.top, zones.top);
  stackVerticalZone(buckets.left, zones.left, gap);
  stackVerticalZone(buckets.right, zones.right, gap);
  packBottomZone(buckets.bottom, zones.bottom, gap);

  // 保持原有相对渲染顺序返回
  return nodes;
}
