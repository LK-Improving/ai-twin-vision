import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Permissions } from '@dt/shared-types';
import request from 'supertest';
import sharp from 'sharp';
import { AiSceneController } from './ai-scene.controller';
import { AiSceneService } from './ai-scene.service';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { LlmPlanner } from './planner/llm.planner';
import type { SceneService } from '../scene/scene.service';
import type { FileService } from '../file/file.service';
import type { RequestUser } from '../../common/decorators/current-user.decorator';

const user: RequestUser = { userId: 'u', tenantId: 't', username: 'u', roles: [] };
const plan = (width = 3, height = 3) => ({
  title: '园区',
  canvas: { width, height, background: '#04080f', foreground: '#ffffff', accent: '#00eaff' },
  widgets: [{ type: 'BACKGROUND_REGION', title: '园区主视图', x: 0, y: 0, w: width, h: height }],
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('reference image tasks', () => {
  let app: INestApplication;
  let png: Buffer;
  let allowed: boolean;
  const env = { ...process.env };
  const service = new AiSceneService({} as SceneService, {} as FileService);
  beforeAll(async () => {
    png = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#ff0000' } })
      .png()
      .toBuffer();
    const module = await Test.createTestingModule({
      controllers: [AiSceneController],
      providers: [{ provide: AiSceneService, useValue: service }],
    }).compile();
    app = module.createNestApplication();
    const auth: CanActivate = {
      canActivate(ctx: ExecutionContext) {
        const req = ctx.switchToHttp().getRequest();
        if (req.headers.authorization !== 'Bearer test') throw new UnauthorizedException();
        req.user = user;
        return true;
      },
    };
    const authz = {
      getPermissionCodes: async () => (allowed ? [Permissions.AI_SCENE_GENERATE] : []),
    };
    app.useGlobalGuards(auth, new PermissionGuard(app.get(Reflector), authz as any));
    await app.init();
  });
  beforeEach(() => {
    allowed = true;
    process.env.VISION_API_URL = 'https://vision.example.test/v1';
    process.env.VISION_API_KEY = 'test-key';
    process.env.VISION_MODEL = 'vision-test';
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
  });
  const submit = () => request(app.getHttpServer()).post('/ai/scene/tasks/reference-image');
  const payload = JSON.stringify({
    prompt: '园区',
    planner: 'auto',
    strategy: 'off',
    dryRun: true,
  });

  it('requires authentication and generation permission before processing upload', async () => {
    await submit()
      .field('request', payload)
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .expect(401);
    allowed = false;
    await submit()
      .set('Authorization', 'Bearer test')
      .field('request', payload)
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .expect(403);
  });
  it('rejects malformed images, oversized files, extra fields and invalid DTOs', async () => {
    const send = () => submit().set('Authorization', 'Bearer test');
    await send()
      .field('request', payload)
      .attach('image', Buffer.from('not image'), { filename: 'x.png', contentType: 'image/png' })
      .expect(400);
    await send()
      .field('request', payload)
      .attach('image', png, { filename: 'x.jpg', contentType: 'image/jpeg' })
      .expect(400);
    await send()
      .field('request', payload)
      .attach('image', Buffer.alloc(3 * 1024 * 1024 + 1), {
        filename: 'x.png',
        contentType: 'image/png',
      })
      .expect(413);
    await send()
      .field('request', payload)
      .field('extra', 'x')
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .expect(400);
    await send()
      .field('request', payload)
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .attach('image', png, { filename: 'y.png', contentType: 'image/png' })
      .expect(400);
    const tooWide = await sharp({
      create: { width: 4097, height: 1, channels: 3, background: '#fff' },
    })
      .png()
      .toBuffer();
    await send()
      .field('request', payload)
      .attach('image', tooWide, { filename: 'x.png', contentType: 'image/png' })
      .expect(400);
    await send()
      .field('request', '{bad')
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .expect(400);
    await send()
      .field('request', JSON.stringify({ prompt: 123 }))
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .expect(400);
  });
  it('sends only normalized image to vision model and never stores it in snapshots', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan()) } }] }),
        ),
      );
    const response = await submit()
      .set('Authorization', 'Bearer test')
      .field('request', payload)
      .attach('image', png, { filename: 'private.png', contentType: 'image/png' })
      .expect(201);
    await tick();
    await tick();
    const snapshot = service.getTask(user, response.body.taskId);
    expect(snapshot.stage).toBe('DONE');
    expect(snapshot.canvas).toEqual({ width: 3, height: 3, background: '#04080f' });
    expect(snapshot.layoutNodes?.[0].props.text).toContain('需配置真实底图');
    expect(JSON.stringify(snapshot)).not.toContain(png.toString('base64'));
    expect(JSON.stringify(snapshot)).not.toContain('private.png');
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://vision.example.test/v1/chat/completions');
    const body = JSON.parse(options!.body as string);
    expect(body.model).toBe('vision-test');
    expect(body.messages[1].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(() => service.getTask({ ...user, userId: 'other' }, response.body.taskId)).toThrow();
  });
  it('applies JPEG EXIF orientation before sending a metadata-free image to the model', async () => {
    const pixels = Buffer.alloc(40 * 20 * 3);
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 40; x++) {
        const offset = (y * 40 + x) * 3;
        pixels[offset + (x < 20 ? 0 : 2)] = 255;
      }
    }
    const jpeg = await sharp(pixels, { raw: { width: 40, height: 20, channels: 3 } })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect((await sharp(jpeg).metadata()).orientation).toBe(6);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan(20, 40)) } }] }),
        ),
      );
    await submit()
      .set('Authorization', 'Bearer test')
      .field('request', payload)
      .attach('image', jpeg, { filename: 'synthetic.jpg', contentType: 'image/jpeg' })
      .expect(201);
    await tick();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    const url: string = body.messages[1].content[1].image_url.url;
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    const image = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
    const metadata = await sharp(image).metadata();
    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(20);
    expect(metadata.height).toBe(40);
    expect(metadata.exif).toBeUndefined();
    expect(metadata.orientation).toBeUndefined();
    const { data, info } = await sharp(image)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => [
      ...data.subarray(
        (y * info.width + x) * info.channels,
        (y * info.width + x) * info.channels + 3,
      ),
    ];
    const top = pixel(10, 5);
    const bottom = pixel(10, 35);
    expect(top[0]).toBeGreaterThan(200);
    expect(top[2]).toBeLessThan(50);
    expect(bottom[2]).toBeGreaterThan(200);
    expect(bottom[0]).toBeLessThan(50);
  });
  it('retains the exact 2172x724 source canvas even when the model image is resized', async () => {
    const source = await sharp({
      create: { width: 2172, height: 724, channels: 3, background: '#112233' },
    })
      .png()
      .toBuffer();
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan(2172, 724)) } }] }),
        ),
      );
    const response = await submit()
      .set('Authorization', 'Bearer test')
      .field('request', payload)
      .attach('image', source, { filename: 'wide.png', contentType: 'image/png' })
      .expect(201);
    await tick();
    await tick();
    const snapshot = service.getTask(user, response.body.taskId);
    expect(snapshot.stage).toBe('DONE');
    expect(snapshot.canvas).toEqual({ width: 2172, height: 724, background: '#04080f' });
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(body.messages[1].content[0].text).toContain('width=2172, height=724');
    const transported = Buffer.from(
      body.messages[1].content[1].image_url.url.split(',')[1],
      'base64',
    );
    expect((await sharp(transported).metadata()).width).toBe(2048);
    expect(JSON.stringify(snapshot)).not.toContain(source.toString('base64'));
  });
  it('makes unsafe visual output a FAILED task without a template snapshot', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ...plan(),
                  widgets: [{ ...plan().widgets[0], props: { src: 'https://evil.test' } }],
                }),
              },
            },
          ],
        }),
      ),
    );
    const response = await submit()
      .set('Authorization', 'Bearer test')
      .field('request', payload)
      .attach('image', png, { filename: 'x.png', contentType: 'image/png' })
      .expect(201);
    await tick();
    await tick();
    const snapshot = service.getTask(user, response.body.taskId);
    expect(snapshot.stage).toBe('FAILED');
    expect(snapshot.error).toContain('安全约束');
    expect(snapshot.layoutNodes).toBeUndefined();
    expect(snapshot.result).toBeUndefined();
  });
  it('reports an asynchronous provider failure without leaking unexpected error details', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest
      .spyOn(LlmPlanner.prototype, 'parse')
      .mockRejectedValue(new Error('private provider details'));
    const response = await submit()
      .set('Authorization', 'Bearer test')
      .field('request', payload)
      .attach('image', png, { filename: 'private.png', contentType: 'image/png' })
      .expect(201);
    await tick();
    await tick();
    const snapshot = service.getTask(user, response.body.taskId);
    expect(snapshot.stage).toBe('FAILED');
    expect(snapshot.error).not.toContain('private provider details');
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private provider details');
  });
  const suppliedImage = process.env.TEST_REFERENCE_IMAGE;
  (suppliedImage ? it : it.skip)(
    'accepts the supplied reference through multipart with an isolated provider failure',
    async () => {
      const fetchMock = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
      const response = await submit()
        .set('Authorization', 'Bearer test')
        .field('request', payload)
        .attach('image', readFileSync(suppliedImage!), {
          filename: 'reference.png',
          contentType: 'image/png',
        })
        .expect(201);
      for (let i = 0; i < 20 && service.getTask(user, response.body.taskId).stage !== 'FAILED'; i++)
        await tick();
      const snapshot = service.getTask(user, response.body.taskId);
      expect(snapshot.stage).toBe('FAILED');
      expect(snapshot.error).toContain('真实模型请求失败');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
  it('does not ignore image for rules, missing config or provider failure', async () => {
    const image = png;
    expect(() => service.startTask(user, { prompt: '园区', planner: 'rule' }, image)).toThrow(
      '参考图',
    );
    delete process.env.VISION_API_KEY;
    expect(() => service.startTask(user, { prompt: '园区' }, image)).toThrow('视觉模型未配置');
    process.env.VISION_API_KEY = 'test-key';
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('secret and image'));
    await expect(new LlmPlanner().parse('园区', {}, image)).rejects.toThrow('请求失败');
  });
});
