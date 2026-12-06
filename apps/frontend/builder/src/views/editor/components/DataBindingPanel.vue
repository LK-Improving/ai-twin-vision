<script setup lang="ts">
/**
 * 数据绑定面板：为选中的 2D 节点配置数据源 / 设备属性 / 静态数据、
 * 字段映射、刷新间隔与转换脚本，并提供「预览数据」能力。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { DataRuntime } from '@/views/preview/runtime/data-runtime';
import { http } from '@/services/request';
import { storeToRefs } from 'pinia';
import { useEditorStore } from '@/stores/editor';
import { getWidget } from '@dt/widgets';
import { CodeEditor } from '@dt/code-editor';
import {
  ComponentType,
  resolveDataBindingMode,
  type DataBinding,
  type DataBindingMode,
  type WidgetNode,
} from '@dt/shared-types';
import BaseSelect from '@/components/ui/BaseSelect.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseTextarea from '@/components/ui/BaseTextarea.vue';
import BaseNumberInput from '@/components/ui/BaseNumberInput.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import { useToast } from '@/composables/useToast';
import BaseSwitch from '@/components/ui/BaseSwitch.vue';
import { deepClone } from '@/views/editor/utils/object';
import EmptyState from '@/components/ui/EmptyState.vue';

const modeOptions: Array<{ value: DataBindingMode; label: string }> = [
  { value: 'static', label: '静态 JSON' },
  { value: 'script', label: 'JS 脚本' },
  { value: 'dataSource', label: '远程数据源' },
  { value: 'device', label: 'IoT 设备' },
];

const store = useEditorStore();
const toast = useToast();
const { selectedNode, dataSources } = storeToRefs(store);

const node = computed<WidgetNode | null>(() =>
  selectedNode.value?.kind === '2D' ? (selectedNode.value.data as WidgetNode) : null,
);

/** 组件可接收的数据字段（用于字段映射表行） */
const dataFields = computed(() => {
  if (!node.value) return [];
  const def = getWidget(node.value.type);
  return def?.configSchema.dataFields ?? [];
});

/** 本地可编辑副本 */
const binding = ref<DataBinding>(emptyBinding());
function emptyBinding(): DataBinding {
  return { fieldMap: {}, refreshInterval: 0 };
}
function reload(): void {
  const current = node.value;
  binding.value = deepClone(current?.dataBinding ?? emptyBinding());
  // 旧场景的图表数据保存在 props.data，首次编辑时才写入静态绑定。
  if (
    binding.value.staticData === undefined &&
    resolveDataBindingMode(binding.value) === 'static' &&
    dataFields.value.some((field) => field.key === 'data') &&
    current?.props?.data !== undefined
  ) {
    binding.value.staticData = deepClone(current.props.data);
  }
}
watch(
  () => [node.value?.id, node.value?.dataBinding, node.value?.props?.data],
  () => reload(),
  { immediate: true, deep: true },
);

function commit(): void {
  if (!node.value) return;
  store.updateNode(node.value.id, { dataBinding: deepClone(binding.value) }, 'data');
}

const dsOptions = computed(() => dataSources.value.map((d) => ({ label: d.name, value: d.id })));
const mode = computed(() => resolveDataBindingMode(binding.value));
const canvasError = computed(() =>
  node.value ? store.scriptCanvasErrors.get(node.value.id) : undefined,
);

function setMode(value: string | number | null): void {
  const next = modeOptions.find((option) => option.value === value)?.value;
  if (!next || next === mode.value) return;
  binding.value.mode = next;
  commit();
}

function insertTemplate(template: 'clock' | 'counter' | 'stateVar'): void {
  const key = node.value?.type === ComponentType.METRIC_CARD ? 'value' : 'text';
  if (template === 'clock') {
    binding.value.script = `return { ${key}: formatDate(ctx.now, 'YYYY-MM-DD HH:mm:ss') };`;
    binding.value.refreshInterval = 1000;
  } else if (template === 'counter') {
    binding.value.script = `return { ${key}: (ctx.prev?.${key} ?? 0) + 1 };`;
    binding.value.refreshInterval = 1000;
  } else {
    const firstVar = Object.keys(store.resolvedStateVars)[0] ?? 'activePage';
    binding.value.script = `return { ${key}: String(ctx.vars.${firstVar} ?? '默认') };`;
    binding.value.refreshInterval = 0;
  }
  commit();
}

const staticText = ref('');
const staticError = ref('');
watch(
  () => node.value?.id,
  () => {
    staticText.value = JSON.stringify(binding.value.staticData ?? {}, null, 2);
    staticError.value = '';
  },
);
const staticExample = computed(() => {
  const field = dataFields.value.find((item) => item.key === 'data');
  if (field?.type === 'array') return '[{"name":"一月","value":120},{"name":"二月","value":180}]';
  if (field?.type === 'object') return '{"value":120,"trend":5}';
  return '{}';
});
watch(
  () => binding.value.staticData,
  (v) => {
    staticText.value = JSON.stringify(v ?? {}, null, 2);
    staticError.value = '';
  },
  { immediate: true },
);

function onStaticInput(raw: string): void {
  staticText.value = raw;
  try {
    binding.value.staticData = JSON.parse(raw);
    staticError.value = '';
    commit();
  } catch {
    staticError.value = 'JSON 格式无效，请修正后再预览；已保留上一次有效数据。';
  }
}

function setFieldMap(key: string, path: string): void {
  if (!binding.value.fieldMap) binding.value.fieldMap = {};
  if (path) binding.value.fieldMap[key] = path;
  else delete binding.value.fieldMap[key];
  commit();
}

const previewResult = ref('');
const previewError = ref('');
const previewing = ref(false);
let trial: DataRuntime | undefined;

function clearTrial(): void {
  trial?.dispose();
  trial = undefined;
  previewing.value = false;
  previewResult.value = '';
  previewError.value = '';
}
watch(() => [node.value?.id, binding.value], clearTrial, { deep: true });
onBeforeUnmount(clearTrial);

async function preview(): Promise<void> {
  if (!node.value) return;
  if (mode.value === 'static' && staticError.value) {
    toast.error(staticError.value);
    return;
  }
  clearTrial();
  const sample: WidgetNode = { ...node.value, props: {}, dataBinding: deepClone(binding.value) };
  let failure = '';
  const runtime = new DataRuntime({
    nodes: new Map([[sample.id, sample]]),
    request: (url, method, body) => (method === 'POST' ? http.post(url, body) : http.get(url)),
    getVars: () => store.resolvedStateVars,
    onError: (_, error) => {
      failure = error.message;
    },
  });
  trial = runtime;
  previewing.value = true;
  try {
    await runtime.refresh(sample);
    if (trial !== runtime) return;
    previewError.value = failure;
    if (!failure) previewResult.value = JSON.stringify(sample.props.__data ?? null, null, 2);
  } finally {
    runtime.dispose();
    if (trial === runtime) {
      trial = undefined;
      previewing.value = false;
    }
  }
}
</script>

<template>
  <div class="data-panel">
    <EmptyState v-if="!node" text="请选择一个组件以配置数据绑定" />

    <template v-else>
      <div class="dp-section">
        <h4>数据来源</h4>
        <div class="dp-row">
          <span>绑定模式</span>
          <BaseSelect
            :model-value="mode"
            :options="modeOptions"
            size="sm"
            class="flex1"
            @update:model-value="setMode"
          />
        </div>
        <div v-if="mode === 'dataSource'" class="dp-row">
          <span>数据源</span>
          <BaseSelect
            :model-value="binding.dataSourceId ?? ''"
            :options="dsOptions"
            placeholder="选择数据源"
            size="sm"
            class="flex1"
            @update:model-value="
              (v: string | number | null) => {
                binding.dataSourceId = String(v ?? '');
                commit();
              }
            "
          />
        </div>
        <div class="dp-row" v-if="mode === 'device'">
          <span>设备属性</span>
          <BaseInput
            :model-value="binding.deviceId ?? ''"
            placeholder="设备 ID"
            size="sm"
            class="flex1"
            @update:model-value="
              (v: string | number | null) => {
                binding.deviceId = String(v ?? '');
                commit();
              }
            "
          />
        </div>
        <div class="dp-row" v-if="mode === 'device'">
          <span>属性编码</span>
          <BaseInput
            :model-value="binding.propertyCode ?? ''"
            placeholder="propertyCode"
            size="sm"
            class="flex1"
            @update:model-value="
              (v: string | number | null) => {
                binding.propertyCode = String(v ?? '');
                commit();
              }
            "
          />
        </div>
      </div>

      <div v-if="mode === 'script'" class="dp-section">
        <h4>JS 脚本</h4>
        <div class="dp-row dp-tpl-row">
          <BaseButton size="sm" @click="insertTemplate('clock')">实时时钟</BaseButton>
          <BaseButton size="sm" @click="insertTemplate('counter')">递增计数</BaseButton>
          <BaseButton size="sm" @click="insertTemplate('stateVar')">全局变量</BaseButton>
        </div>
        <CodeEditor
          :key="`script-${node.id}`"
          data-testid="data-script-editor"
          aria-label="JS 脚本编辑器"
          :model-value="binding.script ?? ''"
          language="javascript"
          height="156px"
          placeholder="return { text: formatDate(ctx.now) };"
          @update:model-value="
            (v) => {
              binding.script = v;
              commit();
            }
          "
        />
        <p class="dp-example">
          使用 return 返回数据。可用
          ctx.now、ctx.prev、ctx.vars、formatDate；不支持网络或跨组件访问。
        </p>
        <label class="dp-row">
          <BaseSwitch v-model="store.scriptCanvasEnabled" />
          在编辑画布实时执行脚本（当前场景）
        </label>
        <p v-if="canvasError" class="dp-error" role="alert">画布：{{ canvasError }}</p>
      </div>

      <div v-if="mode === 'static'" class="dp-section">
        <h4>静态数据</h4>
        <BaseTextarea :model-value="staticText" :rows="5" @update:model-value="onStaticInput" />
        <p v-if="staticError" class="dp-error" role="alert">{{ staticError }}</p>
        <p class="dp-example">
          数据示例：
          <code>{{ staticExample }}</code>
        </p>
        <p class="dp-example">图表字段名称可在组件属性中调整；配置字段映射时请填写数据字段路径。</p>
      </div>

      <div class="dp-section">
        <h4>字段映射（组件字段 ← 数据字段路径）</h4>
        <table class="map-table" v-if="dataFields.length">
          <thead>
            <tr>
              <th>组件字段</th>
              <th>数据字段路径（a.b[0].c）</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="f in dataFields" :key="f.key">
              <td>
                {{ f.label }}
                <small>{{ f.key }}</small>
              </td>
              <td>
                <BaseInput
                  :model-value="binding.fieldMap?.[f.key] ?? ''"
                  placeholder="如 data.list"
                  size="sm"
                  @update:model-value="
                    (v: string | number | null) => setFieldMap(f.key, String(v ?? ''))
                  "
                />
              </td>
            </tr>
          </tbody>
        </table>
        <EmptyState v-else text="该组件不支持数据字段映射" />
      </div>

      <div class="dp-section">
        <h4>刷新与转换</h4>
        <div v-if="mode !== 'static'" class="dp-row">
          <span>刷新间隔(ms)</span>
          <BaseNumberInput
            :model-value="binding.refreshInterval ?? 0"
            :min="0"
            :step="500"
            class="flex1"
            @update:model-value="
              (v: number) => {
                binding.refreshInterval = v;
                commit();
              }
            "
          />
          <span class="dp-tip">
            {{
              mode === 'script'
                ? '0 = 执行一次；周期至少 200ms'
                : mode === 'device'
                  ? '0 = 仅推送'
                  : '0 = 查询一次'
            }}
          </span>
        </div>
        <div v-if="mode !== 'script'" class="dp-row col">
          <span>转换脚本（沙箱执行，入参 data）</span>
          <CodeEditor
            :key="`transform-${node.id}`"
            data-testid="transform-script-editor"
            aria-label="转换脚本编辑器"
            :model-value="binding.transformScript ?? ''"
            language="javascript"
            height="120px"
            placeholder="return { list: data.items.map(i => ({ ...i })) };"
            @update:model-value="
              (v) => {
                binding.transformScript = v;
                commit();
              }
            "
          />
        </div>
        <BaseButton type="primary" size="sm" icon="play" :loading="previewing" @click="preview">
          预览数据
        </BaseButton>
        <p v-if="previewError" class="dp-error" role="alert">执行错误：{{ previewError }}</p>
        <BaseTextarea
          v-if="previewResult"
          :model-value="previewResult"
          :rows="6"
          readonly
          class="preview-box"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.data-panel {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dp-section {
  border: 1px solid #eef1f5;
  border-radius: 8px;
  padding: 10px;
  margin-bottom: 12px;
}
.dp-section h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: #425466;
}
.dp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 13px;
  color: #495057;
}
.dp-row.col {
  flex-direction: column;
  align-items: stretch;
}
.dp-tpl-row {
  flex-wrap: wrap;
}
.dp-row > span:first-child {
  width: 84px;
  flex-shrink: 0;
}
.flex1 {
  flex: 1;
}
.dp-error {
  color: #dc2626;
  font-size: 12px;
}
.dp-example {
  color: #64748b;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.dp-tip {
  font-size: 11px;
  color: #adb5bd;
  white-space: nowrap;
}
.map-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.map-table th,
.map-table td {
  border: 1px solid #eef1f5;
  padding: 4px 6px;
  text-align: left;
}
.map-table small {
  color: #adb5bd;
}
.preview-box {
  margin-top: 8px;
  font-family: monospace;
}
</style>
