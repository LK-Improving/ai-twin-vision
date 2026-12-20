<script setup lang="ts">
import { computed, provide, type Component } from 'vue';
import type { WidgetNode } from '@dt/shared-types';
defineOptions({ name: 'WidgetRenderer' });
import { ComponentType, resolveDataBindingMode } from '@dt/shared-types';
import { getWidget } from '../registry';
import { evaluateVisibleExpr, resolveTemplateProps } from './state-expr';

const props = withDefaults(
  defineProps<{
    node: WidgetNode;
    runtime?: boolean;
    data?: unknown;
    /**
     * 由父容器（编辑器命中区）提供位置与尺寸时置 true：组件铺满父级，
     * 不再按 rect 自定位。避免父容器与自身各定位一次导致 rect 被叠加两遍（错位）。
     * 预览层保持 false，按设计坐标 rect 绝对定位。
     */
    fill?: boolean;
    bindingData?: ReadonlyMap<string, unknown>;
    bindingErrors?: ReadonlyMap<string, string>;
    /** 场景级全局变量，用于解析组件属性中的 `{{ expr }}` 表达式 */
    stateVars?: Record<string, unknown>;
    /** 缩略图等静态预览传 false，避免创建 WebGL 上下文。缺省必须为 true，布尔属性默认会变成 false。 */
    live?: boolean;
  }>(),
  {
    live: true,
    data: undefined,
    bindingData: undefined,
    bindingErrors: undefined,
    stateVars: undefined,
  },
);

provide(
  'dt-widget-runtime',
  computed(() => props.runtime === true),
);
provide(
  'dt-widget-live',
  computed(() => props.live !== false),
);

/** 查注册表拿到组件定义 */
const def = computed(() => getWidget(props.node.type));
const comp = computed<Component | undefined>(() => def.value?.component);

/** 合并默认属性与节点属性，并响应式求值 `{{ expr }}` 表达式 */
const mergedProps = computed<Record<string, unknown>>(() => {
  const base = def.value?.defaultProps ?? {};
  const combined = { ...base, ...(props.node.props ?? {}) };
  return props.stateVars ? resolveTemplateProps(combined, props.stateVars) : combined;
});

/** 编辑态使用节点自身静态数据；运行态数据由 DataRuntime 映射和转换。 */
const widgetData = computed(() => {
  const binding = props.node.dataBinding;
  let value = props.bindingData?.has(props.node.id)
    ? props.bindingData.get(props.node.id)
    : props.data;
  if (
    !props.runtime &&
    value === undefined &&
    binding &&
    resolveDataBindingMode(binding) === 'static'
  ) {
    value = binding.staticData;
    if (binding.fieldMap && Object.keys(binding.fieldMap).length) {
      const mapped: Record<string, unknown> = {};
      for (const [key, path] of Object.entries(binding.fieldMap)) {
        let current: unknown = value;
        for (const part of path
          .replace(/\[(\d+)\]/g, '.$1')
          .split('.')
          .filter(Boolean)) {
          current = current == null ? undefined : (current as Record<string, unknown>)[part];
        }
        mapped[key] = current;
      }
      value = mapped;
    }
  }
  // dataFields 的 data 是组件整个 data prop，而非传给组件的包装对象。
  if (
    binding?.fieldMap?.data &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'data' in value
  ) {
    return (value as Record<string, unknown>).data;
  }
  return value;
});

/** 基于 stateVars 与 node.visibleExpr 判定当前节点是否应显示 */
const exprVisible = computed(() => evaluateVisibleExpr(props.node.visibleExpr, props.stateVars));

/** 由 rect 生成绝对定位样式，并叠加 style 覆盖与 visible */
const style = computed<Record<string, string>>(() => {
  const r = props.node.rect ?? { x: 0, y: 0, width: 100, height: 100 };
  // fill=true：父级命中区已按 rect 定位，这里铺满父级即可；否则按 rect 自定位。
  const s: Record<string, string> = props.fill
    ? { position: 'absolute', inset: '0', zIndex: String(r.zIndex ?? 1) }
    : {
        position: 'absolute',
        left: `${r.x}px`,
        top: `${r.y}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
        zIndex: String(r.zIndex ?? 1),
      };
  if (r.rotate) s.transform = `rotate(${r.rotate}deg)`;
  if (props.node.visible === false || (props.runtime && !exprVisible.value)) {
    s.display = 'none';
  }
  const override = props.node.style ?? {};
  for (const [k, v] of Object.entries(override)) s[k] = String(v);
  return s;
});

/** 仅容器类组件（PanelBox）渲染子节点 */
const hasContainerChildren = computed(
  () => props.node.type === ComponentType.PANEL && !!props.node.children?.length,
);
</script>

<template>
  <div
    v-if="comp"
    :style="style"
    class="dt-widget"
    :class="{ 'dt-widget--cond-hidden': !runtime && !exprVisible }"
  >
    <component :is="comp" :config="mergedProps" :data="widgetData">
      <template v-if="hasContainerChildren">
        <div
          v-for="child in node.children"
          :key="child.id"
          class="dt-widget-child-slot"
          :data-node-id="runtime ? child.id : undefined"
        >
          <WidgetRenderer
            :node="child"
            :runtime="runtime"
            :live="live"
            :data="runtime ? child.props?.__data : undefined"
            :binding-data="bindingData"
            :binding-errors="bindingErrors"
            :state-vars="stateVars"
          />
        </div>
      </template>
    </component>
    <span
      v-if="!runtime && !exprVisible"
      class="dt-widget__cond-badge"
      :title="`条件显隐为假：${node.visibleExpr}`"
    >
      条件隐藏
    </span>
    <span
      v-if="bindingErrors?.has(node.id)"
      class="dt-widget__script-error"
      :title="bindingErrors.get(node.id)"
      :aria-label="bindingErrors.get(node.id)"
    >
      脚本错误
    </span>
  </div>
  <div v-else :style="style" class="dt-widget dt-widget--missing">
    未知组件类型：{{ node.type }}
  </div>
</template>

<style scoped>
.dt-widget {
  box-sizing: border-box;
}
.dt-widget-child-slot {
  display: contents;
}
.dt-widget--cond-hidden {
  opacity: 0.35;
}
.dt-widget__cond-badge {
  position: absolute;
  top: 2px;
  left: 2px;
  z-index: 2;
  padding: 1px 6px;
  border-radius: 3px;
  background: rgba(15, 23, 42, 0.82);
  border: 1px dashed rgba(148, 163, 184, 0.7);
  color: #cbd5e1;
  font: 11px/1.5 sans-serif;
  pointer-events: none;
}
.dt-widget__script-error {
  position: absolute;
  top: 2px;
  right: 2px;
  z-index: 2;
  padding: 2px 5px;
  border-radius: 3px;
  background: #7f1d1d;
  color: white;
  font: 11px/1.5 sans-serif;
  pointer-events: auto;
}
.dt-widget--missing {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ff7a45;
  font-size: 12px;
  background: rgba(255, 122, 69, 0.1);
  border: 1px dashed rgba(255, 122, 69, 0.5);
}
</style>
