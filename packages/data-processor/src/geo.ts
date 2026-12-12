/**
 * 可脱离 Cesium / Three 的 WGS84 ↔ ECEF ↔ ENU 批量坐标转换。
 *
 * 公式与 Cesium.Transforms.eastNorthUpToFixedFrame 使用同一套 WGS84 椭球，
 * 以便 Worker 内批量计算的结果能和主线程 CoordinateTransform 对得上。
 * 这里只处理纯数字，不创建任何渲染对象。
 */

export interface GeoPoint {
  longitude: number;
  latitude: number;
  height: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

const WGS84_A = 6378137;
const WGS84_F = 1 / 298.257223563;
const WGS84_B = WGS84_A * (1 - WGS84_F);
const WGS84_E2 = WGS84_F * (2 - WGS84_F);
const WGS84_EP2 = (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / (WGS84_B * WGS84_B);

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) throw new Error(`${name} 不是有限数字`);
  return value;
}

/** WGS84（角度制）→ ECEF（米） */
export function wgs84ToEcef(point: GeoPoint): Vec3 {
  const lon = finite(point.longitude, 'longitude') * DEG;
  const lat = finite(point.latitude, 'latitude') * DEG;
  const height = finite(point.height, 'height');
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const cosLon = Math.cos(lon);
  const sinLon = Math.sin(lon);
  return {
    x: (n + height) * cosLat * cosLon,
    y: (n + height) * cosLat * sinLon,
    z: (n * (1 - WGS84_E2) + height) * sinLat,
  };
}

/**
 * ECEF → WGS84。纬度用 Bowring 迭代，和 Cesium.Cartographic.fromCartesian 同精度量级。
 */
export function ecefToWgs84(v: Vec3): GeoPoint {
  const x = finite(v.x, 'x');
  const y = finite(v.y, 'y');
  const z = finite(v.z, 'z');
  const p = Math.hypot(x, y);
  if (p === 0) {
    if (z === 0) throw new Error('地心没有唯一的 WGS84 经纬度');
    return { longitude: 0, latitude: z > 0 ? 90 : -90, height: Math.abs(z) - WGS84_B };
  }
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  for (let i = 0; i < 8; i += 1) {
    const sinLat = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const next = Math.atan2(z + WGS84_E2 * n * sinLat, p);
    if (Math.abs(next - lat) < 1e-14) break;
    lat = next;
  }
  const sinLat = Math.sin(lat);
  // 沿椭球法线投影，避免在极点附近除以 cos(lat)。
  const height =
    p * Math.cos(lat) + z * sinLat - WGS84_A * Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return { longitude: Math.atan2(y, x) * RAD, latitude: lat * RAD, height };
}

/** 锚点处 ENU → ECEF 的旋转（列：东、北、天）与原点 */
function enuFrame(anchor: GeoPoint): { east: Vec3; north: Vec3; up: Vec3; origin: Vec3 } {
  const origin = wgs84ToEcef(anchor);
  const lon = anchor.longitude * DEG;
  const lat = anchor.latitude * DEG;
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  return {
    origin,
    east: { x: -sinLon, y: cosLon, z: 0 },
    north: { x: -sinLat * cosLon, y: -sinLat * sinLon, z: cosLat },
    up: { x: cosLat * cosLon, y: cosLat * sinLon, z: sinLat },
  };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function addScaled(origin: Vec3, east: Vec3, north: Vec3, up: Vec3, local: Vec3): Vec3 {
  return {
    x: origin.x + east.x * local.x + north.x * local.y + up.x * local.z,
    y: origin.y + east.y * local.x + north.y * local.y + up.y * local.z,
    z: origin.z + east.z * local.x + north.z * local.y + up.z * local.z,
  };
}

/** 局部 ENU（米，x=东 y=北 z=天）→ WGS84 */
export function localToWgs84(local: Vec3, anchor: GeoPoint): GeoPoint {
  const frame = enuFrame(anchor);
  return ecefToWgs84(addScaled(frame.origin, frame.east, frame.north, frame.up, local));
}

/** WGS84 → 锚点处局部 ENU（米） */
export function wgs84ToLocal(point: GeoPoint, anchor: GeoPoint): Vec3 {
  const frame = enuFrame(anchor);
  const world = wgs84ToEcef(point);
  const delta = {
    x: world.x - frame.origin.x,
    y: world.y - frame.origin.y,
    z: world.z - frame.origin.z,
  };
  return {
    x: dot(delta, frame.east),
    y: dot(delta, frame.north),
    z: dot(delta, frame.up),
  };
}

export interface GeoBatchItem {
  id: string;
  local: Vec3;
}

export interface GeoBatchResult {
  id: string;
  cartographic: GeoPoint;
}

/**
 * 同一锚点下批量把局部坐标转到经纬高。锚点帧只算一次，避免主线程逐点创建矩阵。
 */
export function batchLocalToWgs84(
  items: readonly GeoBatchItem[],
  anchor: GeoPoint,
): GeoBatchResult[] {
  const frame = enuFrame(anchor);
  return items.map((item) => ({
    id: item.id,
    cartographic: ecefToWgs84(
      addScaled(frame.origin, frame.east, frame.north, frame.up, item.local),
    ),
  }));
}

/** 导出椭球常数，供和 Cesium 结果对齐的测试使用 */
export const WGS84 = { a: WGS84_A, b: WGS84_B, e2: WGS84_E2, ep2: WGS84_EP2 };
