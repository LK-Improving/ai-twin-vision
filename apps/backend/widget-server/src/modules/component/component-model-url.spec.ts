import { ComponentService } from './component.service';

describe('component model url mapping', () => {
  const originalPrefix = process.env.UPLOAD_URL_PREFIX;

  afterEach(() => {
    if (originalPrefix === undefined) delete process.env.UPLOAD_URL_PREFIX;
    else process.env.UPLOAD_URL_PREFIX = originalPrefix;
  });

  function serviceWith(modelFilePath: string | null) {
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([
        [
          {
            id: 'c1',
            name: '泵',
            componentType: 'MODEL_3D',
            category: 'device',
            modelFilePath,
            thumbnail: null,
            isPublic: false,
            version: '1.0.0',
            creatorId: 'u1',
            createdAt: new Date('2026-12-04T00:00:00.000Z'),
            updatedAt: new Date('2026-12-04T00:00:00.000Z'),
          },
        ],
        1,
      ]),
    };
    const componentRepo = { createQueryBuilder: jest.fn(() => qb) };
    return new ComponentService(
      componentRepo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it.each([
    ['2026/12/04/abc.glb', '/static/2026/12/04/abc.glb'],
    ['uploads/2026/12/04/abc.glb', '/static/2026/12/04/abc.glb'],
    ['/static/already.glb', '/static/already.glb'],
    ['https://cdn.example/model.glb', 'https://cdn.example/model.glb'],
    [null, null],
  ])('maps %s to %s', async (stored, expected) => {
    delete process.env.UPLOAD_URL_PREFIX;
    const page = await serviceWith(stored).paginate('t1', {});
    expect(page.dataList[0]?.modelUrl).toBe(expected);
  });
});
