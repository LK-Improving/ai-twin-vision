import { Module } from '@nestjs/common';
import { CesiumIonController } from './cesium-ion.controller';
import { CesiumIonService } from './cesium-ion.service';

/**
 * Cesium Ion 令牌模块。
 *
 * 长期令牌只在本模块内使用（`configuration.cesiumIon`），对外经
 * `CesiumIonService.assetToken()` 换取单资产短令牌；Redis 缓存依赖全局 `RedisModule`。
 * 公开大屏用的白名单校验在 `SceneService.listPublishedIonAssetIds()`，
 * 由 SceneModule 引入本模块后在 ScreenController 里组合，方向上不产生环。
 */
@Module({
  controllers: [CesiumIonController],
  providers: [CesiumIonService],
  exports: [CesiumIonService],
})
export class CesiumIonModule {}
