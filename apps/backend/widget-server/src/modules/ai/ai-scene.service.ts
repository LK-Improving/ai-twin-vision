import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  BizCode,
  DEFAULT_ENGINE_CONFIG,
  type AiSceneStats,
  type AiSceneTaskItem,
  type EngineConfig,
  type GenerateSceneResult,
  type WidgetNode,
} from '@dt/shared-types';
import { BizException } from '../../common/exceptions/biz.exception';
import type { RequestUser } from '../../common/decorators/current-user.decorator';
import { SceneService } from '../scene/scene.service';
import { FileService } from '../file/file.service';
import { RulePlanner } from './planner/rule.planner';
import { LlmPlanner } from './planner/llm.planner';
import { validateSceneDsl } from './dsl/validate';
import { resolveGenerator } from './gen/generator-registry';
import type { GenerateOutput } from './gen/geometry-generator';
import { dslToComponents } from './dsl/dsl-to-components';
import { dslToLayout } from './dsl/dsl-to-layout';
import { isValidSceneStrategy, type GenerateSceneDto } from './dto/ai-scene.dto';
import type { SceneDsl } from './dsl/types';

/**
 * 对话式生成编排服务（详细设计 §13）。
 * prompt → 规划器 → 校验 → 布局 → 模型 → 上传 → 落库 → 可选发布。
 * 同步接口保持兼容；异步接口提供进程内快照，不提供持久队列。
 */
@Injectable()
export class AiSceneService {
  private readonly logger = new Logger(AiSceneService.name);
  // 进程内快照；完成后最多保留一小时，容量不足时提前淘汰，不跨重启或多实例共享。
  private readonly tasks = new Map<
    string,
    { owner: string; item: AiSceneTaskItem; finishedAt?: number }
  >();
  private readonly maxActiveTasks = 4;
  private readonly maxTasks = 200;
  private readonly retentionMs = 60 * 60 * 1000;

  private owner(user: RequestUser): string {
    return JSON.stringify([user.tenantId, user.userId]);
  }

  private pruneTasks(): void {
    const now = Date.now();
    for (const [id, task] of this.tasks) {
      if (task.finishedAt !== undefined && now - task.finishedAt >= this.retentionMs)
        this.tasks.delete(id);
    }
  }

  private makeRoom(): boolean {
    this.pruneTasks();
    if (this.tasks.size < this.maxTasks) return true;
    let oldest: string | undefined;
    let oldestTime = Infinity;
    for (const [id, task] of this.tasks) {
      if (task.finishedAt !== undefined && task.finishedAt < oldestTime) {
        oldest = id;
        oldestTime = task.finishedAt;
      }
    }
    if (oldest === undefined) return false;
    this.tasks.delete(oldest);
    return true;
  }

  startTask(
    user: RequestUser,
    dto: GenerateSceneDto,
    image?: Buffer,
    referenceSize?: { width: number; height: number },
  ): AiSceneTaskItem {
    if (image && (dto.planner === 'rule' || dto.planner === 'off'))
      throw new BizException(
        BizCode.AI_PROMPT_INVALID,
        '参考图需要视觉模型规划，不能使用规则或关闭规划',
      );
    if (
      image &&
      (!process.env.VISION_API_URL?.trim() ||
        !process.env.VISION_API_KEY?.trim() ||
        !process.env.VISION_MODEL?.trim())
    )
      throw new BizException(
        BizCode.AI_GENERATE_FAILED,
        '视觉模型未配置，请配置 VISION_API_URL、VISION_API_KEY 和 VISION_MODEL',
      );
    if (!isValidSceneStrategy(dto.strategy))
      throw new BizException(BizCode.AI_PROMPT_INVALID, '生成策略无效');
    this.pruneTasks();
    const active = [...this.tasks.values()].filter((task) => task.finishedAt === undefined).length;
    if (active >= this.maxActiveTasks || !this.makeRoom()) {
      throw new BizException(BizCode.TOO_MANY_REQUESTS, '生成任务已满，请稍后再试');
    }
    const taskId = randomUUID();
    const entry = {
      owner: this.owner(user),
      item: { taskId, stage: 'PARSING', progress: 0 } as AiSceneTaskItem,
      finishedAt: undefined as number | undefined,
    };
    this.tasks.set(taskId, entry);
    // 返回任务 ID 后再开始；进程退出时任务不会恢复。
    setImmediate(() => {
      void this.generate(
        user,
        dto,
        taskId,
        (patch) => {
          entry.item = { ...entry.item, ...patch };
        },
        image,
        referenceSize,
      )
        .then((result) => {
          entry.item = { ...entry.item, stage: 'DONE', progress: 100, result };
          entry.finishedAt = Date.now();
        })
        .catch((error: unknown) => {
          // 不记录或返回未知异常原文：上游错误可能包含图片、令牌或连接信息。
          const stage = entry.item.stage;
          const code = error instanceof BizException ? error.bizCode : 'unexpected';
          this.logger.error(`AI 场景任务失败 taskId=${taskId} stage=${stage} code=${code}`);
          entry.item = {
            ...entry.item,
            stage: 'FAILED',
            error: error instanceof BizException ? error.message : '生成失败，请稍后重试',
          };
          entry.finishedAt = Date.now();
        });
    });
    return entry.item;
  }

  constructor(
    private readonly sceneService: SceneService,
    private readonly fileService: FileService,
  ) {}

  async generate(
    user: RequestUser,
    dto: GenerateSceneDto,
    taskId = randomUUID(),
    report?: (patch: Partial<AiSceneTaskItem>) => void,
    image?: Buffer,
    referenceSize?: { width: number; height: number },
  ): Promise<GenerateSceneResult> {
    const t0 = Date.now();

    const prompt = (dto.prompt ?? '').trim();
    if (prompt.length === 0) throw new BizException(BizCode.AI_PROMPT_INVALID, '生成描述不能为空');
    if (prompt.length > 2000)
      throw new BizException(BizCode.AI_PROMPT_INVALID, '生成描述超过 2000 字');

    if (!isValidSceneStrategy(dto.strategy))
      throw new BizException(BizCode.AI_PROMPT_INVALID, '生成策略无效');

    // 规划方式与三维生成策略独立；模型失败绝不回退规则模板。
    const planner = dto.planner ?? 'llm';
    if (!['llm', 'auto', 'rule', 'off'].includes(planner))
      throw new BizException(BizCode.AI_PROMPT_INVALID, '规划方式无效');
    if (image && (planner === 'rule' || planner === 'off'))
      throw new BizException(BizCode.AI_PROMPT_INVALID, '参考图需要视觉模型规划');
    const dsl: SceneDsl =
      planner === 'rule' || planner === 'off'
        ? new RulePlanner().parse(prompt, { anchor: dto.anchor })
        : image
          ? await new LlmPlanner().parse(prompt, { anchor: dto.anchor, referenceSize }, image)
          : await new LlmPlanner().parse(prompt, { anchor: dto.anchor });
    if (planner === 'off') dsl.meta.summary = '关闭智能规划：使用基础规则布局和示例面板创建的场景';

    // 2) 校验
    const v = validateSceneDsl(dsl);
    if (!v.ok) {
      throw new BizException(
        BizCode.AI_DSL_INVALID,
        v.errors[0] ?? '场景描述解析结果不合法',
        v.errors,
      );
    }

    // 1.5) 若用户预选了资产库中的 3D 模型，先做租户归属校验
    const selectedAssetId = dto.modelAssetId?.trim();
    const selectedAsset = selectedAssetId
      ? await this.fileService.findModelAssetById(user.tenantId, selectedAssetId)
      : null;
    if (selectedAssetId && !selectedAsset) {
      throw new BizException(BizCode.FILE_NOT_FOUND, '指定的三维模型资产不存在');
    }

    // 先构建真实布局，模型生成耗时时可查询；同一节点树随后用于保存。
    const layoutNodes = dslToLayout(dsl, { modules: dto.modules });
    // A reference screenshot supplies no trustworthy building geometry. Never invent a photo/model.
    // 若用户显式关联了资产库 3D 模型，则直接启用三维视口并跳过重复程序化生成。
    const hasSelectedAsset = !!selectedAsset;
    const generate3d =
      !hasSelectedAsset && dto.strategy !== 'off' && (!dsl.visual || dsl.buildings.length > 0);
    const pure3dForAsset = hasSelectedAsset && (!!dsl.visual || dto.strategy === 'off');
    const config = buildEngineConfig(dsl, generate3d || hasSelectedAsset, pure3dForAsset);
    // 进度快照与随后落库共用这一份节点树，归层必须发生在上报之前。
    assignDomLayerIds(config, layoutNodes);
    const { width, height, background } = config.canvas!;
    const canvas = { width, height, background: background ?? 'transparent' };
    report?.({ stage: 'GENERATING', progress: 25, layoutNodes, canvas });

    // 3) 生成 GLB：按策略选生成器（详细设计 §17 可插拔），第三方未配置时自动降级
    let out: GenerateOutput | undefined;
    let fallbackNote: string | undefined;
    try {
      if (generate3d) {
        const resolved = resolveGenerator(dto.strategy);
        fallbackNote = resolved.fallbackNote;
        this.logger.log(`使用生成器 strategy=${resolved.generator.strategy}`);
        out = await resolved.generator.generate({ dsl, quality: dto.quality ?? 'L1' });
      }
    } catch {
      // 上游异常可能包含凭据、请求或响应内容，不记录或透传。
      this.logger.error(`三维生成失败 taskId=${taskId} code=${BizCode.AI_GENERATE_FAILED}`);
      throw new BizException(BizCode.AI_GENERATE_FAILED, '三维场景生成失败，请稍后重试');
    }

    report?.({ stage: 'PERSISTING', progress: 70 });
    const warnings = v.warnings;
    warnings.push(
      planner === 'rule' || planner === 'off'
        ? planner === 'off'
          ? '已关闭智能规划：使用基础规则布局，未调用大语言模型；面板数据为示例，并非实时数据。'
          : '场景由规则模板规划，未调用大语言模型；面板数据为示例，并非实时数据。'
        : '场景由真实大语言模型规划；面板数据为示例，并非实时数据。',
    );
    if (selectedAsset) {
      warnings.push(`已关联资产库三维模型：${selectedAsset.assetName}`);
    } else {
      if (image)
        warnings.push(
          '参考图用于可编辑视觉布局规划，不是照片或三维重建；原图不保存，中央主视图区需配置真实底图或模型。',
        );
      if (!out)
        warnings.push(
          dto.strategy === 'off'
            ? '已关闭三维生成：未生成或上传三维模型。'
            : '视觉布局不包含可验证建筑几何：未生成或上传三维模型，请配置真实底图或模型。',
        );
    }
    if (fallbackNote) warnings.push(fallbackNote);

    // dryRun：只回执 DSL 与统计，不落库
    if (dto.dryRun) {
      const stats: AiSceneStats = {
        buildings: out?.stats.buildings ?? 0,
        pois: dsl.pois.length,
        triangles: selectedAsset?.polygonCount ?? out?.stats.triangles ?? 0,
        bytes: out?.stats.bytes ?? 0,
        elapsedMs: Date.now() - t0,
      };
      const result: GenerateSceneResult = {
        sceneId: '',
        dsl: dsl as unknown as Record<string, unknown>,
        taskId,
        stats,
        warnings,
        modelUrl: selectedAsset?.url,
      };
      if (!report) this.rememberResult(user, result, { layoutNodes, canvas });
      return result;
    }

    // 4) 上传 GLB 到静态资源（优先复用预选资产，否则复用 FileService 上传程序化结果）
    const fileItem =
      !selectedAsset && out
        ? await this.fileService.upload(user.tenantId, user.userId, {
            originalname: 'ai-city.glb',
            size: out.glb.length,
            buffer: out.glb,
            mimetype: 'model/gltf-binary',
          })
        : undefined;
    const modelUrl = selectedAsset?.url ?? fileItem?.url;

    // 5) DSL → 组件实例 + 大屏面板
    const components = dslToComponents(dsl, {
      modelUrl,
      modelName: selectedAsset?.assetName,
      anchor: dsl.site.anchor,
    });

    // 6) 落库：先建场景，再写入组件与画布
    const name = (dto.name ?? '').trim() || dsl.meta.title;
    const created = await this.sceneService.create(user.tenantId, user.userId, {
      name,
      description: dsl.meta.summary,
      sceneType: (dto.sceneType as any) ?? 'HYBRID',
      config,
    });
    await this.sceneService.update(user.tenantId, user.userId, created.id, {
      name,
      components,
      layout: { version: '1.0.0', nodes: layoutNodes, events: [], variables: [] },
    });

    // 7) 一键发布为演示大屏（可选）：拿到公开令牌即可免登录分享 /screen/:token
    let publishToken: string | undefined;
    let screenUrl: string | undefined;
    if (dto.autoPublish) {
      try {
        const published = await this.sceneService.publish(
          user.tenantId,
          user.userId,
          created.id,
          planner === 'off' || planner === 'rule' ? '规则场景自动发布' : '模型规划场景自动发布',
        );
        if (published.publishToken) {
          publishToken = published.publishToken;
          screenUrl = buildScreenUrl(published.publishToken);
        }
      } catch {
        // 发布异常也可能包含敏感信息；场景已落库，可稍后手动发布。
        warnings.push('自动发布为演示大屏失败（场景已生成，可在编辑器中手动发布）');
        this.logger.warn(`AI 场景自动发布失败 sceneId=${created.id} taskId=${taskId}`);
      }
    }

    const stats: AiSceneStats = {
      buildings: out?.stats.buildings ?? 0,
      pois: dsl.pois.length,
      triangles: out?.stats.triangles ?? 0,
      bytes: out?.stats.bytes ?? 0,
      elapsedMs: Date.now() - t0,
    };
    const result: GenerateSceneResult = {
      sceneId: created.id,
      dsl: dsl as unknown as Record<string, unknown>,
      taskId,
      stats,
      warnings,
      modelUrl,
      publishToken,
      screenUrl,
    };
    if (!report) this.rememberResult(user, result, { layoutNodes, canvas });
    this.logger.log(
      `场景生成成功 sceneId=${created.id} buildings=${stats.buildings} pois=${stats.pois}` +
        (publishToken ? ` 已发布为演示大屏 ${screenUrl}` : ''),
    );
    return result;
  }

  private rememberResult(
    user: RequestUser,
    result: GenerateSceneResult,
    snapshot: Pick<AiSceneTaskItem, 'layoutNodes' | 'canvas'>,
  ): void {
    if (this.makeRoom()) {
      this.tasks.set(result.taskId, {
        owner: this.owner(user),
        item: { taskId: result.taskId, stage: 'DONE', progress: 100, ...snapshot, result },
        finishedAt: Date.now(),
      });
    }
  }

  getTask(user: RequestUser, taskId: string): AiSceneTaskItem {
    this.pruneTasks();
    const task = this.tasks.get(taskId);
    if (!task || task.owner !== this.owner(user)) throw new BizException(BizCode.AI_TASK_NOT_FOUND);
    return task.item;
  }
}

/** 把真实引擎配置里排序最前的 DOM 图层 id 递归写到 2D 节点及其子节点。 */
function assignDomLayerIds(config: EngineConfig, nodes: WidgetNode[]): void {
  const dom = config.layers
    .filter((layer) => layer.engine === 'DOM')
    .sort((a, b) => a.sortOrder - b.sortOrder)[0];
  if (!dom) return;
  const walk = (list: WidgetNode[]): void => {
    for (const node of list) {
      node.layerId = dom.id;
      if (node.children?.length) walk(node.children);
    }
  };
  walk(nodes);
}

/**
 * 公开演示大屏地址：配置了 PUBLIC_SCREEN_BASE_URL 就拼绝对地址（便于 curl/分享），
 * 未配置时回退到相对路径 /screen/:token（浏览器里自动用当前站点域名）。
 */
function buildScreenUrl(token: string): string {
  const base = (process.env.PUBLIC_SCREEN_BASE_URL ?? '').replace(/\/+$/, '');
  return `${base}/screen/${token}`;
}

/**
 * 构造引擎配置：复用默认配置，套用园区锚点与深色底图（白模城市在暗底上呈「数智指挥大厅」科技感）。
 * initialView 的纬度按相机俯角南移，抵消 pitch 导致的视野中心北偏，使模型落在画面中央。
 */
function buildEngineConfig(dsl: SceneDsl, enable3d: boolean, pure3d = false): EngineConfig {
  const config: EngineConfig = structuredClone(DEFAULT_ENGINE_CONFIG);
  const anchor = dsl.site.anchor;
  config.threejs.anchor = { ...anchor };

  const extent = dsl.site.extent ?? { width: 900, depth: 900 };
  const height = Math.min(3500, Math.max(700, Math.max(extent.width, extent.depth) * 1.4));
  const pitch = -52;
  const latShift = height / Math.tan((Math.abs(pitch) * Math.PI) / 180) / 110574;

  config.cesium.imageryLayers = [
    {
      id: 'base-imagery',
      name: '深色底图',
      provider: 'XYZ',
      url: 'https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
      show: true,
      alpha: 1,
      maximumLevel: 19,
    },
  ];
  config.cesium.initialView = {
    longitude: anchor.longitude,
    latitude: anchor.latitude - latShift,
    height,
    heading: 0,
    pitch,
    roll: 0,
  };
  config.cesium.scene = {
    globeShow: true,
    skyAtmosphere: false,
    fxaa: true,
    depthTestAgainstTerrain: false,
    maximumScreenSpaceError: 16,
  };

  const w = dsl.meta.weather ?? 'clear';
  config.cesium.environment = {
    rain: w === 'rain' ? 0.6 : 0,
    snow: w === 'snow' ? 0.6 : 0,
    fog: w === 'fog' ? 0.45 : 0.12,
    enableLighting: dsl.meta.timeOfDay === 'night',
  };

  config.threejs.environment = {
    background: '#04080f',
    ambientIntensity: 1.1,
    directionalIntensity: 1.6,
    directionalPosition: { x: 200, y: 400, z: 160 },
  };
  config.threejs.postProcessing = { bloom: true, outline: true, ssao: false };

  const c = dsl.visual?.canvas;
  config.canvas = {
    width: c?.width ?? 1920,
    height: c?.height ?? 1080,
    fitMode: 'CONTAIN',
    background: c?.background ?? 'transparent',
  };
  if (c) config.threejs.environment.background = c.background;
  if (!enable3d) {
    config.cesium.enabled = false;
    config.threejs.enabled = false;
    config.cesium.imageryLayers = [];
    config.cesium.scene = {
      ...config.cesium.scene,
      globeShow: false,
      skyAtmosphere: false,
      skyBox: false,
      sun: false,
      moon: false,
    };
  } else if (pure3d) {
    config.cesium.enabled = false;
    config.threejs.enabled = true;
    config.cesium.imageryLayers = [];
    config.cesium.scene = {
      ...config.cesium.scene,
      globeShow: false,
      skyAtmosphere: false,
      skyBox: false,
      sun: false,
      moon: false,
    };
  }
  return config;
}
