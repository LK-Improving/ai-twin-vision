<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  DeviceProtocol,
  Permissions,
  type CreateDeviceRequest,
  type DeviceCommandItem,
  type DeviceCommandStatus,
  type DeviceItem,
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
import { useAuthStore } from '@/stores/auth';
import { useToast } from '@/composables/useToast';
import { useConfirm } from '@/composables/useConfirm';
import { usePagination } from '@/composables/usePagination';
import {
  createDeviceApi,
  deleteDeviceApi,
  getDeviceCommandsApi,
  getDevicesApi,
  sendDeviceCommandApi,
} from '@/services/api/device';
import { realtime } from '@/services/realtime';
import { formatDateTime } from '@/utils/format';

const authStore = useAuthStore();
const toast = useToast();
const { confirm } = useConfirm();
const { page, limit, total, onChangePage, onChangeLimit } = usePagination({ limit: 20 });

const canControl = computed(() => authStore.hasPermission(Permissions.DEVICE_CONTROL));
const canManage = computed(() => authStore.hasPermission(Permissions.DEVICE_MANAGE));

const loading = ref(false);
const error = ref<string | null>(null);
const list = ref<DeviceItem[]>([]);
const filterProtocol = ref('');

const protocolOptions: Array<{ label: string; value: DeviceProtocol }> = [
  { label: 'MQTT', value: DeviceProtocol.MQTT },
  { label: 'OPC-UA', value: DeviceProtocol.OPC_UA },
  { label: 'Modbus', value: DeviceProtocol.MODBUS },
  { label: 'HTTP', value: DeviceProtocol.HTTP },
];

const columns: TableColumn[] = [
  { key: 'deviceCode', title: '设备编码', width: 160 },
  { key: 'deviceName', title: '设备名称' },
  { key: 'deviceType', title: '设备类型', width: 120 },
  { key: 'protocol', title: '接入协议', width: 100, align: 'center' },
  { key: 'status', title: '在线状态', width: 100, align: 'center' },
  { key: 'realtime', title: '实时遥测 / 错误状态', width: 220 },
  { key: 'lastOnlineAt', title: '最后在线', width: 165 },
  { key: 'actions', title: '操作', width: 112, align: 'center' },
];

/** 各协议的连接配置字段 */
const PROTOCOL_FIELDS: Record<
  string,
  Array<{ key: string; label: string; placeholder?: string; numeric?: boolean; boolean?: boolean }>
> = {
  MQTT: [
    { key: 'clientId', label: 'Client ID' },
    { key: 'topic', label: '上报主题', placeholder: 'device/+/telemetry' },
    { key: 'commandTopic', label: '受控下发主题（可选）', placeholder: 'device/dev-1/command' },
    { key: 'qos', label: 'QoS', placeholder: '1', numeric: true },
  ],
  'OPC-UA': [
    {
      key: 'endpointUrl',
      label: 'OPC-UA 端点地址',
      placeholder: 'opc.tcp://127.0.0.1:4840/UA/DigitalTwinSim',
    },
    { key: 'nodeId', label: 'Node ID', placeholder: 'ns=1;s=Device1.TargetTemperature' },
    { key: 'propertyCode', label: '映射属性编码', placeholder: 'target_temperature' },
    {
      key: 'dataType',
      label: '数据类型',
      placeholder: 'Double / Float / Int32 / UInt16 / Boolean',
    },
    { key: 'writable', label: '开放写控制（true/false）', placeholder: 'false', boolean: true },
    { key: 'min', label: '写入安全下限（可选）', placeholder: '0', numeric: true },
    { key: 'max', label: '写入安全上限（可选）', placeholder: '150', numeric: true },
    { key: 'samplingInterval', label: '采样间隔(ms)', placeholder: '1000', numeric: true },
  ],
  MODBUS: [
    { key: 'host', label: '主机地址', placeholder: '127.0.0.1' },
    { key: 'port', label: 'TCP 端口', placeholder: '5020', numeric: true },
    { key: 'slaveId', label: '从站 ID (Unit ID)', placeholder: '1', numeric: true },
    {
      key: 'functionCode',
      label: '读取功能码',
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
    {
      key: 'writable',
      label: '开放写控制（仅 FC03，true/false）',
      placeholder: 'false',
      boolean: true,
    },
    { key: 'min', label: '写入安全下限（可选）', placeholder: '0', numeric: true },
    { key: 'max', label: '写入安全上限（可选）', placeholder: '100', numeric: true },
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
        toast.warning('Modbus 读取功能码仅支持 3（FC03）或 4（FC04）');
        return;
      }
    }
  }
  if (String(form.protocol).toUpperCase() === 'OPC-UA') {
    const nodeIdRaw = (configDraft.nodeId ?? '').trim();
    if (!nodeIdRaw) {
      toast.warning('请填写 OPC-UA Node ID（如 ns=1;s=Device1.Temperature）');
      return;
    }
    const endpointRaw = (configDraft.endpointUrl ?? '').trim();
    if (endpointRaw && !/^opc\.tcp:\/\//i.test(endpointRaw)) {
      toast.warning('OPC-UA 端点地址须以 opc.tcp:// 开头');
      return;
    }
  }
  const cfg: Record<string, unknown> = {};
  for (const f of currentFields.value) {
    const raw = (configDraft[f.key] ?? '').trim();
    if (!raw) continue;
    if (f.boolean) {
      const lower = raw.toLowerCase();
      if (lower !== 'true' && lower !== 'false' && raw !== '1' && raw !== '0') {
        toast.warning(`${f.label} 仅支持 true 或 false`);
        return;
      }
      cfg[f.key] = lower === 'true' || raw === '1';
    } else if (f.numeric) {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        toast.warning(`${f.label} 必须为有效数值`);
        return;
      }
      cfg[f.key] = num;
    } else {
      cfg[f.key] = raw;
    }
  }
  if (typeof cfg.min === 'number' && typeof cfg.max === 'number' && cfg.min > cfg.max) {
    toast.warning('写入安全下限不能大于安全上限');
    return;
  }
  if (
    String(form.protocol).toUpperCase() === 'MQTT' &&
    typeof cfg.commandTopic === 'string' &&
    (cfg.commandTopic.includes('+') || cfg.commandTopic.includes('#'))
  ) {
    toast.warning('MQTT 受控下发主题不得包含通配符 + 或 #');
    return;
  }
  saving.value = true;
  try {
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

/* ------------------------------ 受控写控制与审计回执 ------------------------------ */

interface WritablePointHint {
  propertyCode: string;
  dataType?: string;
  min?: number;
  max?: number;
}

const controlVisible = ref(false);
const controlDevice = ref<DeviceItem | null>(null);
const controlSendingDeviceId = ref<string | null>(null);
const controlSending = computed(
  () => controlDevice.value !== null && controlSendingDeviceId.value === controlDevice.value.id,
);
const commandHistoryLoading = ref(false);
const commandHistory = ref<DeviceCommandItem[]>([]);
let commandFetchSeq = 0;

const commandForm = reactive({
  propertyCode: '',
  valueType: 'number' as 'number' | 'boolean',
  numericValue: '',
  booleanValue: 'true',
  reason: '',
});

function isModbusInputRegister(rec: Record<string, unknown>): boolean {
  const fc = Number(rec.functionCode);
  if (fc === 4) return true;
  const reg = Number(rec.address ?? rec.register);
  return Number.isInteger(reg) && reg >= 30001 && reg <= 39999;
}

const writableHints = computed<WritablePointHint[]>(() => {
  const dev = controlDevice.value;
  const cfg = (dev?.connectionConfig ?? {}) as Record<string, unknown>;
  const proto = (dev?.protocol ?? '').trim().toUpperCase();
  const hints: WritablePointHint[] = [];

  if (proto === 'MQTT') {
    if (
      typeof cfg.commandTopic === 'string' &&
      cfg.commandTopic.trim() &&
      Array.isArray(cfg.writablePoints)
    ) {
      for (const item of cfg.writablePoints) {
        const code = String(item ?? '').trim();
        if (code) hints.push({ propertyCode: code });
      }
    }
    return hints;
  }

  if (Array.isArray(cfg.points)) {
    for (const item of cfg.points) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (proto === 'MODBUS' && isModbusInputRegister(rec)) continue;
      if (rec.writable === true || rec.writable === 'true' || rec.writable === 1) {
        const code = typeof rec.propertyCode === 'string' ? rec.propertyCode.trim() : '';
        if (code) {
          hints.push({
            propertyCode: code,
            dataType: typeof rec.dataType === 'string' ? rec.dataType : undefined,
            min: typeof rec.min === 'number' ? rec.min : undefined,
            max: typeof rec.max === 'number' ? rec.max : undefined,
          });
        }
      }
    }
  } else if (cfg.writable === true || cfg.writable === 'true' || cfg.writable === 1) {
    if (proto === 'MODBUS' && isModbusInputRegister(cfg)) return hints;
    const code =
      typeof cfg.propertyCode === 'string' && cfg.propertyCode.trim()
        ? cfg.propertyCode.trim()
        : 'value';
    hints.push({
      propertyCode: code,
      dataType: typeof cfg.dataType === 'string' ? cfg.dataType : undefined,
      min: typeof cfg.min === 'number' ? cfg.min : undefined,
      max: typeof cfg.max === 'number' ? cfg.max : undefined,
    });
  }
  return hints;
});

function selectWritableHint(hint: WritablePointHint): void {
  commandForm.propertyCode = hint.propertyCode;
  if (hint.dataType?.toLowerCase() === 'boolean' || hint.dataType?.toLowerCase() === 'bool') {
    commandForm.valueType = 'boolean';
  } else {
    commandForm.valueType = 'number';
  }
}

async function fetchCommandHistory(deviceId: string): Promise<void> {
  const seq = ++commandFetchSeq;
  commandHistoryLoading.value = true;
  try {
    const res = await getDeviceCommandsApi(deviceId, { page: 1, limit: 15 });
    // 防止卸载、旧请求或用户已切换至其他设备弹窗时发生跨设备审计流水串台
    if (disposed || seq !== commandFetchSeq || controlDevice.value?.id !== deviceId) return;
    commandHistory.value = res.dataList;
  } catch {
    if (disposed || seq !== commandFetchSeq || controlDevice.value?.id !== deviceId) return;
    commandHistory.value = [];
  } finally {
    if (!disposed && seq === commandFetchSeq && controlDevice.value?.id === deviceId) {
      commandHistoryLoading.value = false;
    }
  }
}

function openControlModal(row: DeviceItem): void {
  controlDevice.value = row;
  commandHistory.value = [];
  commandForm.propertyCode = '';
  commandForm.valueType = 'number';
  commandForm.numericValue = '';
  commandForm.booleanValue = 'true';
  commandForm.reason = '';
  controlVisible.value = true;
  const firstHint = writableHints.value[0];
  if (firstHint) selectWritableHint(firstHint);
  void fetchCommandHistory(row.id);
}

async function submitCommand(): Promise<void> {
  const device = controlDevice.value;
  if (!device) return;
  if (!canControl.value) {
    toast.warning('当前账号缺少 device:control 权限，无法下发写控制指令');
    return;
  }
  const propertyCode = commandForm.propertyCode.trim();
  if (!propertyCode) {
    toast.warning('请填写目标属性编码');
    return;
  }
  let targetValue: number | boolean;
  if (commandForm.valueType === 'boolean') {
    targetValue = commandForm.booleanValue === 'true';
  } else {
    const parsed = Number(commandForm.numericValue.trim());
    if (commandForm.numericValue.trim() === '' || !Number.isFinite(parsed)) {
      toast.warning('请填写有效的目标数值');
      return;
    }
    targetValue = parsed;
  }

  const ok = await confirm({
    title: '确认下发设备控制指令',
    message: `即将向「${device.deviceName}」写入属性 ${propertyCode} = ${String(targetValue)}，操作将记入审计流水。确认执行吗？`,
    confirmText: '确认下发',
  });
  if (!ok) return;

  controlSendingDeviceId.value = device.id;
  try {
    const receipt = await sendDeviceCommandApi(device.id, {
      propertyCode,
      value: targetValue,
      reason: commandForm.reason.trim() || undefined,
    });
    toast.success(`指令回执：${receipt.status}（${receipt.receiptCode ?? 'OK'}）`);
    if (controlVisible.value && controlDevice.value?.id === device.id) {
      await fetchCommandHistory(device.id);
    }
  } catch {
    // 错误提示已由 http 拦截器统一弹出；此处仅在仍停留当前设备弹窗时刷新失败审计流水
    if (controlVisible.value && controlDevice.value?.id === device.id) {
      await fetchCommandHistory(device.id);
    }
  } finally {
    if (controlSendingDeviceId.value === device.id) {
      controlSendingDeviceId.value = null;
    }
  }
}

function commandStatusBadge(status: DeviceCommandStatus): {
  type: 'success' | 'danger' | 'warning' | 'default';
  text: string;
} {
  switch (status) {
    case 'ACKED':
      return { type: 'success', text: '已确认' };
    case 'REJECTED':
      return { type: 'warning', text: '已拒绝' };
    case 'TIMEOUT':
      return { type: 'danger', text: '超时' };
    case 'FAILED':
      return { type: 'danger', text: '失败' };
    default:
      return { type: 'default', text: '执行中' };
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
    realtime.onDeviceCommandReceipt((payload) => {
      if (controlVisible.value && controlDevice.value?.id === payload.deviceId) {
        void fetchCommandHistory(payload.deviceId);
      }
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
      <BaseButton v-if="canManage" type="primary" icon="plus" @click="openCreate">
        新增设备
      </BaseButton>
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
          <div class="action-group">
            <button
              class="icon-btn"
              title="设备写控制与回执审计"
              @click="openControlModal(row as DeviceItem)"
            >
              <IconBase name="settings" :size="15" />
            </button>
            <button
              v-if="canManage"
              class="icon-btn danger"
              title="删除设备"
              @click="void onDelete(row as DeviceItem)"
            >
              <IconBase name="trash" :size="15" />
            </button>
          </div>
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

    <BaseModal
      :visible="controlVisible"
      :title="`受控写控制 · ${controlDevice?.deviceName ?? ''}`"
      width="680px"
      hide-footer
      @update:visible="controlVisible = $event"
    >
      <div class="control-stack">
        <div v-if="!canControl" class="perm-tip">
          当前账号未授予
          <code>device:control</code>
          权限，仅可查看控制回执审计流水。
        </div>

        <div class="control-form">
          <div v-if="writableHints.length > 0" class="hint-row">
            <span class="hint-label">已开放可写点位：</span>
            <button
              v-for="hint in writableHints"
              :key="hint.propertyCode"
              type="button"
              class="hint-chip"
              :class="{ active: commandForm.propertyCode === hint.propertyCode }"
              :disabled="!canControl"
              @click="selectWritableHint(hint)"
            >
              {{ hint.propertyCode }}
              <span v-if="hint.min !== undefined || hint.max !== undefined" class="hint-range">
                ({{ hint.min ?? '-∞' }}..{{ hint.max ?? '+∞' }})
              </span>
            </button>
          </div>

          <div class="grid-2">
            <label class="form-item">
              <span class="form-label required">属性编码</span>
              <BaseInput
                v-model="commandForm.propertyCode"
                placeholder="例如：target_temperature"
                :disabled="!canControl"
              />
            </label>
            <div class="form-item">
              <span class="form-label">值类型</span>
              <BaseSelect
                :model-value="commandForm.valueType"
                :options="[
                  { label: '数值（Number）', value: 'number' },
                  { label: '布尔（Boolean）', value: 'boolean' },
                ]"
                :disabled="!canControl"
                @update:model-value="
                  commandForm.valueType = ($event as 'number' | 'boolean') || 'number'
                "
              />
            </div>
          </div>

          <div class="grid-2">
            <label v-if="commandForm.valueType === 'number'" class="form-item">
              <span class="form-label required">目标数值</span>
              <BaseInput
                v-model="commandForm.numericValue"
                placeholder="例如：72.5"
                :disabled="!canControl"
              />
            </label>
            <div v-else class="form-item">
              <span class="form-label required">目标布尔值</span>
              <BaseSelect
                :model-value="commandForm.booleanValue"
                :options="[
                  { label: 'true（开）', value: 'true' },
                  { label: 'false（关）', value: 'false' },
                ]"
                :disabled="!canControl"
                @update:model-value="commandForm.booleanValue = String($event ?? 'true')"
              />
            </div>
            <label class="form-item">
              <span class="form-label">控制原因 / 工单号</span>
              <BaseInput
                v-model="commandForm.reason"
                placeholder="例如：巡检调温（记入审计）"
                :disabled="!canControl"
              />
            </label>
          </div>

          <div class="control-actions">
            <BaseButton
              type="primary"
              :loading="controlSending"
              :disabled="!canControl"
              @click="void submitCommand()"
            >
              下发控制指令
            </BaseButton>
            <BaseButton
              v-if="controlDevice"
              icon="refresh"
              @click="void fetchCommandHistory(controlDevice.id)"
            >
              刷新回执
            </BaseButton>
          </div>
        </div>

        <div class="divider">控制审计与回执流水</div>
        <div v-if="commandHistoryLoading" class="muted text-sm">加载审计流水中...</div>
        <div v-else-if="commandHistory.length === 0" class="muted text-sm">暂无写控制记录</div>
        <div v-else class="audit-list">
          <div v-for="item in commandHistory" :key="item.id" class="audit-row">
            <div class="audit-head">
              <span class="code">{{ item.propertyCode }} = {{ String(item.targetValue) }}</span>
              <span v-if="item.actualValue !== null" class="audit-actual">
                回读：{{ String(item.actualValue) }}
              </span>
              <StatusBadge
                :type="commandStatusBadge(item.status).type"
                :text="commandStatusBadge(item.status).text"
              />
              <span v-if="item.receiptCode" class="audit-code">{{ item.receiptCode }}</span>
              <span class="audit-time">{{ formatDateTime(item.requestedAt) }}</span>
            </div>
            <div class="audit-meta">
              <span>操作人：{{ item.operatorName }}</span>
              <span v-if="item.latencyMs !== null">耗时：{{ item.latencyMs }}ms</span>
              <span v-if="item.reason">原因：{{ item.reason }}</span>
              <span v-if="item.receiptMessage" class="audit-msg">{{ item.receiptMessage }}</span>
            </div>
          </div>
        </div>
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
.icon-btn:hover {
  background: #f3f4f6;
  color: #1f2937;
}
.action-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.control-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.perm-tip {
  padding: 8px 12px;
  border-radius: 8px;
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
  font-size: 12.5px;
}
.control-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.hint-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.hint-label {
  font-size: 12px;
  color: #6b7280;
}
.hint-chip {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid #d1d5db;
  background: #f9fafb;
  color: #374151;
  font-size: 12px;
  cursor: pointer;
}
.hint-chip.active {
  border-color: #3b82f6;
  background: #eff6ff;
  color: #1d4ed8;
}
.hint-range {
  color: #6b7280;
  margin-left: 2px;
}
.control-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.audit-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 240px;
  overflow-y: auto;
}
.audit-row {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #f9fafb;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.audit-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.audit-actual {
  color: #047857;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.audit-code {
  padding: 1px 6px;
  border-radius: 4px;
  background: #e5e7eb;
  color: #374151;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.audit-time {
  margin-left: auto;
  color: #6b7280;
  font-size: 11.5px;
}
.audit-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: #6b7280;
}
.audit-msg {
  color: #374151;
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
