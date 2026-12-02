import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { IonAssetEndpointResult } from '@dt/shared-types';

const cesiumMocks = vi.hoisted(() => {
  class MockResource {
    url: string;
    headers: Record<string, string>;
    constructor(opts: { url: string; headers?: Record<string, string> }) {
      this.url = opts.url;
      this.headers = opts.headers ?? {};
    }
  }
  class MockCredit {
    html: string;
    showOnScreen: boolean;
    constructor(html: string, showOnScreen = false) {
      this.html = html;
      this.showOnScreen = showOnScreen;
    }
  }
  class MockImageryLayer {
    provider: unknown;
    options: unknown;
    show = true;
    alpha = 1;
    brightness = 1;
    constructor(provider: unknown, options?: unknown) {
      this.provider = provider;
      this.options = options;
    }
  }
  class MockEllipsoidTerrainProvider {}

  const tilesetFromUrl = vi.fn();
  const tmsFromUrl = vi.fn();
  const terrainFromUrl = vi.fn();
  const bingFromUrl = vi.fn();

  return {
    MockResource,
    MockCredit,
    MockImageryLayer,
    MockEllipsoidTerrainProvider,
    tilesetFromUrl,
    tmsFromUrl,
    terrainFromUrl,
    bingFromUrl,
  };
});

vi.mock('cesium', () => ({
  Resource: cesiumMocks.MockResource,
  Credit: cesiumMocks.MockCredit,
  ImageryLayer: cesiumMocks.MockImageryLayer,
  EllipsoidTerrainProvider: cesiumMocks.MockEllipsoidTerrainProvider,
  Cesium3DTileColorBlendMode: {
    HIGHLIGHT: 0,
    REPLACE: 1,
    MIX: 2,
  },
  Cesium3DTileset: {
    fromUrl: cesiumMocks.tilesetFromUrl,
  },
  TileMapServiceImageryProvider: {
    fromUrl: cesiumMocks.tmsFromUrl,
  },
  BingMapsImageryProvider: {
    fromUrl: cesiumMocks.bingFromUrl,
  },
  CesiumTerrainProvider: {
    fromUrl: cesiumMocks.terrainFromUrl,
  },
}));

import { createTileset } from '../cesium/tileset';
import { createImageryLayer } from '../cesium/imagery';
import { CesiumEngine } from '../cesium/cesium-engine';

describe('rendering-engine Ion 资产加载与资源释放', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Ion 3D Tiles 通过短期 endpoint 构造带 Authorization 头的 Resource', async () => {
    const fakeTileset = {
      root: { transform: {} },
      isDestroyed: vi.fn(() => false),
      destroy: vi.fn(),
    };
    cesiumMocks.tilesetFromUrl.mockResolvedValue(fakeTileset);

    const endpoint: IonAssetEndpointResult = {
      assetId: 96188,
      type: '3DTILES',
      url: 'https://assets.ion.cesium.com/96188/tileset.json',
      accessToken: 'short-tiles-token',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      attributions: null,
      cached: false,
    };
    const resolver = vi.fn(async () => endpoint);
    const onError = vi.fn();

    const result = await createTileset(
      { id: 't1', name: 'OSM Buildings', provider: 'ION', assetId: 96188, show: true },
      resolver,
      onError,
    );

    expect(result).toBe(fakeTileset);
    expect(resolver).toHaveBeenCalledWith(96188);
    expect(onError).not.toHaveBeenCalled();

    const [resourceArg] = cesiumMocks.tilesetFromUrl.mock.calls[0];
    expect(resourceArg).toBeInstanceOf(cesiumMocks.MockResource);
    expect(resourceArg.url).toBe(endpoint.url);
    expect(resourceArg.headers).toEqual({ Authorization: 'Bearer short-tiles-token' });
  });

  it('Ion 3D Tiles 换取 endpoint 失败时安全返回 undefined 并触发 onError', async () => {
    const resolver = vi.fn(async () => {
      throw new Error('当前大屏未授权访问该 Ion 资产');
    });
    const onError = vi.fn();

    const result = await createTileset(
      { id: 't2', name: 'Private Tiles', provider: 'ION', assetId: 96188, show: true },
      resolver,
      onError,
    );

    expect(result).toBeUndefined();
    expect(cesiumMocks.tilesetFromUrl).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        assetType: '3DTILES',
        assetId: 96188,
        message: expect.stringContaining('当前大屏未授权访问该 Ion 资产'),
      }),
    );
  });

  it('自建 Ion TMS 影像通过短期 endpoint 构造带 Authorization 头的 TMS Provider', async () => {
    const fakeProvider = { ready: true };
    cesiumMocks.tmsFromUrl.mockResolvedValue(fakeProvider);

    const endpoint: IonAssetEndpointResult = {
      assetId: 3954,
      type: 'IMAGERY',
      url: 'https://assets.ion.cesium.com/3954/Sentinel-2/2021/',
      accessToken: 'short-tms-token',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      attributions: '<span>Sentinel-2</span>',
      cached: false,
    };
    const resolver = vi.fn(async () => endpoint);
    const onError = vi.fn();

    const layer = await createImageryLayer(
      { id: 'img-1', name: 'Sentinel-2', provider: 'ION', assetId: 3954, show: true },
      resolver,
      onError,
    );

    expect(layer).toBeInstanceOf(cesiumMocks.MockImageryLayer);
    expect(onError).not.toHaveBeenCalled();
    const [resourceArg] = cesiumMocks.tmsFromUrl.mock.calls[0];
    expect(resourceArg).toBeInstanceOf(cesiumMocks.MockResource);
    expect(resourceArg.url).toBe(endpoint.url);
    expect(resourceArg.headers).toEqual({ Authorization: 'Bearer short-tms-token' });
  });

  it('CesiumEngine.syncTerrain 支持 Ion 地形加载、关闭回退与失败提示，syncTilesets 移除时释放资源', async () => {
    const fakeTerrainProvider = { kind: 'ion-terrain' };
    cesiumMocks.terrainFromUrl.mockResolvedValue(fakeTerrainProvider);

    const fakeTileset = {
      root: { transform: {} },
      isDestroyed: vi.fn(() => false),
      destroy: vi.fn(),
    };
    cesiumMocks.tilesetFromUrl.mockResolvedValue(fakeTileset);

    const primitivesAdd = vi.fn();
    const primitivesRemove = vi.fn();
    const mockViewer = {
      isDestroyed: vi.fn(() => false),
      destroy: vi.fn(),
      terrainProvider: new cesiumMocks.MockEllipsoidTerrainProvider() as unknown,
      scene: {
        globe: {},
        primitives: {
          add: primitivesAdd,
          remove: primitivesRemove,
        },
      },
      imageryLayers: {
        add: vi.fn(),
        remove: vi.fn(),
      },
    };

    const onAssetError = vi.fn();
    const resolver = vi.fn(async (assetId: number): Promise<IonAssetEndpointResult> => {
      if (assetId === 1) {
        return {
          assetId: 1,
          type: 'TERRAIN',
          url: 'https://assets.ion.cesium.com/1/CesiumWorldTerrain/v1.2/',
          accessToken: 'short-terrain-token',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          attributions: null,
          cached: false,
        };
      }
      if (assetId === 96188) {
        return {
          assetId: 96188,
          type: '3DTILES',
          url: 'https://assets.ion.cesium.com/96188/tileset.json',
          accessToken: 'short-tiles-token',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          attributions: null,
          cached: false,
        };
      }
      throw new Error('令牌已过期');
    });

    const engine = new CesiumEngine({
      container: {} as HTMLElement,
      config: {
        enabled: true,
        imageryLayers: [],
        terrain: { enabled: false },
        tilesets: [],
        initialView: {
          longitude: 116.4,
          latitude: 39.9,
          height: 1000,
          heading: 0,
          pitch: -35,
          roll: 0,
        },
        environment: {},
      },
      resolveIonEndpoint: resolver,
      onAssetError,
      cesiumBaseUrl: '/cesium/',
    });
    engine.viewer = mockViewer as unknown as CesiumEngine['viewer'];

    // 1. 启用 Ion 地形
    await engine.syncTerrain({ enabled: true, provider: 'ION', assetId: 1 });
    expect(mockViewer.terrainProvider).toBe(fakeTerrainProvider);
    const [terrainRes] = cesiumMocks.terrainFromUrl.mock.calls[0];
    expect(terrainRes).toBeInstanceOf(cesiumMocks.MockResource);
    expect(terrainRes.headers).toEqual({ Authorization: 'Bearer short-terrain-token' });

    // 2. 切到过期/失败的 Ion 地形：回退到默认椭球并上报错误
    await engine.syncTerrain({ enabled: true, provider: 'ION', assetId: 999999 });
    expect(mockViewer.terrainProvider).toBeInstanceOf(cesiumMocks.MockEllipsoidTerrainProvider);
    expect(onAssetError).toHaveBeenCalledWith(
      expect.objectContaining({
        assetType: 'TERRAIN',
        assetId: 999999,
        message: expect.stringContaining('令牌已过期'),
      }),
    );

    // 3. 加载 Ion 3D Tiles 后移除：必须从 primitives 移除并调用 destroy()
    await engine.syncTilesets([
      { id: 'osm', name: 'OSM', provider: 'ION', assetId: 96188, show: true },
    ]);
    expect(primitivesAdd).toHaveBeenCalledWith(fakeTileset);

    await engine.syncTilesets([]);
    expect(primitivesRemove).toHaveBeenCalledWith(fakeTileset);
    expect(fakeTileset.destroy).toHaveBeenCalledTimes(1);
  });
});
