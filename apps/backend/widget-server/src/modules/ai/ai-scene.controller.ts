import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import sharp from 'sharp';
import { Permissions, type AiSceneTaskItem, type GenerateSceneResult } from '@dt/shared-types';
import { CurrentUser, type RequestUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { AiSceneService } from './ai-scene.service';
import { GenerateSceneDto } from './dto/ai-scene.dto';

@ApiTags('对话式生成')
@ApiBearerAuth()
@Controller({ path: 'ai/scene', version: '1' })
export class AiSceneController {
  constructor(private readonly svc: AiSceneService) {}

  @Post('generate')
  @ApiOperation({ summary: '对话生成 3D 场景（L1 同步：一条 prompt 即返回场景）' })
  @RequirePermissions(Permissions.AI_SCENE_GENERATE)
  @ResponseMessage('生成成功')
  generate(
    @CurrentUser() user: RequestUser,
    @Body() dto: GenerateSceneDto,
  ): Promise<GenerateSceneResult> {
    return this.svc.generate(user, dto);
  }

  @Post('tasks')
  @ApiOperation({
    summary: '启动进程内生成任务（重启不恢复，完成后最多保留一小时，容量不足时提前淘汰）',
  })
  @RequirePermissions(Permissions.AI_SCENE_GENERATE)
  startTask(@CurrentUser() user: RequestUser, @Body() dto: GenerateSceneDto): AiSceneTaskItem {
    return this.svc.startTask(user, dto);
  }

  @Post('tasks/reference-image')
  @ApiOperation({
    summary: '参考图生成受限可编辑画布（按原始比例规划区域，原图不落库，非照片或三维重建）',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['image', 'request'],
      properties: {
        image: { type: 'string', format: 'binary' },
        request: { type: 'string', description: 'GenerateSceneDto 的 JSON 字符串' },
      },
    },
  })
  @RequirePermissions(Permissions.AI_SCENE_GENERATE)
  @UseInterceptors(
    FileInterceptor('image', {
      limits: { fileSize: 3 * 1024 * 1024, files: 1, fields: 1, parts: 3, fieldSize: 8192 },
    }),
  )
  async startReferenceTask(
    @CurrentUser() user: RequestUser,
    @Body() body: Record<string, unknown>,
    @UploadedFile() file?: { buffer: Buffer; size: number; mimetype: string },
  ): Promise<AiSceneTaskItem> {
    if (
      !file ||
      !file.buffer ||
      !file.size ||
      Object.keys(body).length !== 1 ||
      typeof body.request !== 'string'
    )
      throw new BadRequestException('需要一张图片和 request JSON 字段');
    let raw: unknown;
    try {
      raw = JSON.parse(body.request);
    } catch {
      throw new BadRequestException('request JSON 无效');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new BadRequestException('request JSON 无效');
    const dto = (await new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }).transform(raw, { type: 'body', metatype: GenerateSceneDto })) as GenerateSceneDto;
    let image: Buffer;
    let referenceSize: { width: number; height: number };
    try {
      const decoder = sharp(file.buffer, {
        limitInputPixels: 16_000_000,
        failOn: 'warning',
        animated: false,
      });
      const meta = await decoder.metadata();
      const allowed: Record<string, string> = {
        png: 'image/png',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
      };
      if (
        !meta.format ||
        allowed[meta.format] !== file.mimetype ||
        !meta.width ||
        !meta.height ||
        meta.width > 4096 ||
        meta.height > 4096 ||
        (meta.pages ?? 1) !== 1
      )
        throw new Error();
      // Keep the exact oriented source dimensions as scalars even if model transport is resized.
      const swapped =
        meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
      referenceSize = {
        width: swapped ? meta.height : meta.width,
        height: swapped ? meta.width : meta.height,
      };
      // Apply EXIF orientation before removing metadata; fully decode to reject truncated images.
      image = await decoder
        .rotate()
        .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
    } catch {
      throw new BadRequestException(
        '图片无效：仅支持不超过 3 MiB、4096×4096 的单帧 PNG、JPEG 或 WebP',
      );
    }
    return this.svc.startTask(user, dto, image, referenceSize);
  }

  @Get('tasks/:taskId')
  @ApiOperation({ summary: '查询当前用户的生成任务及只读布局快照' })
  @ApiParam({ name: 'taskId', description: '任务 ID' })
  @RequirePermissions(Permissions.AI_SCENE_GENERATE)
  task(@CurrentUser() user: RequestUser, @Param('taskId') taskId: string): AiSceneTaskItem {
    return this.svc.getTask(user, taskId);
  }
}
