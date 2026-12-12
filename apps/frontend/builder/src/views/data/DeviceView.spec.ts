// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import {
  DeviceProtocol,
  Permissions,
  type DeviceCommandItem,
  type DeviceItem,
} from '@dt/shared-types';
import DeviceView from './DeviceView.vue';
import { useAuthStore } from '@/stores/auth';

const getDevicesApiMock = vi.fn();
const createDeviceApiMock = vi.fn();
const deleteDeviceApiMock = vi.fn();
const sendDeviceCommandApiMock = vi.fn();
const getDeviceCommandsApiMock = vi.fn();
const confirmMock = vi.fn();

vi.mock('@/services/api/device', () => ({
  getDevicesApi: (...args: unknown[]) => getDevicesApiMock(...args),
  createDeviceApi: (...args: unknown[]) => createDeviceApiMock(...args),
  deleteDeviceApi: (...args: unknown[]) => deleteDeviceApiMock(...args),
  sendDeviceCommandApi: (...args: unknown[]) => sendDeviceCommandApiMock(...args),
  getDeviceCommandsApi: (...args: unknown[]) => getDeviceCommandsApiMock(...args),
}));

vi.mock('@/composables/useConfirm', () => ({
  useConfirm: () => ({ confirm: confirmMock }),
}));

vi.mock('@/services/realtime', () => ({
  realtime: {
    ensure: vi.fn().mockResolvedValue(undefined),
    subscribeDevices: vi.fn(),
    unsubscribeDevices: vi.fn(),
    onTelemetry: vi.fn(() => () => undefined),
    onDeviceStatus: vi.fn(() => () => undefined),
    onDeviceCommandReceipt: vi.fn(() => () => undefined),
  },
}));

const SAMPLE_OPCUA_DEVICE: DeviceItem = {
  id: '550e8400-e29b-41d4-a716-446655440010',
  deviceCode: 'OPC-001',
  deviceName: '温控机组-1',
  deviceType: 'THERMOSTAT',
  protocol: DeviceProtocol.OPC_UA,
  connectionConfig: {
    endpointUrl: 'opc.tcp://127.0.0.1:4840/UA/DigitalTwinSim',
    points: [
      { propertyCode: 'temperature', nodeId: 'ns=1;s=Device1.Temperature', writable: false },
      {
        propertyCode: 'target_temperature',
        nodeId: 'ns=1;s=Device1.TargetTemperature',
        dataType: 'Double',
        writable: true,
        min: 0,
        max: 150,
      },
    ],
  },
  status: 1,
  lastOnlineAt: '2026-12-07T01:00:00.000Z',
  lastError: null,
  createdAt: '2026-12-07T01:00:00.000Z',
  updatedAt: '2026-12-07T01:00:00.000Z',
};

describe('DeviceView.vue（阶段 6.3：OPC-UA 配置与受控写控制）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    getDevicesApiMock.mockResolvedValue({
      total: 1,
      page: 1,
      limit: 20,
      dataList: [SAMPLE_OPCUA_DEVICE],
    });
    getDeviceCommandsApiMock.mockResolvedValue({
      total: 0,
      page: 1,
      limit: 15,
      dataList: [],
    });
    confirmMock.mockResolvedValue(true);
  });

  it('无 device:control 权限时仅可查看审计，禁止提交写指令', async () => {
    const auth = useAuthStore();
    auth.profile = {
      id: 'u-viewer',
      username: 'viewer',
      realName: '访客',
      email: null,
      phone: null,
      avatar: null,
      tenantId: 't-1',
      roles: ['VIEWER'],
      permissions: [Permissions.DEVICE_VIEW],
    };

    const wrapper = mount(DeviceView, {
      global: { stubs: { Teleport: true } },
    });
    await flushPromises();

    await wrapper.find('button[title="设备写控制与回执审计"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('device:control');
    expect(getDeviceCommandsApiMock).toHaveBeenCalledWith(SAMPLE_OPCUA_DEVICE.id, {
      page: 1,
      limit: 15,
    });
    const submitBtn = wrapper.findAll('button').find((b) => b.text().includes('下发控制指令'));
    expect(submitBtn?.attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('具备 device:control 权限时可选择可写点位下发指令并展示回执流水', async () => {
    const auth = useAuthStore();
    auth.profile = {
      id: 'u-admin',
      username: 'admin',
      realName: '管理员',
      email: null,
      phone: null,
      avatar: null,
      tenantId: 't-1',
      roles: ['SUPER_ADMIN'],
      permissions: [Permissions.DEVICE_VIEW, Permissions.DEVICE_MANAGE, Permissions.DEVICE_CONTROL],
    };

    const receipt: DeviceCommandItem = {
      id: 'cmd-1',
      deviceId: SAMPLE_OPCUA_DEVICE.id,
      deviceCode: SAMPLE_OPCUA_DEVICE.deviceCode,
      protocol: DeviceProtocol.OPC_UA,
      propertyCode: 'target_temperature',
      targetValue: 75,
      previousValue: 65,
      actualValue: 75,
      status: 'ACKED',
      receiptCode: 'Good',
      receiptMessage: 'OPC-UA 节点写入成功',
      reason: '巡检调温',
      operatorId: 'u-1',
      operatorName: 'admin',
      clientIp: '127.0.0.1',
      latencyMs: 18,
      requestedAt: '2026-12-07T01:10:00.000Z',
      completedAt: '2026-12-07T01:10:00.018Z',
    };
    sendDeviceCommandApiMock.mockResolvedValue(receipt);
    getDeviceCommandsApiMock
      .mockResolvedValueOnce({ total: 0, page: 1, limit: 15, dataList: [] })
      .mockResolvedValueOnce({ total: 1, page: 1, limit: 15, dataList: [receipt] });

    const wrapper = mount(DeviceView, {
      global: { stubs: { Teleport: true } },
    });
    await flushPromises();

    await wrapper.find('button[title="设备写控制与回执审计"]').trigger('click');
    await flushPromises();

    // 自动选中可写点位 target_temperature，填入目标值并下发
    const inputs = wrapper.findAll('input');
    const targetInput = inputs.find((i) => i.attributes('placeholder') === '例如：72.5');
    expect(targetInput).toBeTruthy();
    await targetInput!.setValue('75');

    const submitBtn = wrapper.findAll('button').find((b) => b.text().includes('下发控制指令'));
    await submitBtn!.trigger('click');
    await flushPromises();

    expect(sendDeviceCommandApiMock).toHaveBeenCalledWith(SAMPLE_OPCUA_DEVICE.id, {
      propertyCode: 'target_temperature',
      value: 75,
      reason: undefined,
    });
    expect(wrapper.text()).toContain('Good');
    expect(wrapper.text()).toContain('回读：75');
    wrapper.unmount();
  });

  it('回归 #9：指令在飞期间切换目标设备不会造成审计流水串台，且 SUPER_ADMIN 兜底放行控制权', async () => {
    const auth = useAuthStore();
    auth.profile = {
      id: 'u-super',
      username: 'admin',
      realName: '超管',
      email: null,
      phone: null,
      avatar: null,
      tenantId: 't-1',
      roles: ['SUPER_ADMIN'],
      // 模拟老库迁移后前端缓存尚未刷新的权限列表
      permissions: [],
    };

    const deviceB: DeviceItem = {
      ...SAMPLE_OPCUA_DEVICE,
      id: '550e8400-e29b-41d4-a716-446655440011',
      deviceCode: 'OPC-002',
      deviceName: '温控机组-2',
    };
    getDevicesApiMock.mockResolvedValue({
      total: 2,
      page: 1,
      limit: 20,
      dataList: [SAMPLE_OPCUA_DEVICE, deviceB],
    });

    const receiptB: DeviceCommandItem = {
      id: 'cmd-b',
      deviceId: deviceB.id,
      deviceCode: deviceB.deviceCode,
      protocol: DeviceProtocol.OPC_UA,
      propertyCode: 'target_temperature',
      targetValue: 60,
      previousValue: 65,
      actualValue: 60,
      status: 'ACKED',
      receiptCode: 'GoodB',
      receiptMessage: '设备B回执',
      reason: null,
      operatorId: 'u-super',
      operatorName: 'admin',
      clientIp: null,
      latencyMs: 10,
      requestedAt: '2026-12-07T02:00:00.000Z',
      completedAt: '2026-12-07T02:00:00.010Z',
    };

    let resolveCmdA!: (val: DeviceCommandItem) => void;
    sendDeviceCommandApiMock.mockReturnValue(
      new Promise<DeviceCommandItem>((resolve) => {
        resolveCmdA = resolve;
      }),
    );
    getDeviceCommandsApiMock.mockImplementation(async (devId: string) =>
      devId === deviceB.id
        ? { total: 1, page: 1, limit: 15, dataList: [receiptB] }
        : { total: 0, page: 1, limit: 15, dataList: [] },
    );

    const wrapper = mount(DeviceView, {
      global: { stubs: { Teleport: true } },
    });
    await flushPromises();

    const ctrlBtns = wrapper.findAll('button[title="设备写控制与回执审计"]');
    expect(ctrlBtns).toHaveLength(2);

    // 打开设备 A 并下发挂起中的控制指令
    await ctrlBtns[0].trigger('click');
    await flushPromises();
    const targetInput = wrapper
      .findAll('input')
      .find((i) => i.attributes('placeholder') === '例如：72.5');
    await targetInput!.setValue('88');
    const submitBtn = wrapper.findAll('button').find((b) => b.text().includes('下发控制指令'));
    expect(submitBtn?.attributes('disabled')).toBeUndefined();
    await submitBtn!.trigger('click');
    await flushPromises();

    // 在设备 A 请求未返回前切换打开设备 B 的控制弹窗
    await ctrlBtns[1].trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('GoodB');

    // 设备 A 的迟到响应返回，绝不能覆盖设备 B 当前展示的审计流水
    resolveCmdA({
      ...receiptB,
      id: 'cmd-a',
      deviceId: SAMPLE_OPCUA_DEVICE.id,
      receiptCode: 'GoodA',
    });
    await flushPromises();
    expect(wrapper.text()).toContain('GoodB');
    expect(wrapper.text()).not.toContain('GoodA');
    wrapper.unmount();
  });
});
