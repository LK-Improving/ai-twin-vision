import { Body, Controller, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { IonAssetEndpointResult } from '@dt/shared-types';
import { CesiumIonService } from './cesium-ion.service';
import { IonAssetTokenDto } from './dto/cesium-ion.dto';

/**
 * Cesium Ion 令牌签发接口（迭代 2.2 / 对账表 D-14）。
 *
 * 编辑态与登录预览走这里；公开大屏走 `POST /public/screens/:token/ion-asset-token`
 * （那条多一道「assetId 必须属于该场景」的白名单校验）。
 *
 * 权限级别刻意只要求登录、不挂 `@Permissions`：跨租户请求别人的私有 asset 时，
 * Ion 会用我们这枚长期令牌所属账号的可见范围自己拒绝（403/404），
 * 本服务再把上游失败收敛成 `50021`——所以这里不需要再造一层资产归属表。
 */
@ApiTags('Cesium Ion')
@ApiBearerAuth()
@Controller({ path: 'cesium-ion', version: '1' })
export class CesiumIonController {
  constructor(private readonly service: CesiumIonService) {}

  @Post('asset-token')
  @ApiOperation({
    summary: '换取指定 Ion 资产的短期 endpoint（url + 单资产短令牌），长期令牌不下发前端',
  })
  assetToken(@Body() dto: IonAssetTokenDto): Promise<IonAssetEndpointResult> {
    return this.service.assetToken(dto.assetId);
  }
}
