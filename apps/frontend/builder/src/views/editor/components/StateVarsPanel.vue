<script setup lang="ts">
/**
 * 场景全局变量（stateVars）可视化管理面板。
 * 支持新增 / 编辑类型与初值 / 删除变量，以及一键添加多页切换预设（activePage）；
 * 修改后实时同步至 editorStore（纳入撤销栈），画布内 {{ expr }}、visibleExpr 与 ctx.vars 立即联动。
 */
import { computed, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import type { PageVariable } from '@dt/shared-types';
import { useEditorStore } from '@/stores/editor';
import { useToast } from '@/composables/useToast';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseNumberInput from '@/components/ui/BaseNumberInput.vue';
import BaseSelect from '@/components/ui/BaseSelect.vue';
import BaseSwitch from '@/components/ui/BaseSwitch.vue';
import BaseTextarea from '@/components/ui/BaseTextarea.vue';
import IconBase from '@/components/ui/IconBase.vue';

const store = useEditorStore();
const toast = useToast();
const { page, sceneId } = storeToRefs(store);

/** 与表达式求值器（state-expr.ts）冲突的保留字/禁用键，禁止作为变量名 */
const RESERVED_VAR_KEYS = new Set([
  'vars',
  'true',
  'false',
  'null',
  'undefined',
  '__proto__',
  'prototype',
  'constructor',
]);

const typeOptions = [
  { label: '文本', value: 'string' },
  { label: '数字', value: 'number' },
  { label: '布尔', value: 'boolean' },
  { label: 'JSON', value: 'object' },
];

function inferType(value: unknown): PageVariable['type'] {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'object' && value !== null) return 'object';
  return 'string';
}

function defaultForType(type: PageVariable['type']): unknown {
  if (type === 'number') return 0;
  if (type === 'boolean') return false;
  if (type === 'object') return {};
  return '';
}

/** 合并 page.variables 与仅存在于 page.stateVars 的键，确保所有全局变量可见可改 */
const variableList = computed<PageVariable[]>(() => {
  const byKey = new Map<string, PageVariable>();
  const rawVars = page.value.variables ?? [];
  const stateMap = page.value.stateVars ?? {};
  for (const item of rawVars) {
    if (!item?.key?.trim()) continue;
    const key = item.key.trim();
    const hasOverride = Object.prototype.hasOwnProperty.call(stateMap, key);
    byKey.set(key, {
      key,
      label: item.label,
      type: item.type ?? inferType(hasOverride ? stateMap[key] : item.defaultValue),
      defaultValue: hasOverride ? stateMap[key] : item.defaultValue,
    });
  }
  for (const [key, value] of Object.entries(stateMap)) {
    if (!key.trim() || byKey.has(key)) continue;
    byKey.set(key, {
      key,
      type: inferType(value),
      defaultValue: value,
    });
  }
  return Array.from(byKey.values());
});

// -------------------------------------------------------------- 新增变量表单
const showAddForm = ref(false);
const draftKey = ref('');
const draftLabel = ref('');
const draftType = ref<PageVariable['type']>('string');
const draftValue = ref('');
const formError = ref('');
const jsonDrafts = ref<Record<string, string>>({});
const jsonErrors = ref<Record<string, string>>({});
/** 记录刚由本地 JSON 框提交的序列化值，避免回写覆盖正在输入的文本导致跳光标 */
const lastCommittedJson = new Map<string, string>();

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value === undefined ? {} : value, null, 2);
  } catch {
    return '{}';
  }
}

watch(sceneId, () => {
  jsonDrafts.value = {};
  jsonErrors.value = {};
  lastCommittedJson.clear();
});

watch(
  variableList,
  (list) => {
    const activeKeys = new Set<string>();
    for (const item of list) {
      if (item.type !== 'object') {
        delete jsonDrafts.value[item.key];
        delete jsonErrors.value[item.key];
        lastCommittedJson.delete(item.key);
        continue;
      }
      activeKeys.add(item.key);
      const serialized = formatJson(item.defaultValue);
      if (lastCommittedJson.get(item.key) === serialized && item.key in jsonDrafts.value) {
        continue;
      }
      // 外部变更（含撤销/重做/切换类型）刷新草稿并清除过时错误
      jsonDrafts.value[item.key] = serialized;
      delete jsonErrors.value[item.key];
      lastCommittedJson.set(item.key, serialized);
    }
    for (const key of Object.keys(jsonDrafts.value)) {
      if (!activeKeys.has(key)) {
        delete jsonDrafts.value[key];
        delete jsonErrors.value[key];
        lastCommittedJson.delete(key);
      }
    }
  },
  { immediate: true, deep: true },
);

function parseRawValue(
  type: PageVariable['type'],
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (type === 'string') return { ok: true, value: raw };
  if (type === 'number') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: 0 };
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { ok: false, error: '请输入合法数字' };
    return { ok: true, value: num };
  }
  if (type === 'boolean') {
    const lower = raw.trim().toLowerCase();
    return { ok: true, value: lower === 'true' || lower === '1' };
  }
  try {
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: 'JSON 格式无效' };
  }
}

function submitAdd(): void {
  const key = draftKey.value.trim();
  if (!key) {
    formError.value = '请输入变量名';
    return;
  }
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)) {
    formError.value = '变量名仅支持字母、数字、下划线，且不能以数字开头';
    return;
  }
  if (RESERVED_VAR_KEYS.has(key)) {
    formError.value = `「${key}」为保留关键字，请更换变量名`;
    return;
  }
  if (variableList.value.some((v) => v.key === key)) {
    formError.value = `变量「${key}」已存在，请在下方列表直接修改`;
    return;
  }
  const parsed = parseRawValue(draftType.value, draftValue.value);
  if (!parsed.ok) {
    formError.value = parsed.error;
    return;
  }
  store.upsertStateVar({
    key,
    label: draftLabel.value.trim() || undefined,
    type: draftType.value,
    defaultValue: parsed.value,
  });
  draftKey.value = '';
  draftLabel.value = '';
  draftType.value = 'string';
  draftValue.value = '';
  formError.value = '';
  showAddForm.value = false;
}

function addMultiPagePreset(): void {
  if (!variableList.value.some((v) => v.key === 'activePage')) {
    const ok = store.upsertStateVar({
      key: 'activePage',
      label: '当前页面/专题',
      type: 'string',
      defaultValue: '综合总览',
    });
    if (ok) toast.success('已添加多页变量 activePage');
  } else {
    toast.info('变量 activePage 已存在');
  }
}

function onTypeChange(item: PageVariable, nextType: string | number | null): void {
  if (
    nextType !== 'string' &&
    nextType !== 'number' &&
    nextType !== 'boolean' &&
    nextType !== 'object'
  ) {
    return;
  }
  delete jsonErrors.value[item.key];
  store.upsertStateVar({
    ...item,
    type: nextType,
    defaultValue: defaultForType(nextType),
  });
}

function onValueChange(item: PageVariable, value: unknown): void {
  store.setStateVarValue(item.key, value);
}

function onJsonInput(item: PageVariable, raw: string): void {
  jsonDrafts.value[item.key] = raw;
  const trimmed = raw.trim();
  if (!trimmed) {
    jsonErrors.value[item.key] = '请输入合法 JSON（如 {} 或 []）';
    return;
  }
  try {
    const parsed = JSON.parse(trimmed);
    delete jsonErrors.value[item.key];
    lastCommittedJson.set(item.key, formatJson(parsed));
    store.setStateVarValue(item.key, parsed);
  } catch {
    jsonErrors.value[item.key] = 'JSON 格式无效，已保留上一次有效值';
  }
}

async function copyExpression(key: string): Promise<void> {
  const expr = `{{ ${key} }}`;
  try {
    await navigator.clipboard?.writeText(expr);
    toast.success(`已复制 ${expr}`);
  } catch {
    toast.info(`可在属性中粘贴：${expr}`);
  }
}

function removeVar(key: string): void {
  delete jsonDrafts.value[key];
  delete jsonErrors.value[key];
  lastCommittedJson.delete(key);
  store.removeStateVar(key);
}
</script>

<template>
  <section class="cfg-block state-vars-panel" data-testid="state-vars-panel">
    <div class="sv-head">
      <h4>场景全局变量 (stateVars)</h4>
      <div class="sv-head-actions">
        <BaseButton
          type="ghost"
          size="sm"
          title="添加多页切换默认变量 activePage"
          @click="addMultiPagePreset"
        >
          多页预设
        </BaseButton>
        <BaseButton type="ghost" size="sm" icon="plus" @click="showAddForm = !showAddForm">
          新增
        </BaseButton>
      </div>
    </div>

    <p class="sv-hint">
      组件属性支持
      <code>&#123;&#123; 变量名 &#125;&#125;</code>
      ，脚本读取
      <code>ctx.vars.变量名</code>
      ，编辑此处可实时预览联动效果。
    </p>

    <div v-if="showAddForm" class="sv-add-form" data-testid="state-var-add-form">
      <div class="sv-row">
        <BaseInput
          v-model="draftKey"
          size="sm"
          placeholder="变量名（如 activePage）"
          class="flex1"
        />
        <BaseSelect
          :model-value="draftType"
          :options="typeOptions"
          size="sm"
          class="sv-type-sel"
          @update:model-value="(v) => (draftType = String(v ?? 'string') as PageVariable['type'])"
        />
      </div>
      <div class="sv-row">
        <BaseInput v-model="draftLabel" size="sm" placeholder="中文说明（可选）" class="flex1" />
        <BaseInput
          v-model="draftValue"
          size="sm"
          :placeholder="
            draftType === 'boolean'
              ? 'true / false'
              : draftType === 'object'
                ? 'JSON，如 {}'
                : '初始值'
          "
          class="flex1"
        />
      </div>
      <p v-if="formError" class="sv-error" role="alert">{{ formError }}</p>
      <div class="sv-form-actions">
        <BaseButton size="sm" type="primary" @click="submitAdd">确认添加</BaseButton>
        <BaseButton size="sm" type="ghost" @click="showAddForm = false">取消</BaseButton>
      </div>
    </div>

    <div v-if="!variableList.length" class="sv-empty">
      暂无全局变量，点击「新增」或「多页预设」开始配置。
    </div>

    <div v-else class="sv-list">
      <div v-for="item in variableList" :key="item.key" class="sv-item" :data-var-key="item.key">
        <div class="sv-item-head">
          <div class="sv-key-wrap">
            <code class="sv-key">{{ item.key }}</code>
            <span v-if="item.label" class="sv-label">{{ item.label }}</span>
          </div>
          <div class="sv-item-ops">
            <button
              type="button"
              class="sv-copy-btn"
              :title="`复制 {{ ${item.key} }}`"
              @click="copyExpression(item.key)"
            >
              &#123;&#123; &#125;&#125;
            </button>
            <IconBase
              name="trash"
              :size="14"
              class="sv-del-btn"
              title="删除变量"
              @click="removeVar(item.key)"
            />
          </div>
        </div>

        <div class="sv-row">
          <BaseSelect
            :model-value="item.type"
            :options="typeOptions"
            size="sm"
            class="sv-type-sel"
            @update:model-value="(v) => onTypeChange(item, v)"
          />
          <BaseInput
            v-if="item.type === 'string'"
            :model-value="String(item.defaultValue ?? '')"
            size="sm"
            class="flex1"
            placeholder="字符串值"
            @update:model-value="(v) => onValueChange(item, String(v ?? ''))"
          />
          <BaseNumberInput
            v-else-if="item.type === 'number'"
            :model-value="Number(item.defaultValue ?? 0)"
            size="sm"
            class="flex1"
            @update:model-value="(v: number) => onValueChange(item, v)"
          />
          <div v-else-if="item.type === 'boolean'" class="sv-bool-wrap flex1">
            <BaseSwitch
              :model-value="Boolean(item.defaultValue)"
              size="sm"
              @update:model-value="(v: boolean) => onValueChange(item, v)"
            />
            <span>{{ item.defaultValue ? 'true' : 'false' }}</span>
          </div>
        </div>
        <div v-if="item.type === 'object'" class="sv-json-wrap">
          <BaseTextarea
            :model-value="jsonDrafts[item.key] ?? formatJson(item.defaultValue)"
            :rows="3"
            @update:model-value="(v) => onJsonInput(item, String(v ?? ''))"
          />
          <p v-if="jsonErrors[item.key]" class="sv-error" role="alert">
            {{ jsonErrors[item.key] }}
          </p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.state-vars-panel {
  border: 1px solid #eef1f5;
  border-radius: 8px;
  padding: 10px;
  margin-bottom: 12px;
}
.sv-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
}
.sv-head h4 {
  margin: 0;
  font-size: 13px;
  color: #425466;
}
.sv-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.sv-hint {
  margin: 0 0 8px;
  font-size: 11px;
  line-height: 1.5;
  color: #868e96;
}
.sv-hint code {
  background: #f1f5f9;
  color: #0f766e;
  padding: 0 4px;
  border-radius: 3px;
}
.sv-add-form {
  background: #f8fafc;
  border: 1px dashed #cbd5e1;
  border-radius: 6px;
  padding: 8px;
  margin-bottom: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sv-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sv-type-sel {
  width: 78px;
  flex-shrink: 0;
}
.flex1 {
  flex: 1;
  min-width: 0;
}
.sv-form-actions {
  display: flex;
  gap: 6px;
}
.sv-empty {
  font-size: 12px;
  color: #94a3b8;
  padding: 6px 0;
}
.sv-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sv-item {
  border: 1px solid #eef1f5;
  border-radius: 6px;
  padding: 8px;
  background: #fafcff;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sv-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.sv-key-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.sv-key {
  font-size: 12px;
  font-weight: 600;
  color: #0369a1;
  background: #e0f2fe;
  padding: 1px 5px;
  border-radius: 4px;
}
.sv-label {
  font-size: 11px;
  color: #64748b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sv-item-ops {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.sv-copy-btn {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #475569;
  font-size: 10px;
  border-radius: 4px;
  padding: 1px 4px;
  cursor: pointer;
}
.sv-copy-btn:hover {
  border-color: #0ea5e9;
  color: #0284c7;
}
.sv-del-btn {
  color: #adb5bd;
  cursor: pointer;
}
.sv-del-btn:hover {
  color: #e03131;
}
.sv-bool-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #495057;
}
.sv-json-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sv-error {
  margin: 0;
  font-size: 11px;
  color: #dc2626;
}
</style>
