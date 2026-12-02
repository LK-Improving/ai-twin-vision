import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { AppConfig } from '../../config/configuration';
import { SceneCollabDocEntity, SceneEntity } from '../scene/entities';
import { UserModule } from '../user/user.module';
import { CollabService } from './collab.service';
import { RealtimeGateway } from './realtime.gateway';

/**
 * 实时推送与多人协同模块。
 * Gateway 单例随应用启动；IotModule 等业务模块 import 本模块后即可注入 RealtimeGateway 广播。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([SceneEntity, SceneCollabDocEntity]),
    UserModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<AppConfig['jwt']>('jwt')!.accessSecret,
      }),
    }),
  ],
  providers: [CollabService, RealtimeGateway],
  exports: [CollabService, RealtimeGateway],
})
export class GatewayModule {}
