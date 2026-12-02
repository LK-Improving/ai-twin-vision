<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  type CreateDeviceRequest,
  type DeviceItem,
  type DeviceProtocol,
  type DeviceQuery,
} from '@dt/shared-types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseSelect from '@/components/ui/BaseSelect.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import BaseTable, { type TableColumn } from '@/components/ui/BaseTable.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import StatusBadge from '@/components/StatusBadge.vue';
import IconBase from '@/components/ui/IconBase.vue';
import { useToast } from '@/composables/useToast';
import { useConfirm } from '@/composables/useConfirm';
import { usePagination } from '@/composables/usePagination';
import { createDeviceApi, deleteDeviceApi, getDevicesApi } from '@/services/api/device';
import { realtime } from '@/services/realtime';
import { formatDateTime } from '@/utils/format';

const toast = useToast();
const { confirm } = useConfirm();
const { page, limit, total, onChangePage, onChangeLimit } = usePagination({ limit: 20 });

const loading = ref(false);
const error = ref<string | null>(null);
const list = ref<DeviceItem[]>([]);
const filterProtocol = ref('');

const protocolOptions: Array<{ label: string; value: DeviceProtocol }> = [
  { label: 'MQTT', value: 'MQTT' as DeviceProtocol },
  { label: 'OPC-UA', value: 'OPC_UA' as DeviceProtocol },
  { label: 'Modbus', value: 'MODBUS' as DeviceProtocol },
  { label: 'HTTP', value: 'HTTP' as DeviceProtocol },
];

const columns: TableColumn[] = [
  { key: 'deviceCode', title: '设备编码', width: 160 },
  { key: 'deviceName', title: '设备名称' },
  { key: 'deviceType', title: '设备类型', width: 120 },
  { key: 'protocol', title: '接入协议', width: 100, align: 'center' },
  { key: 'status', title: '在线状态', width: 100, align: 'center' },
  { key: 'realtime', title: '实时遥测 / 错误状态', width: 220 },
  { key: 'lastOnlineAt', title: '最后在线', width: 165 },
  { key: 'actions', title: '操作', width: 80, align: 'center' },
];

/** 各协议的连接配置字段 */
const PROTOCOL_FIELDS: Record<
  string,
  Array<{ key: string; label: string; placeholder?: string; numeric?: boolean }>
> = {
  MQTT: [
    { key: 'clientId', label: 'Client ID' },
    { key: 'topic', label: '上报主题', placeholder: 'device/+/telemetry' },
    { key: 'qos', label: 'QoS', placeholder: '1', numeric: true },
  ],
  'OPC-UA': [
    { key: 'nodeId', label: 'Node ID', placeholder: 'ns=2;s=Device1.Temperature' },
    { key: 'samplingInterval', label: '采样间隔(ms)', placeholder: '1000', numeric: true },
  ],
  MODBUS: [
    { key: 'host', label: '主机地址', placeholder: '127.0.0.1' },
    { key: 'port', label: 'TCP 端口', placeholder: '5020', numeric: true },
    { key: 'slaveId', label: '从站 ID (Unit ID)', placeholder: '1', numeric: true },
    {
      key: 'functionCode',
      label: '只读功能码',
      placeholder: '3（FC03）或 4（FC04）',
      numeric: true,
    },
    { key: 'register', label: '寄存器地址', placeholder: '40001 或 0' },
    { key: 'propertyCode', label: '映射属性编码', placeholder: 'temperature' },
    {
      key: 'dataType',
      label: '数据类型',
      placeholder: 'uint16 / int16 / uint32 / int32 / float32',
    },
    { key: 'scale', label: '缩放系数', placeholder: '0.1', numeric: true },
    { key: 'pollIntervalMs', label: '轮询周期(ms)', placeholder: '2000', numeric: true },
  ],
  HTTP: [{ key: 'endpoint', label: '上报地址', placeholder: 'https://...' }],
};

/** 设备最新遥测点缓存：deviceId -> { propertyCode: value } */
const latestTelemetry = reactive<Record<string, Record<string, number>>>({});
let subscribedIds: string[] = [];
const realtimeUnsubs: Array<() => void> = [];
let disposed = false;
let fetchSeq = 0;

function syncRealtimeSubscriptions(nextIds: string[]): void {
  const prevSet = new Set(subscribedIds);
  const nextSet = new Set(nextIds);
  const toUnsub = subscribedIds.filter((id) => !nextSet.has(id));
  const toSub = nextIds.filter((id) => !prevSet.has(id));
  if (toUnsub.length > 0) realtime.unsubscribeDevices(toUnsub);
  if (toSub.length > 0) realtime.subscribeDevices(toSub);
  subscribedIds = nextIds;
}

function formatLatestPoints(deviceId: string): string {
  const map = latestTelemetry[deviceId];
  if (!map) return '';
  return Object.entries(map)
    .map(([code, val]) => `${code}: ${val}`)
    .join(' / ');
}

async function fetchList(): Promise<void> {
  const seq = ++fetchSeq;
  loading.value = true;
  error.value = null;
  try {
    const params: DeviceQuery = {
      page: page.value,
      limit: limit.value,
      protocol: filterProtocol.value || undefined,
    };
    const res = await getDevicesApi(params);
    // 防止组件已卸载或并发筛选旧响应回写列表并向全局单例泄漏幽灵订阅
    if (disposed || seq !== fetchSeq) return;
    list.value = res.dataList;
    total.value = res.total;
    syncRealtimeSubscriptions(res.dataList.map((d) => d.id));
  } catch (e) {
    if (disposed || seq !== fetchSeq) return;
    error.value = e instanceof Error ? e.message : '加载设备失败';
    list.value = [];
    total.value = 0;
    syncRealtimeSubscriptions([]);
  } finally {
    if (!disposed && seq === fetchSeq) {
      loading.value = false;
    }
  }
}

/* ------------------------------ 新增设备 ------------------------------ */

const dialogVisible = ref(false);
const saving = ref(false);
const form = reactive<CreateDeviceRequest>({
  deviceCode: '',
  deviceName: '',
  deviceType: '',
  protocol: 'MQTT' as DeviceProtocol,
  connectionConfig: {},
});
const configDraft = reactive<Record<string, string>>({});

watch(
  () => form.protocol,
  (p) => {
    Object.keys(configDraft).forEach((k) => delete configDraft[k]);
    (PROTOCOL_FIELDS[p] ?? []).forEach((f) => {
      configDraft[f.key] = '';
    });
  },
);

const currentFields = computed(() => PROTOCOL_FIELDS[form.protocol] ?? []);

function openCreate(): void {
  form.deviceCode = '';
  form.deviceName = '';
  form.deviceType = '';
  form.protocol = 'MQTT' as DeviceProtocol;
  Object.keys(configDraft).forEach((k) => delete configDraft[k]);
  (PROTOCOL_FIELDS.MQTT ?? []).forEach((f) => {
    configDraft[f.key] = '';
  });
  dialogVisible.value = true;
}

async function submit(): Promise<void> {
  if (!form.deviceCode.trim() || !form.deviceName.trim()) {
    toast.warning('请填写设备编码与设备名称');
    return;
  }
  if (String(form.protocol).toUpperCase() === 'MODBUS') {
    const regRaw = (configDraft.register ?? '').trim();
    if (!regRaw) {
      toast.warning('请填写 Modbus 寄存器地址（如 40001 或 0）');
      return;
    }
    const fcRaw = (configDraft.functionCode ?? '').trim();
    if (fcRaw) {
      const fcNum = Number(fcRaw);
      if (fcNum !== 3 && fcNum !== 4) {
        toast.warning('Modbus 当前仅支持只读功能码 3（FC03）或 4（FC04）');
        return;
      }
    }
  }
  saving.value = true;
  try {
    const cfg: Record<string, unknown> = {};
    currentFields.value.forEach((f) => {
      const raw = (configDraft[f.key] ?? '').trim();
      if (!raw) return;
      if (f.numeric) {
        const num = Number(raw);
        cfg[f.key] = Number.isFinite(num) ? num : raw;
      } else {
        cfg[f.key] = raw;
      }
    });
    await createDeviceApi({
      deviceCode: form.deviceCode.trim(),
      deviceName: form.deviceName.trim(),
      deviceType: form.deviceType.trim() || 'GENERIC',
      protocol: form.protocol,
      connectionConfig: cfg,
    });
    toast.success('设备已添加');
    dialogVisible.value = false;
    await fetchList();
  } catch (e) {
    toast.error(e instanceof Error ? e.message : '添加失败');
  } finally {
    saving.value = false;
  }
}

async function onDelete(row: DeviceItem): Promise<void> {
  const ok = await confirm({
    title: '删除设备',
    message: `确定删除设备「${row.deviceName}」吗？其历史遥测数据将不再关联展示。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await deleteDeviceApi(row.id);
    delete latestTelemetry[row.id];
    toast.success('设备已删除');
    await fetchList();
  } catch (e) {
    toast.error(e instanceof Error ? e.message : '删除失败');
  }
}

const showEmpty = computed(() => !loading.value && list.value.length === 0);

onMounted(() => {
  void realtime.ensure();
  realtimeUnsubs.push(
    realtime.onTelemetry((payload) => {
      const target = latestTelemetry[payload.deviceId] ?? {};
      for (const p of payload.points) {
        target[p.propertyCode] = p.value;
      }
      latestTelemetry[payload.deviceId] = { ...target };
    }),
    realtime.onDeviceStatus((payload) => {
      const row = list.value.find((d) => d.id === payload.deviceId);
      if (!row) return;
      row.status = payload.status;
      if (payload.lastOnlineAt) row.lastOnlineAt = payload.lastOnlineAt;
      row.lastError = payload.error ?? null;
    }),
  );
  void fetchList();
});

onBeforeUnmount(() => {
  disposed = true;
  syncRealtimeSubscriptions([]);
  realtimeUnsubs.forEach((unsub) => unsub());
  realtimeUnsubs.length = 0;
});
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div>
        <h2 class="page-title">IoT 设备</h2>
        <p class="page-desc">登记接入平台的物联网设备与采集协议</p>
      </div>
      <BaseButton type="primary" icon="plus" @click="openCreate">新增设备</BaseButton>
    </header>

    <div class="toolbar">
      <div class="w-44">
        <BaseSelect
          :model-value="filterProtocol"
          :options="[{ label: '全部协议', value: '' }, ...protocolOptions]"
          @update:model-value="
            (v) => {
              filterProtocol = String(v ?? '');
              page = 1;
              void fetchList();
            }
          "
        />
      </div>
      <div class="flex-1" />
      <BaseButton icon="refresh" @click="void fetchList()">刷新</BaseButton>
    </div>

    <div v-if="error" class="state-box">
      <EmptyState text="加载失败" :description="error" />
      <BaseButton class="mt-3" type="primary" @click="void fetchList()">重试</BaseButton>
    </div>

    <div v-else class="table-wrap">
      <BaseTable :columns="columns" :data="list" :loading="loading" row-key="id">
        <template #cell-deviceCode="{ row }">
          <span class="code">{{ (row as DeviceItem).deviceCode }}</span>
        </template>
        <template #cell-deviceName="{ row }">
          <div class="cell-name">
            <IconBase name="device" :size="15" />
            <span>{{ (row as DeviceItem).deviceName }}</span>
          </div>
        </template>
        <template #cell-protocol="{ row }">
          <span class="proto-tag">{{ (row as DeviceItem).protocol }}</span>
        </template>
        <template #cell-status="{ row }">
          <StatusBadge
            :type="(row as DeviceItem).status === 1 ? 'success' : 'default'"
            :text="(row as DeviceItem).status === 1 ? '在线' : '离线'"
          />
        </template>
        <template #cell-realtime="{ row }">
          <div class="realtime-cell">
            <span v-if="formatLatestPoints((row as DeviceItem).id)" class="telemetry-val">
              {{ formatLatestPoints((row as DeviceItem).id) }}
            </span>
            <span
              v-if="(row as DeviceItem).lastError"
              class="error-tip"
              :title="(row as DeviceItem).lastError ?? ''"
            >
              {{ (row as DeviceItem).lastError }}
            </span>
            <span
              v-if="!formatLatestPoints((row as DeviceItem).id) && !(row as DeviceItem).lastError"
              class="muted"
            >
              —
            </span>
          </div>
        </template>
        <template #cell-lastOnlineAt="{ row }">
          <span>{{ formatDateTime((row as DeviceItem).lastOnlineAt) }}</span>
        </template>
        <template #cell-actions="{ row }">
          <button class="icon-btn danger" @click="void onDelete(row as DeviceItem)">
            <IconBase name="trash" :size="15" />
          </button>
        </template>
      </BaseTable>

      <EmptyState
        v-if="showEmpty"
        text="暂无设备"
        description="新增设备后即可在场景中绑定实时遥测数据"
      />

      <div class="mt-4 flex justify-end">
        <BasePagination
          :page="page"
          :limit="limit"
          :total="total"
          @update:page="
            (v) => {
              onChangePage(v);
              void fetchList();
            }
          "
          @update:limit="
            (v) => {
              onChangeLimit(v);
              void fetchList();
            }
          "
        />
      </div>
    </div>

    <BaseModal
      :visible="dialogVisible"
      title="新增设备"
      width="540px"
      confirm-text="确定"
      :loading="saving"
      @update:visible="dialogVisible = $event"
      @confirm="void submit()"
    >
      <div class="form-stack">
        <div class="grid-2">
          <label class="form-item">
            <span class="form-label required">设备编码</span>
            <BaseInput v-model="form.deviceCode" placeholder="例如：DEV-TR-001" />
          </label>
          <label class="form-item">
            <span class="form-label required">设备名称</span>
            <BaseInput v-model="form.deviceName" placeholder="例如：1 号主变压器" />
          </label>
        </div>

        <div class="grid-2">
          <label class="form-item">
            <span class="form-label">设备类型</span>
            <BaseInput v-model="form.deviceType" placeholder="例如：TRANSFORMER" />
          </label>
          <div class="form-item">
            <span class="form-label">接入协议</span>
            <BaseSelect v-model="form.protocol" :options="protocolOptions" />
          </div>
        </div>

        <div class="divider">连接配置</div>
        <label v-for="f in currentFields" :key="f.key" class="form-item">
          <span class="form-label">{{ f.label }}</span>
          <BaseInput
            :model-value="configDraft[f.key] ?? ''"
            :placeholder="f.placeholder"
            @update:model-value="configDraft[f.key] = $event"
          />
        </label>
      </div>
    </BaseModal>
  </div>
</template>

<style scoped>
.page {
  padding: 24px 28px 32px;
}
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  color: #1f2937;
}
.page-desc {
  margin: 4px 0 0;
  font-size: 13px;
  color: #6b7280;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 18px 0 12px;
}
.state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 60px 0;
}
.table-wrap {
  background: #ffffff;
  border: 1px solid #e8ecf3;
  border-radius: 12px;
  padding: 12px 14px 14px;
}
.code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  color: #4b5563;
}
.cell-name {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #1f2937;
}
.proto-tag {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 4px;
  background: #eef4ff;
  color: #3b6fd4;
  font-size: 12px;
}
.realtime-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  line-height: 1.4;
}
.telemetry-val {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #047857;
}
.error-tip {
  color: #dc2626;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 210px;
}
.muted {
  color: #9ca3af;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  color: #6b7280;
}
.icon-btn.danger:hover {
  background: #fef2f2;
  color: #dc2626;
}
.form-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.form-item {
  display: block;
}
.form-label {
  display: block;
  margin-bottom: 6px;
  font-size: 13px;
  color: #4b5563;
}
.form-label.required::after {
  content: ' *';
  color: #dc2626;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.divider {
  font-size: 12px;
  color: #9ca3af;
  border-top: 1px solid #f0f3f8;
  padding-top: 12px;
}
</style>
