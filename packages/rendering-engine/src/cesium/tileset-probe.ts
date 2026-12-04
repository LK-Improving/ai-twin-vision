/** 3D Tiles 不进 Three 预览会话，只判断能否交给 Cesium */
export interface TilesetProbe {
  adapter: 'cesium';
  playable: boolean;
  reason?: string;
}

type FetchLike = (
  input: string,
  init?: { method?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

type TileLike = {
  content?: { uri?: unknown; url?: unknown };
  /** 3D Tiles 1.1：content 的数组形式 */
  contents?: Array<{ uri?: unknown; url?: unknown }>;
  children?: unknown[];
};

function contentUriOf(record: TileLike): string | undefined {
  const direct = record.content?.uri ?? record.content?.url;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (Array.isArray(record.contents)) {
    for (const entry of record.contents) {
      const uri = entry?.uri ?? entry?.url;
      if (typeof uri === 'string' && uri.trim()) return uri;
    }
  }
  return undefined;
}

function firstContentUri(node: unknown, depth = 0): string | undefined {
  if (!node || typeof node !== 'object' || depth > 6) return undefined;
  const record = node as TileLike;
  const uri = contentUriOf(record);
  if (uri) return uri;
  if (!Array.isArray(record.children)) return undefined;
  for (const child of record.children) {
    const found = firstContentUri(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

async function resourceReachable(
  url: string,
  fetchImpl: FetchLike,
): Promise<{ ok: boolean; status: number }> {
  let response = await fetchImpl(url, { method: 'HEAD' });
  if (response.status === 405 || response.status === 501) {
    response = await fetchImpl(url, { method: 'GET' });
  }
  return { ok: response.ok, status: response.status };
}

/**
 * 读取 3D Tiles 根 JSON，并确认至少有一个内容资源能访问。
 * 缺根文档或子资源时 playable=false，reason 可直接展示。
 */
export async function probeTileset(
  url: string,
  fetchImpl: FetchLike = fetch,
): Promise<TilesetProbe> {
  const fail = (reason: string): TilesetProbe => ({ adapter: 'cesium', playable: false, reason });
  let response: { ok: boolean; status: number; json: () => Promise<unknown> };
  try {
    response = await fetchImpl(url);
  } catch (err) {
    const detail = err instanceof Error ? err.message : '网络错误';
    return fail(`无法读取 3D Tiles 根 JSON：${detail}`);
  }
  if (!response.ok) return fail(`无法读取 3D Tiles 根 JSON（HTTP ${response.status}）`);

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return fail('根 JSON 不是有效的 3D Tiles');
  }
  if (!json || typeof json !== 'object') return fail('根 JSON 不是有效的 3D Tiles');
  const doc = json as { asset?: { version?: unknown }; root?: unknown };
  if (!doc.asset || typeof doc.asset !== 'object') {
    return fail('根 JSON 缺少 asset，不是有效的 3D Tiles');
  }
  if (!doc.root || typeof doc.root !== 'object') return fail('3D Tiles 缺少 root，无法交给 Cesium');

  const contentUri = firstContentUri(doc.root);
  if (!contentUri) return fail('3D Tiles 根节点没有可访问的内容资源');

  // 隐式切片的内容地址是 {level}/{x}/{y}.glb 这类模板，Cesium 会按根 JSON 解析，
  // 这里不能直接 HEAD 一个带占位符的地址。
  if (/[{}]/.test(contentUri)) return { adapter: 'cesium', playable: true };

  let childUrl: string;
  try {
    // 资产 url 常是相对路径（/static/...），new URL 的 base 必须绝对，
    // 否则会误判为「子资源地址无法解析」。浏览器里用当前 origin 补齐。
    const origin =
      typeof window !== 'undefined' && window.location
        ? window.location.origin
        : 'http://localhost';
    childUrl = new URL(contentUri, new URL(url, origin)).toString();
  } catch {
    return fail(`3D Tiles 子资源地址无法解析：${contentUri}`);
  }
  try {
    const child = await resourceReachable(childUrl, fetchImpl);
    if (!child.ok) return fail(`3D Tiles 缺少子资源 ${contentUri}（HTTP ${child.status}）`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : '网络错误';
    return fail(`3D Tiles 子资源不可达：${contentUri}（${detail}）`);
  }
  return { adapter: 'cesium', playable: true };
}
