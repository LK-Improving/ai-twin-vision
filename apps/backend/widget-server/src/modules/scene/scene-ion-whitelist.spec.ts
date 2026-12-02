import { SceneStatus } from '@dt/shared-types';
import { SceneService } from './scene.service';

describe('SceneService.listPublishedIonAssetIds', () => {
  function createService(
    scene: Record<string, unknown>,
    components: Array<Record<string, unknown>> = [],
  ) {
    const sceneRepo = {
      findOne: jest.fn().mockResolvedValue(scene),
    };
    const sceneComponentRepo = {
      find: jest.fn().mockResolvedValue(components),
    };
    return new SceneService(
      sceneRepo as never,
      sceneComponentRepo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('同时收集已发布场景的 Ion 影像、地形、3D Tiles 图层与组件级资产，忽略未启用项', async () => {
    const service = createService(
      {
        id: 'scene-1',
        tenantId: 'tenant-1',
        status: SceneStatus.PUBLISHED,
        publishToken: 'pub-token-1',
        engineConfig: {
          cesium: {
            enabled: true,
            imageryLayers: [
              { id: 'i1', name: 'Sentinel-2', provider: 'ION', assetId: 3954, show: true },
              { id: 'i2', name: 'Hidden Ion', provider: 'ION', assetId: 2, show: false },
              {
                id: 'i3',
                name: 'Amap',
                provider: 'XYZ',
                url: 'https://example.com/{z}/{x}/{y}',
                show: true,
              },
            ],
            terrain: {
              enabled: true,
              provider: 'ION',
              assetId: 1,
            },
            tilesets: [
              { id: 't1', name: 'OSM Buildings', provider: 'ION', assetId: 96188, show: true },
              { id: 't2', name: 'Disabled Tiles', provider: 'ION', assetId: 2275207, show: false },
              {
                id: 't3',
                name: 'Custom URL',
                provider: 'URL',
                url: 'https://example.com/tileset.json',
                show: true,
              },
            ],
          },
        },
      },
      [
        { componentConfig: { provider: 'ION', assetId: 55555 } },
        { componentConfig: { url: 'https://example.com/local.glb' } },
      ],
    );

    const ids = await service.listPublishedIonAssetIds('pub-token-1');
    expect(Array.from(ids).sort((a, b) => a - b)).toEqual([1, 3954, 55555, 96188]);
  });

  it('地形关闭时不把 terrain.assetId 加入白名单', async () => {
    const service = createService({
      id: 'scene-2',
      tenantId: 'tenant-1',
      status: SceneStatus.PUBLISHED,
      publishToken: 'pub-token-2',
      engineConfig: {
        cesium: {
          enabled: true,
          imageryLayers: [],
          terrain: { enabled: false, provider: 'ION', assetId: 1 },
          tilesets: [],
        },
      },
    });

    const ids = await service.listPublishedIonAssetIds('pub-token-2');
    expect(Array.from(ids)).toEqual([]);
  });
});
