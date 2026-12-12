import { BizCode, ComponentType, type WidgetNode } from '@dt/shared-types';
import { BizException } from '../../../common/exceptions/biz.exception';
import type { VisualPlan, VisualWidget } from './types';

export const VISUAL_LIMITS = {
  nodes: 80,
  roots: 40,
  children: 24,
  depth: 3,
  points: 48,
  cells: 2000,
} as const;
/** Only code-owned paths/rules, never rejected values or provider-controlled field names. */
const fail = (path: string, rule: string): never => {
  throw new BizException(BizCode.AI_DSL_INVALID, `视觉画布规划不符合安全约束（${path}: ${rule}）`, {
    path,
    rule,
  });
};
const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const num = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const int = (v: unknown, min: number, max: number) => num(v, min, max) && Number.isInteger(v);
const hex = (v: unknown) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const plain = (v: unknown, max = 80, empty = false): v is string =>
  typeof v === 'string' &&
  (empty || v.trim().length > 0) &&
  v.length <= max &&
  !Array.from(v).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
  !/[<>{}`\\]|(?:https?|javascript|vbscript|data|file):|www\.|\/\//i.test(v);
const list = (v: unknown, max: number, min = 0): v is unknown[] =>
  Array.isArray(v) && v.length >= min && v.length <= max;
const base = ['type', 'title', 'x', 'y', 'w', 'h', 'z', 'style'];
const fields: Record<VisualWidget['type'], string[]> = {
  PANEL: ['tabs', 'children'],
  TOP_BAR: ['subtitle', 'tabs', 'activeIndex'],
  NAV_TABS: ['tabs', 'activeIndex'],
  TEXT: ['text'],
  BACKGROUND_REGION: [],
  METRIC_CARD: ['value', 'unit', 'trend', 'compact'],
  CHART_LINE: ['data', 'colors', 'legend', 'smooth', 'area'],
  CHART_BAR: ['data', 'colors', 'legend', 'horizontal'],
  CHART_PIE: ['data', 'colors', 'legend', 'doughnut'],
  CHART_GAUGE: ['value', 'max', 'unit'],
  TABLE: ['columns', 'rows'],
  ALERT_LIST: ['alerts'],
  STAT_BLOCK: ['items'],
};

/** Strict rejection, never sanitizes into a template or silently drops model fields. */
export function validateVisualPlan(
  value: unknown,
  referenceSize?: { width: number; height: number },
): VisualPlan {
  if (!obj(value)) return fail('$', 'object');
  if (!exact(value, ['title', 'canvas', 'widgets'])) return fail('$', 'allowed_fields');
  if (!plain(value.title)) return fail('$.title', 'plain_text_1_80');
  if (!obj(value.canvas)) return fail('$.canvas', 'object');
  const c = value.canvas;
  if (!exact(c, ['width', 'height', 'background', 'foreground', 'accent']))
    return fail('$.canvas', 'allowed_fields');
  for (const k of ['width', 'height'] as const) {
    if (!int(c[k], 1, 4096)) return fail(`$.canvas.${k}`, 'integer_1_4096');
    if (referenceSize && c[k] !== referenceSize[k])
      return fail(`$.canvas.${k}`, 'reference_size_match');
  }
  for (const k of ['background', 'foreground', 'accent'])
    if (!hex(c[k])) return fail(`$.canvas.${k}`, 'hex_rgb');
  let count = 0;
  let cells = 0;
  function visit(
    v: unknown,
    width: number,
    height: number,
    depth: number,
    path: string,
    panelChild = false,
  ): void {
    if (++count > VISUAL_LIMITS.nodes) return fail(path, 'total_nodes_80');
    if (depth > VISUAL_LIMITS.depth) return fail(path, 'depth_3');
    if (!obj(v)) return fail(path, 'object');
    if (typeof v.type !== 'string' || !Object.hasOwn(fields, v.type))
      return fail(`${path}.type`, 'widget_type');
    const type = v.type as VisualWidget['type'];
    if (!exact(v, [...base, ...fields[type]])) return fail(path, 'allowed_fields');
    if (!plain(v.title)) return fail(`${path}.title`, 'plain_text_1_80');
    if (!num(v.x, 0, width)) return fail(`${path}.x`, 'number_0_parent_width');
    if (!num(v.y, panelChild ? 34 : 0, height))
      return fail(`${path}.y`, panelChild ? 'number_34_parent_height' : 'number_0_parent_height');
    if (!num(v.w, 1, width)) return fail(`${path}.w`, 'number_1_parent_width');
    if (!num(v.h, 1, height)) return fail(`${path}.h`, 'number_1_parent_height');
    if (v.x + v.w > width) return fail(`${path}.w`, 'x_plus_w_within_parent');
    if (v.y + v.h > height) return fail(`${path}.h`, 'y_plus_h_within_parent');
    if (v.z !== undefined && !int(v.z, 0, 50)) return fail(`${path}.z`, 'integer_0_50');
    const checkBools = (s: Record<string, unknown>, names: string[], p: string) => {
      for (const k of names)
        if (s[k] !== undefined && typeof s[k] !== 'boolean') return fail(`${p}.${k}`, 'boolean');
    };
    if (v.style !== undefined) {
      const s = v.style;
      if (!obj(s)) return fail(`${path}.style`, 'object');
      if (!exact(s, ['background', 'color', 'borderColor', 'fontSize', 'align', 'bold', 'glow']))
        return fail(`${path}.style`, 'allowed_fields');
      for (const k of ['background', 'color', 'borderColor'])
        if (s[k] !== undefined && !hex(s[k])) return fail(`${path}.style.${k}`, 'hex_rgb');
      if (s.fontSize !== undefined && !int(s.fontSize, 10, 64))
        return fail(`${path}.style.fontSize`, 'integer_10_64');
      if (s.align !== undefined && !['left', 'center', 'right'].includes(s.align as string))
        return fail(`${path}.style.align`, 'text_align');
      checkBools(s, ['bold', 'glow'], `${path}.style`);
    }
    if (v.tabs !== undefined) {
      if (!list(v.tabs, 10)) return fail(`${path}.tabs`, 'array_0_10');
      v.tabs.forEach((t, i) => {
        if (!plain(t, 30)) return fail(`${path}.tabs[${i}]`, 'plain_text_1_30');
      });
    }
    if (type === 'TOP_BAR' || type === 'NAV_TABS') {
      if (!list(v.tabs, 10)) return fail(`${path}.tabs`, 'array_0_10');
      if (v.activeIndex !== undefined && !int(v.activeIndex, 0, Math.max(0, v.tabs.length - 1)))
        return fail(`${path}.activeIndex`, 'tab_index');
      if (v.subtitle !== undefined && !plain(v.subtitle, 120, true))
        return fail(`${path}.subtitle`, 'plain_text_0_120');
    }
    if (type === 'PANEL') {
      if (!list(v.children, VISUAL_LIMITS.children, 1))
        return fail(`${path}.children`, 'array_1_24');
      if (v.h < 35) return fail(`${path}.h`, 'panel_header_35');
      v.children.forEach((child, i) =>
        visit(child, v.w as number, v.h as number, depth + 1, `${path}.children[${i}]`, true),
      );
    }
    if (type === 'TEXT' && !plain(v.text, 240)) return fail(`${path}.text`, 'plain_text_1_240');
    if (type === 'METRIC_CARD' || type === 'CHART_GAUGE') {
      if (!num(v.value, 0, 1e12)) return fail(`${path}.value`, 'number_0_1e12');
      if (v.unit !== undefined && !plain(v.unit, 20, true))
        return fail(`${path}.unit`, 'plain_text_0_20');
      if (type === 'CHART_GAUGE') {
        if (!num(v.max, 0.000001, 1e12)) return fail(`${path}.max`, 'number_1e_6_1e12');
        if (v.value > v.max) return fail(`${path}.value`, 'value_within_max');
      }
      if (type === 'METRIC_CARD') {
        if (v.trend !== undefined && !num(v.trend, -10000, 10000))
          return fail(`${path}.trend`, 'number_minus10000_10000');
        checkBools(v, ['compact'], path);
      }
    }
    if (type === 'CHART_LINE' || type === 'CHART_BAR' || type === 'CHART_PIE') {
      if (!list(v.data, VISUAL_LIMITS.points, 1)) return fail(`${path}.data`, 'array_1_48');
      v.data.forEach((d, i) => {
        const p = `${path}.data[${i}]`;
        if (!obj(d)) return fail(p, 'object');
        if (!exact(d, ['name', 'value'])) return fail(p, 'allowed_fields');
        if (!plain(d.name, 40)) return fail(`${p}.name`, 'plain_text_1_40');
        if (!num(d.value, 0, 1e12)) return fail(`${p}.value`, 'number_0_1e12');
      });
      if (v.colors !== undefined) {
        if (!list(v.colors, 8, 1)) return fail(`${path}.colors`, 'array_1_8');
        v.colors.forEach((color, i) => {
          if (!hex(color)) return fail(`${path}.colors[${i}]`, 'hex_rgb');
        });
      }
      checkBools(v, ['legend', 'smooth', 'area', 'horizontal', 'doughnut'], path);
      cells += v.data.length * 2;
    }
    if (type === 'TABLE') {
      if (!list(v.columns, 8, 1)) return fail(`${path}.columns`, 'array_1_8');
      v.columns.forEach((col, i) => {
        const p = `${path}.columns[${i}]`;
        if (!obj(col)) return fail(p, 'object');
        if (!exact(col, ['key', 'label'])) return fail(p, 'allowed_fields');
        if (
          typeof col.key !== 'string' ||
          !/^[a-z][a-z0-9_]{0,23}$/.test(col.key) ||
          ['constructor', 'prototype'].includes(col.key)
        )
          return fail(`${p}.key`, 'safe_column_key');
        if (!plain(col.label, 30)) return fail(`${p}.label`, 'plain_text_1_30');
      });
      const names = v.columns.map((col) => (col as { key: string }).key);
      if (new Set(names).size !== names.length)
        return fail(`${path}.columns`, 'unique_column_keys');
      if (!list(v.rows, 40)) return fail(`${path}.rows`, 'array_0_40');
      v.rows.forEach((row, i) => {
        const p = `${path}.rows[${i}]`;
        // 模型可按列顺序输出紧凑行数组；长度与单元格约束与对象行一致。
        if (Array.isArray(row)) {
          if (row.length !== names.length) return fail(p, 'column_count_match');
          row.forEach((cell, j) => {
            if (!plain(cell, 100, true) && !num(cell, -1e12, 1e12))
              return fail(`${p}.columns[${j}]`, 'plain_text_0_100_or_number');
          });
          return;
        }
        if (!obj(row)) return fail(p, 'object_or_row_array');
        if (!exact(row, names)) return fail(p, 'allowed_columns');
        names.forEach((k, j) => {
          // Column index, not the model-supplied key: diagnostics must not reflect payload text.
          if (!Object.hasOwn(row, k)) return fail(`${p}.columns[${j}]`, 'required_column');
          if (!plain(row[k], 100, true) && !num(row[k], -1e12, 1e12))
            return fail(`${p}.columns[${j}]`, 'plain_text_0_100_or_number');
        });
      });
      cells += v.rows.length * names.length;
    }
    if (type === 'ALERT_LIST') {
      if (!list(v.alerts, 30)) return fail(`${path}.alerts`, 'array_0_30');
      v.alerts.forEach((a, i) => {
        const p = `${path}.alerts[${i}]`;
        if (!obj(a)) return fail(p, 'object');
        if (!exact(a, ['level', 'name', 'time', 'status'])) return fail(p, 'allowed_fields');
        if (!['red', 'orange', 'yellow'].includes(a.level as string))
          return fail(`${p}.level`, 'alert_level');
        if (!plain(a.name, 100)) return fail(`${p}.name`, 'plain_text_1_100');
        for (const k of ['time', 'status'])
          if (a[k] !== undefined && !plain(a[k], 30)) return fail(`${p}.${k}`, 'plain_text_1_30');
      });
      cells += v.alerts.length * 4;
    }
    if (type === 'STAT_BLOCK') {
      if (!list(v.items, 8, 1)) return fail(`${path}.items`, 'array_1_8');
      v.items.forEach((m, i) => {
        const p = `${path}.items[${i}]`;
        if (!obj(m)) return fail(p, 'object');
        if (!exact(m, ['label', 'value', 'unit', 'color'])) return fail(p, 'allowed_fields');
        if (!plain(m.label, 40)) return fail(`${p}.label`, 'plain_text_1_40');
        if (!num(m.value, 0, 1e12)) return fail(`${p}.value`, 'number_0_1e12');
        if (m.unit !== undefined && !plain(m.unit, 20, true))
          return fail(`${p}.unit`, 'plain_text_0_20');
        if (m.color !== undefined && !hex(m.color)) return fail(`${p}.color`, 'hex_rgb');
      });
      cells += v.items.length * 4;
    }
    if (cells > VISUAL_LIMITS.cells) return fail(path, 'total_cells_2000');
  }
  if (!list(value.widgets, VISUAL_LIMITS.roots, 1)) return fail('$.widgets', 'array_1_40');
  value.widgets.forEach((w, i) =>
    visit(w, c.width as number, c.height as number, 1, `$.widgets[${i}]`),
  );
  return value as unknown as VisualPlan;
}

/** Only explicit, real component props cross into the editable node tree. No slot coordinates. */
export function visualToLayout(input: VisualPlan): WidgetNode[] {
  const plan = validateVisualPlan(input);
  let seq = 0;
  function map(w: VisualWidget): WidgetNode {
    const s = w.style ?? {};
    const color = s.color ?? plan.canvas.accent;
    const props: Record<string, unknown> = {};
    const n: WidgetNode = {
      id: `ai-visual-${++seq}`,
      type: w.type === 'BACKGROUND_REGION' ? ComponentType.TEXT : w.type,
      name: w.title,
      rect: {
        x: w.x,
        y: w.y,
        width: w.w,
        height: w.h,
        zIndex: w.z ?? (w.type === 'BACKGROUND_REGION' ? 0 : 5),
      },
      props,
      locked: false,
      visible: true,
    };
    n.style = { color: s.color ?? plan.canvas.foreground };
    if (s.background) n.style.backgroundColor = s.background;
    if (s.borderColor) n.style.border = `1px solid ${s.borderColor}`;
    if (s.fontSize) n.style.fontSize = `${s.fontSize}px`;
    if (s.align) n.style.textAlign = s.align;
    if (s.bold !== undefined) n.style.fontWeight = s.bold ? 700 : 400;
    // Data-driven components use the editor's static-data path, not __data or executable bindings.
    const data = (value: unknown) => {
      n.dataBinding = { staticData: structuredClone(value), fieldMap: {}, refreshInterval: 0 };
    };
    switch (w.type) {
      case 'PANEL':
        Object.assign(props, {
          title: w.title,
          headerTabs: w.tabs ?? [],
          activeTab: 0,
          borderColor: s.borderColor ?? plan.canvas.accent,
          glow: s.glow ?? false,
          icon: '',
        });
        n.children = w.children.map(map);
        break;
      case 'TOP_BAR':
        Object.assign(props, {
          title: w.title,
          subtitle: w.subtitle ?? '',
          tabs: w.tabs,
          activeIndex: w.activeIndex ?? 0,
          color,
          userName: '',
          showTools: false,
        });
        break;
      case 'NAV_TABS':
        Object.assign(props, { tabs: w.tabs, activeIndex: w.activeIndex ?? 0 });
        break;
      case 'TEXT':
      case 'BACKGROUND_REGION':
        Object.assign(props, {
          text: w.type === 'TEXT' ? w.text : `${w.title} · 需配置真实底图或三维模型`,
          color: s.color ?? plan.canvas.foreground,
          fontSize: s.fontSize ?? 14,
          align: s.align ?? 'center',
          bold: s.bold ?? false,
          glow: s.glow ?? false,
        });
        if (w.type === 'BACKGROUND_REGION')
          n.style.backgroundColor = s.background ?? plan.canvas.background;
        break;
      case 'METRIC_CARD':
        // MetricCard currently reads config.value, not its data prop: use the real property editor path.
        Object.assign(props, {
          title: w.title,
          value: w.value,
          unit: w.unit ?? '',
          trend: w.trend ?? 0,
          compact: w.compact ?? false,
          color,
          icon: '',
        });
        break;
      case 'CHART_LINE':
      case 'CHART_BAR':
      case 'CHART_PIE':
        Object.assign(props, {
          title: w.title,
          colors: w.colors ?? [plan.canvas.accent],
          legend: w.legend ?? true,
        });
        if (w.type === 'CHART_PIE')
          Object.assign(props, {
            nameField: 'name',
            valueField: 'value',
            doughnut: w.doughnut ?? false,
          });
        else
          Object.assign(props, {
            xField: 'name',
            yField: 'value',
            grid: { left: 44, right: 16, top: 44, bottom: 28 },
            ...(w.type === 'CHART_LINE'
              ? { smooth: w.smooth ?? false, area: w.area ?? false }
              : { horizontal: w.horizontal ?? false }),
          });
        data(w.data);
        break;
      case 'CHART_GAUGE':
        Object.assign(props, {
          title: w.title,
          value: w.value,
          max: w.max,
          unit: w.unit ?? '',
          color,
          valueField: 'value',
        });
        data([{ value: w.value }]);
        break;
      case 'TABLE':
        Object.assign(props, { columns: w.columns, rows: [], zebra: true, autoScroll: false });
        data(
          w.rows.map((row) =>
            Array.isArray(row)
              ? Object.fromEntries(w.columns.map((column, i) => [column.key, row[i]]))
              : row,
          ),
        );
        break;
      case 'ALERT_LIST':
        Object.assign(props, { items: [], autoScroll: false });
        data(w.alerts);
        break;
      case 'STAT_BLOCK':
        Object.assign(props, { items: w.items, compact: w.h < 110 });
        break;
    }
    return n;
  }
  return plan.widgets.map(map);
}
