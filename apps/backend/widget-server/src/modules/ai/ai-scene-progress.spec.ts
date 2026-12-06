import { AiSceneService } from './ai-scene.service';
import * as registry from './gen/generator-registry';
import type { RequestUser } from '../../common/decorators/current-user.decorator';
import type { SceneService } from '../scene/scene.service';
import type { FileService } from '../file/file.service';
import { LlmPlanner } from './planner/llm.planner';
import { RulePlanner } from './planner/rule.planner';
import { MODEL_3D_UUID } from './dsl/dsl-to-components';
import { Logger, ValidationPipe } from '@nestjs/common';
import { BizCode } from '@dt/shared-types';
import { BizException } from '../../common/exceptions/biz.exception';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { AiSceneController } from './ai-scene.controller';
import { GenerateSceneDto } from './dto/ai-scene.dto';

const user: RequestUser = { userId: 'u1', tenantId: 't1', username: 'a', roles: [] };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('AI scene task snapshots', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['off', 'rule', 'auto', 'llm'] as const)(
    'keeps planning %s independent from disabled 3D and publishes the saved layout',
    async (planner) => {
      const llm = jest
        .spyOn(LlmPlanner.prototype, 'parse')
        .mockImplementation(async (prompt, ctx) => new RulePlanner().parse(prompt, ctx));
      const generator = jest.spyOn(registry, 'resolveGenerator');
      const scene = {
        create: jest.fn().mockResolvedValue({ id: 's' }),
        update: jest.fn(),
        publish: jest.fn().mockResolvedValue({ publishToken: 'token' }),
      };
      const files = { upload: jest.fn() };
      const svc = new AiSceneService(
        scene as unknown as SceneService,
        files as unknown as FileService,
      );
      const patches: any[] = [];
      const layerIds = (nodes: any[]): string[] =>
        nodes.flatMap((node) => [node.layerId, ...(node.children ? layerIds(node.children) : [])]);
      const reportedLayerIds: string[][] = [];
      const result = await svc.generate(
        user,
        { prompt: '智慧园区', planner, strategy: 'off', autoPublish: true },
        '00000000-0000-4000-8000-000000000000',
        (p) => {
          patches.push(p);
          if (p.layoutNodes) reportedLayerIds.push(layerIds(p.layoutNodes));
        },
      );
      expect(llm).toHaveBeenCalledTimes(planner === 'auto' || planner === 'llm' ? 1 : 0);
      expect(generator).not.toHaveBeenCalled();
      expect(files.upload).not.toHaveBeenCalled();
      expect(scene.publish).toHaveBeenCalled();
      expect(result.modelUrl).toBeUndefined();
      expect(result.stats.buildings).toBe(0);
      expect(result.warnings.join()).toContain('关闭三维');
      expect(
        scene.update.mock.calls[0][3].components.every(
          (c: any) => c.componentId !== MODEL_3D_UUID && !c.componentConfig.parentId,
        ),
      ).toBe(true);
      const progressNodes = patches.find((p) => p.layoutNodes).layoutNodes;
      const savedNodes = scene.update.mock.calls[0][3].layout.nodes;
      const domId = scene.create.mock.calls[0][2].config.layers.find(
        (layer: { engine: string }) => layer.engine === 'DOM',
      ).id;
      expect(savedNodes).toBe(progressNodes);
      expect(
        savedNodes.some((node: { children?: unknown[] }) => (node.children?.length ?? 0) > 0),
      ).toBe(true);
      expect(reportedLayerIds[0]?.length).toBeGreaterThan(0);
      expect(reportedLayerIds[0]?.every((id) => id === domId)).toBe(true);
      expect(layerIds(savedNodes)).toEqual(reportedLayerIds[0]);
      if (planner === 'off') expect(result.warnings.join()).toContain('基础规则布局');
    },
  );

  it.each([
    'procedural',
    'assetKit',
    'text3d',
    'gaussianSplat',
    'amapEarth',
    'auto',
    'off',
    undefined,
  ])('accepts contract strategy %s at the HTTP DTO boundary', async (strategy) => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true });
    await expect(
      pipe.transform({ prompt: '园区', strategy }, { type: 'body', metatype: GenerateSceneDto }),
    ).resolves.toBeInstanceOf(GenerateSceneDto);
  });

  it.each(['OFF', ' off ', 'nonsense', '', null, 42])(
    'rejects invalid strategy %s at the HTTP DTO boundary',
    async (strategy) => {
      const pipe = new ValidationPipe({ transform: true, whitelist: true });
      await expect(
        pipe.transform({ prompt: '园区', strategy }, { type: 'body', metatype: GenerateSceneDto }),
      ).rejects.toThrow();
    },
  );

  it.each(['OFF', ' off ', 'nonsense', '', null, 42])(
    'rejects invalid strategy %s before planning or generation in the service',
    async (strategy) => {
      const llm = jest.spyOn(LlmPlanner.prototype, 'parse');
      const rule = jest.spyOn(RulePlanner.prototype, 'parse');
      const generator = jest.spyOn(registry, 'resolveGenerator');
      const svc = new AiSceneService({} as SceneService, {} as FileService);
      const dto = { prompt: '园区', planner: 'rule', strategy } as unknown as GenerateSceneDto;
      await expect(svc.generate(user, dto)).rejects.toThrow('生成策略无效');
      expect(() => svc.startTask(user, dto)).toThrow('生成策略无效');
      expect(llm).not.toHaveBeenCalled();
      expect(rule).not.toHaveBeenCalled();
      expect(generator).not.toHaveBeenCalled();
    },
  );

  it('finishes a task with both options off in dryRun without saving or publishing', async () => {
    const gen = jest.spyOn(registry, 'resolveGenerator');
    const llm = jest.spyOn(LlmPlanner.prototype, 'parse');
    const scene = { create: jest.fn(), publish: jest.fn() };
    const files = { upload: jest.fn() };
    const svc = new AiSceneService(
      scene as unknown as SceneService,
      files as unknown as FileService,
    );
    const task = svc.startTask(user, {
      prompt: '园区',
      planner: 'off',
      strategy: 'off',
      dryRun: true,
      autoPublish: true,
    });
    await tick();
    const done = svc.getTask(user, task.taskId);
    expect(done.stage).toBe('DONE');
    expect(done.layoutNodes?.length).toBeGreaterThan(0);
    expect(done.result?.sceneId).toBe('');
    expect(done.result?.stats).toMatchObject({ buildings: 0, triangles: 0, bytes: 0 });
    expect(gen).not.toHaveBeenCalled();
    expect(llm).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
    expect(scene.create).not.toHaveBeenCalled();
    expect(scene.publish).not.toHaveBeenCalled();
  });

  it('fails auto planning without configuration and never falls back', async () => {
    const old = [process.env.LLM_API_URL, process.env.LLM_API_KEY, process.env.LLM_MODEL];
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_MODEL;
    try {
      const rule = jest.spyOn(RulePlanner.prototype, 'parse');
      const gen = jest.spyOn(registry, 'resolveGenerator');
      const svc = new AiSceneService({} as SceneService, {} as FileService);
      await expect(
        svc.generate(user, { prompt: '园区', planner: 'auto', strategy: 'off' }),
      ).rejects.toThrow('真实模型未配置');
      await expect(svc.generate(user, { prompt: '园区', strategy: 'off' })).rejects.toThrow(
        '真实模型未配置',
      );
      expect(rule).not.toHaveBeenCalled();
      expect(gen).not.toHaveBeenCalled();
    } finally {
      for (const [key, value] of ['LLM_API_URL', 'LLM_API_KEY', 'LLM_MODEL'].map(
        (key, i) => [key, old[i]] as const,
      )) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('handles disabled planning with normal 3D and dryRun without persistence', async () => {
    const llm = jest.spyOn(LlmPlanner.prototype, 'parse');
    const generate = jest.fn().mockResolvedValue({
      glb: Buffer.from('glb'),
      stats: { buildings: 2, triangles: 3, bytes: 3 },
    });
    jest.spyOn(registry, 'resolveGenerator').mockReturnValue({
      generator: { strategy: 'procedural', supports: () => true, generate } as any,
    });
    const scene = { create: jest.fn(), publish: jest.fn() };
    const files = { upload: jest.fn() };
    const svc = new AiSceneService(
      scene as unknown as SceneService,
      files as unknown as FileService,
    );
    const result = await svc.generate(user, {
      prompt: '园区',
      planner: 'off',
      strategy: 'auto',
      dryRun: true,
      autoPublish: true,
    });
    expect(llm).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalled();
    expect(result.stats.buildings).toBe(2);
    expect(scene.create).not.toHaveBeenCalled();
    expect(scene.publish).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
  });

  it('exposes the real layout while generation waits, then saves the same nodes; isolates users and tenants', async () => {
    let finish!: (value: any) => void;
    const generate = jest.fn(
      () =>
        new Promise<any>((resolve) => {
          finish = resolve;
        }),
    );
    jest.spyOn(registry, 'resolveGenerator').mockReturnValue({
      generator: { strategy: 'procedural', supports: () => true, generate } as any,
    });
    const scene = {
      create: jest.fn().mockResolvedValue({ id: 'scene-1' }),
      update: jest.fn().mockResolvedValue({}),
    };
    const files = { upload: jest.fn().mockResolvedValue({ url: '/static/model.glb' }) };
    const svc = new AiSceneService(
      scene as unknown as SceneService,
      files as unknown as FileService,
    );
    const started = svc.startTask(user, { prompt: '智慧产业园', planner: 'rule' });
    await tick();
    const snapshot = svc.getTask(user, started.taskId);
    expect(snapshot.stage).toBe('GENERATING');
    expect(snapshot.layoutNodes?.length).toBeGreaterThan(0);
    expect(scene.create).not.toHaveBeenCalled();
    expect(() => svc.getTask({ ...user, userId: 'u2' }, started.taskId)).toThrow();
    expect(() => svc.getTask({ ...user, tenantId: 't2' }, started.taskId)).toThrow();
    finish({ glb: Buffer.from('glb'), stats: { buildings: 1, triangles: 1, bytes: 3 } });
    await tick();
    expect(svc.getTask(user, started.taskId).stage).toBe('DONE');
    expect(scene.update.mock.calls[0][3].layout.nodes).toEqual(snapshot.layoutNodes);
    expect(svc.getTask(user, started.taskId).result?.taskId).toBe(started.taskId);
  });

  it('evicts oldest completed snapshots for new and synchronous results, never active tasks', async () => {
    const svc = new AiSceneService({} as SceneService, {} as FileService);
    const tasks = (svc as any).tasks as Map<string, any>;
    const owner = JSON.stringify([user.tenantId, user.userId]);
    const now = Date.now();
    for (let i = 0; i < 199; i++) {
      tasks.set(`done-${i}`, {
        owner,
        item: { taskId: `done-${i}`, stage: 'DONE', progress: 100 },
        finishedAt: now - 200 + i,
      });
    }
    tasks.set('active', { owner, item: { taskId: 'active', stage: 'GENERATING', progress: 25 } });
    const sync = await svc.generate(user, { prompt: '智慧产业园', planner: 'rule', dryRun: true });
    expect(svc.getTask(user, sync.taskId).result).toEqual(sync);
    expect(tasks.has('done-0')).toBe(false);
    const started = svc.startTask(user, { prompt: '智慧产业园', planner: 'rule', dryRun: true });
    expect(tasks.has('done-1')).toBe(false);
    expect(svc.getTask(user, 'active').stage).toBe('GENERATING');
    expect(() => svc.getTask({ ...user, userId: 'other' }, sync.taskId)).toThrow();
    await tick();
    await tick();
    expect(svc.getTask(user, started.taskId).taskId).toBe(started.taskId);
  });

  it('exposes the actual procedural layout before the generated model completes', async () => {
    const svc = new AiSceneService({} as SceneService, {} as FileService);
    const task = svc.startTask(user, { prompt: '智慧产业园', planner: 'rule', dryRun: true });
    await tick();
    const pending = svc.getTask(user, task.taskId);
    expect(pending.stage).toBe('GENERATING');
    expect(pending.layoutNodes?.length).toBeGreaterThan(0);
    for (let i = 0; i < 20 && svc.getTask(user, task.taskId).stage === 'GENERATING'; i++)
      await tick();
    expect(svc.getTask(user, task.taskId).stage).toBe('DONE');
  });

  it.each(['error', 'business', 'non-error'])(
    'redacts generator %s failures from synchronous responses, task snapshots and logs',
    async (kind) => {
      const secret = 'SECRET_PROVIDER_TOKEN';
      const failure =
        kind === 'business'
          ? new BizException(BizCode.AI_GENERATE_FAILED, secret, { secret })
          : kind === 'error'
            ? new Error(secret)
            : secret;
      jest.spyOn(registry, 'resolveGenerator').mockReturnValue({
        generator: {
          strategy: 'text3d',
          supports: () => true,
          generate: jest.fn().mockRejectedValue(failure),
        } as any,
      });
      const logs = ['log', 'warn', 'error'].map((method) =>
        jest
          .spyOn(Logger.prototype, method as 'log' | 'warn' | 'error')
          .mockImplementation(() => undefined),
      );
      const svc = new AiSceneService({} as SceneService, {} as FileService);
      const controller = new AiSceneController(svc);
      const dto: GenerateSceneDto = { prompt: '园区', planner: 'rule', strategy: 'text3d' };
      let exception: unknown;
      try {
        await controller.generate(user, dto);
      } catch (error) {
        exception = error;
      }
      expect(exception).toBeInstanceOf(BizException);
      expect((exception as BizException).bizCode).toBe(BizCode.AI_GENERATE_FAILED);
      const reply = jest.fn();
      const filter = new AllExceptionsFilter({ httpAdapter: { reply } } as any);
      filter.catch(exception, {
        switchToHttp: () => ({
          getRequest: () => ({ method: 'POST', url: '/ai/scene/generate' }),
          getResponse: () => ({}),
        }),
      } as any);
      expect(JSON.stringify(reply.mock.calls)).not.toContain(secret);
      const task = controller.startTask(user, dto);
      await tick();
      const snapshot = controller.task(user, task.taskId);
      expect(snapshot.stage).toBe('FAILED');
      expect(snapshot.error).toBe('三维场景生成失败，请稍后重试');
      expect(JSON.stringify(snapshot)).not.toContain(secret);
      expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(secret);
    },
  );

  it.each(['error', 'business'])(
    'redacts automatic publish %s failures while preserving generated results',
    async (kind) => {
      const secret = 'SECRET_PROVIDER_TOKEN';
      const failure =
        kind === 'business'
          ? new BizException(BizCode.COMMON_OPERATION_FAILED, secret)
          : new Error(secret);
      const logs = ['log', 'warn', 'error'].map((method) =>
        jest
          .spyOn(Logger.prototype, method as 'log' | 'warn' | 'error')
          .mockImplementation(() => undefined),
      );
      const scene = {
        create: jest.fn().mockResolvedValue({ id: 'scene-1' }),
        update: jest.fn().mockResolvedValue({}),
        publish: jest.fn().mockRejectedValue(failure),
      };
      const svc = new AiSceneService(scene as unknown as SceneService, {} as FileService);
      const controller = new AiSceneController(svc);
      const dto: GenerateSceneDto = {
        prompt: '园区',
        planner: 'rule',
        strategy: 'off',
        autoPublish: true,
      };
      const result = await controller.generate(user, dto);
      expect(result.sceneId).toBe('scene-1');
      expect(result.warnings.join()).toContain('自动发布为演示大屏失败');
      expect(JSON.stringify(result)).not.toContain(secret);
      const task = controller.startTask(user, dto);
      await tick();
      const snapshot = controller.task(user, task.taskId);
      expect(snapshot.stage).toBe('DONE');
      expect(snapshot.result?.sceneId).toBe('scene-1');
      expect(JSON.stringify(snapshot)).not.toContain(secret);
      expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(secret);
    },
  );

  it('makes a generator failure observable without saving a draft', async () => {
    jest.spyOn(registry, 'resolveGenerator').mockReturnValue({
      generator: {
        strategy: 'procedural',
        supports: () => true,
        generate: async () => {
          throw new Error('offline');
        },
      } as any,
    });
    const scene = { create: jest.fn() };
    const svc = new AiSceneService(scene as unknown as SceneService, {} as FileService);
    const task = svc.startTask(user, { prompt: '智慧产业园', planner: 'rule' });
    await tick();
    const failed = svc.getTask(user, task.taskId);
    expect(failed.stage).toBe('FAILED');
    expect(failed.error).toBe('三维场景生成失败，请稍后重试');
    expect(failed.layoutNodes?.length).toBeGreaterThan(0);
    expect(scene.create).not.toHaveBeenCalled();
  });
});
