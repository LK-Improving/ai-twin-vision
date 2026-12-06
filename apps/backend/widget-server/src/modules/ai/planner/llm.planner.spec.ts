import { LlmPlanner } from './llm.planner';
import { AiSceneService } from '../ai-scene.service';
import type { SceneService } from '../../scene/scene.service';
import type { FileService } from '../../file/file.service';
import type { RequestUser } from '../../../common/decorators/current-user.decorator';

const plan = {
  title: '测试园区',
  weather: 'rain',
  timeOfDay: 'night',
  buildings: [{ kind: 'hospital', name: '医疗中心', floors: 8 }],
  panelTitle: '医疗指标',
  metrics: [{ name: '床位', value: 50 }],
};
const user = { userId: 'u', tenantId: 't', username: 'u', roles: [] } as RequestUser;
const original = { ...process.env };
const response = (value: unknown) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }), {
    status: 200,
  });

describe('真实模型场景规划', () => {
  beforeEach(() => {
    process.env.LLM_API_URL = 'https://example.test/v1/chat/completions';
    process.env.LLM_API_KEY = 'test-key';
    process.env.LLM_MODEL = 'test-model';
  });
  afterEach(() => {
    process.env = { ...original };
    jest.restoreAllMocks();
  });

  it('maps a validated model plan into the scene and layout', async () => {
    const request = jest.spyOn(global, 'fetch').mockResolvedValue(response(plan));
    const svc = new AiSceneService({} as SceneService, {} as FileService);
    const result = await svc.generate(user, { prompt: '医疗园区', dryRun: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect((result.dsl.buildings as any[])[0]).toMatchObject({
      kind: 'hospital',
      name: '医疗中心',
      floors: 8,
    });
    expect((result.dsl.panels as any[]).find((p) => p.slot === 'left-pie')).toMatchObject({
      title: '医疗指标',
      data: [{ name: '床位', value: 50 }],
    });
    expect(result.warnings.join()).toContain('示例');
  });
  it.each([1, 2, 4, 10, 20])(
    'distributes %i buildings within the site without changing their plan',
    async (count) => {
      const buildings = Array.from({ length: count }, (_, i) => ({
        kind: 'office',
        name: `楼${i + 1}`,
        floors: i + 1,
      }));
      jest.spyOn(global, 'fetch').mockImplementation(async () => response({ ...plan, buildings }));
      const planner = new LlmPlanner();
      const result = await planner.parse('园区');
      const repeat = await planner.parse('园区');
      expect(result.buildings).toHaveLength(count);
      expect(result.buildings).toEqual(repeat.buildings);
      expect(new Set(result.buildings.map((b) => b.id)).size).toBe(count);
      result.buildings.forEach((b, i) => {
        expect(b).toMatchObject(buildings[i]);
        expect(Math.abs(b.footprint.x) + b.footprint.width / 2).toBeLessThanOrEqual(
          result.site.extent.width / 2,
        );
        expect(Math.abs(b.footprint.y) + b.footprint.depth / 2).toBeLessThanOrEqual(
          result.site.extent.depth / 2,
        );
        for (const other of result.buildings.slice(0, i)) {
          expect(
            Math.abs(b.footprint.x - other.footprint.x) >=
              (b.footprint.width + other.footprint.width) / 2 ||
              Math.abs(b.footprint.y - other.footprint.y) >=
                (b.footprint.depth + other.footprint.depth) / 2,
          ).toBe(true);
        }
      });
      expect(
        result.pois.every((poi) => result.buildings.some((b) => b.id === poi.buildingId)),
      ).toBe(true);
      if (count >= 4) {
        const xs = result.buildings.map((b) => b.footprint.x);
        const ys = result.buildings.map((b) => b.footprint.y);
        expect(Math.min(...xs)).toBeLessThan(0);
        expect(Math.max(...xs)).toBeGreaterThan(0);
        expect(Math.min(...ys)).toBeLessThan(0);
        expect(Math.max(...ys)).toBeGreaterThan(0);
      }
    },
  );
  it.each([
    ['https://example.test/v1', 'https://example.test/v1/chat/completions'],
    ['https://example.test/v1///', 'https://example.test/v1/chat/completions'],
    [
      'https://example.test/proxy/provider/v1/',
      'https://example.test/proxy/provider/v1/chat/completions',
    ],
    [
      'https://example.test/proxy/provider/v1/chat/completions/',
      'https://example.test/proxy/provider/v1/chat/completions',
    ],
    ['https://example.test', 'https://example.test/chat/completions'],
    ['http://localhost:8000/v1', 'http://localhost:8000/v1/chat/completions'],
  ])('resolves configured URL %s to %s', async (configured, expected) => {
    process.env.LLM_API_URL = configured;
    process.env.LLM_MODEL = 'another-model';
    const request = jest.spyOn(global, 'fetch').mockResolvedValue(response(plan));
    await new LlmPlanner().parse('园区');
    const [endpoint, options] = request.mock.calls[0];
    expect(String(endpoint)).toBe(expected);
    expect(JSON.parse(options!.body as string).model).toBe('another-model');
    expect(options!.redirect).toBe('error');
  });
  it.each([
    'http://example.test/v1',
    'https://user:password@example.test/v1',
    'https://example.test/v1?token=secret',
    'https://example.test/v1#fragment',
    'file:///v1',
  ])('rejects unsafe URL %s before making a request', async (url) => {
    process.env.LLM_API_URL = url;
    const request = jest.spyOn(global, 'fetch');
    await expect(new LlmPlanner().parse('园区')).rejects.toThrow('地址配置无效');
    expect(request).not.toHaveBeenCalled();
  });
  it('fails without configuration rather than falling back', async () => {
    delete process.env.LLM_API_KEY;
    await expect(new LlmPlanner().parse('园区')).rejects.toThrow('未配置');
  });
  it.each([
    { ...plan, buildings: [{ ...plan.buildings[0], name: '<script>alert(1)</script>' }] },
    { ...plan, buildings: [{ ...plan.buildings[0], url: 'https://evil.test' }] },
    { ...plan, buildings: Array(21).fill(plan.buildings[0]) },
    { ...plan, metrics: [{ name: '指标', value: -1 }] },
  ])('rejects untrusted plan', async (invalid) => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response(invalid));
    await expect(new LlmPlanner().parse('园区')).rejects.toThrow('安全约束');
  });
  it('hides provider errors and secrets', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('test-key private upstream error'));
    await expect(new LlmPlanner().parse('园区')).rejects.toThrow('真实模型请求失败或响应格式无效');
  });
  it('reports missing model configuration through async task snapshots', async () => {
    delete process.env.LLM_API_KEY;
    const svc = new AiSceneService({} as SceneService, {} as FileService);
    const task = svc.startTask(user, { prompt: '园区', dryRun: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(svc.getTask(user, task.taskId)).toMatchObject({
      stage: 'FAILED',
      error: expect.stringContaining('未配置'),
    });
  });
  it('uses rules only when explicitly selected', async () => {
    delete process.env.LLM_API_KEY;
    const request = jest.spyOn(global, 'fetch');
    const svc = new AiSceneService({} as SceneService, {} as FileService);
    const result = await svc.generate(user, { prompt: '园区', planner: 'rule', dryRun: true });
    expect(request).not.toHaveBeenCalled();
    expect(result.warnings.join()).toContain('未调用大语言模型');
  });
});
