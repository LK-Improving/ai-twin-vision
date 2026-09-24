import { IsInt, Max, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/** POST /api/v1/cesium-ion/asset-token 与 /public/screens/:token/ion-asset-token 请求体 */
export class IonAssetTokenDto {
  @ApiProperty({ description: 'Cesium Ion 资产 ID', example: 1 })
  @IsInt()
  @Min(1)
  @Max(1_000_000_000)
  assetId: number;
}
