import { http } from '@/services/request';
import type {
  CreateDeviceRequest,
  DeviceCommandItem,
  DeviceCommandQuery,
  DeviceItem,
  DeviceQuery,
  PageResult,
  SendDeviceCommandRequest,
} from '@dt/shared-types';

/** 设备分页列表 */
export function getDevicesApi(params: DeviceQuery): Promise<PageResult<DeviceItem>> {
  return http.get<PageResult<DeviceItem>>('/devices', { params });
}

/** 新增设备 */
export function createDeviceApi(data: CreateDeviceRequest): Promise<DeviceItem> {
  return http.post<DeviceItem>('/devices', data);
}

/** 删除设备 */
export function deleteDeviceApi(id: string): Promise<null> {
  return http.del<null>(`/devices/${id}`);
}

/** 下发受控设备写控制指令（需 device:control 权限） */
export function sendDeviceCommandApi(
  deviceId: string,
  data: SendDeviceCommandRequest,
): Promise<DeviceCommandItem> {
  return http.post<DeviceCommandItem>(`/devices/${deviceId}/commands`, data);
}

/** 查询受控设备写指令审计与回执流水 */
export function getDeviceCommandsApi(
  deviceId: string,
  params?: DeviceCommandQuery,
): Promise<PageResult<DeviceCommandItem>> {
  return http.get<PageResult<DeviceCommandItem>>(`/devices/${deviceId}/commands`, { params });
}
