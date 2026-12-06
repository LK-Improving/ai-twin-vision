// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import AiSceneDialog from './AiSceneDialog.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import { getAiSceneTaskApi, startAiSceneTaskApi } from '@/services/api/scene';
import { ApiError } from '@/services/request';
import {
  BizCode,
  ComponentType,
  type AiSceneTaskItem,
  type GenerateSceneResult,
  type WidgetNode,
} from '@dt/shared-types';
import { WidgetRenderer } from '@dt/widgets';

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@dt/widgets', () => ({
  WidgetRenderer: {
    props: ['node'],
    template: '<div class="rendered-widget">{{ node.name }}</div>',
  },
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/services/api/scene', () => ({
  startAiSceneTaskApi: vi
    .fn()
    .mockResolvedValue({ taskId: 'task-1', stage: 'PARSING', progress: 0 }),
  getAiSceneTaskApi: vi.fn(),
  publishSceneApi: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(startAiSceneTaskApi)
    .mockReset()
    .mockResolvedValue({ taskId: 'task-1', stage: 'PARSING', progress: 0 });
  vi.mocked(getAiSceneTaskApi).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockPreviewResize(initialWidth = 540) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(initialWidth);
  let callback!: ResizeObserverCallback;
  const observe = vi.fn();
  const disconnect = vi.fn();
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const requestFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = ++frameId;
    frames.set(id, cb);
    return id;
  });
  const cancelFrame = vi.fn((id: number) => {
    frames.delete(id);
  });
  vi.stubGlobal('requestAnimationFrame', requestFrame);
  vi.stubGlobal('cancelAnimationFrame', cancelFrame);
  const notify = (width: number) =>
    callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
  const flushFrame = async () => {
    for (const [id, cb] of [...frames]) {
      frames.delete(id);
      cb(0);
    }
    await nextTick();
  };
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(onResize: ResizeObserverCallback) {
        callback = onResize;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  return {
    observe,
    disconnect,
    requestFrame,
    cancelFrame,
    notify,
    flushFrame,
    async resize(width: number) {
      notify(width);
      await flushFrame();
    },
  };
}

const completedResult: GenerateSceneResult = {
  taskId: 'task-1',
  sceneId: 'scene-1',
  dsl: {},
  warnings: [],
  stats: { buildings: 0, pois: 0, triangles: 0, bytes: 0, elapsedMs: 1 },
};

function edgeNode(width: number, height: number, name = '右下角组件'): WidgetNode {
  return {
    id: name,
    type: ComponentType.TEXT,
    name,
    rect: { x: width - 100, y: height - 100, width: 100, height: 100 },
    props: {},
  };
}

it('renders the real pending layout and then the completed result', async () => {
  vi.useFakeTimers();
  vi.mocked(getAiSceneTaskApi)
    .mockResolvedValueOnce({
      taskId: 'task-1',
      stage: 'GENERATING',
      progress: 25,
      layoutNodes: [
        {
          id: 'n1',
          type: 'TEXT',
          name: '实际布局',
          rect: { x: 0, y: 0, width: 100, height: 100 },
          props: {},
        },
      ],
    })
    .mockResolvedValueOnce({
      taskId: 'task-1',
      stage: 'DONE',
      progress: 100,
      result: {
        taskId: 'task-1',
        sceneId: 'scene-1',
        dsl: {},
        warnings: [],
        stats: { buildings: 1, pois: 0, triangles: 1, bytes: 1, elapsedMs: 1 },
      },
    });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('布局已构建，正在生成模型');
  expect(wrapper.find('.rendered-widget').text()).toBe('实际布局');
  expect(wrapper.emitted('generated')).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(wrapper.text()).toContain('场景生成成功');
  expect(wrapper.emitted('generated')?.[0]).toEqual(['scene-1']);
  wrapper.unmount();
});

it.each<{ name: string; canvas?: AiSceneTaskItem['canvas'] }>([
  { name: '宽屏', canvas: { width: 2560, height: 1080, background: '#123456' } },
  { name: '竖屏', canvas: { width: 900, height: 1600, background: '#e5eef7' } },
  { name: '不含 canvas 的旧任务' },
])('$name 按真实尺寸和背景缩放，容器 Resize 后边缘组件仍在预览范围内', async ({ canvas }) => {
  vi.useFakeTimers();
  const observer = mockPreviewResize();
  const design = canvas ?? { width: 1920, height: 1080, background: '#040c1a' };
  const node = edgeNode(design.width, design.height);
  vi.mocked(getAiSceneTaskApi).mockResolvedValue({
    taskId: 'task-1',
    stage: 'GENERATING',
    progress: 25,
    canvas,
    layoutNodes: [node],
  });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  const preview = wrapper.find<HTMLElement>('.build-preview');
  const surface = wrapper.find<HTMLElement>('.build-canvas');
  const assertFits = (width: number) => {
    const scale = width / design.width;
    expect(surface.element.style.width).toBe(`${design.width}px`);
    expect(surface.element.style.height).toBe(`${design.height}px`);
    expect(surface.element.style.transform).toBe(`scale(${scale})`);
    expect(parseFloat(preview.element.style.height)).toBeCloseTo(design.height * scale);
    // 右下角组件也必须完整落在缩放后的占位区域，而不是被固定 16:9 裁切。
    expect((node.rect.x + node.rect.width) * scale).toBeCloseTo(width);
    expect((node.rect.y + node.rect.height) * scale).toBeCloseTo(
      parseFloat(preview.element.style.height),
    );
    expect(wrapper.findComponent(WidgetRenderer).props('node')).toEqual(node);
    expect(wrapper.find('.rendered-widget').isVisible()).toBe(true);
  };
  const expectedBackground = document.createElement('div');
  expectedBackground.style.background = design.background;
  expect(surface.element.style.background).toBe(expectedBackground.style.background);
  expect(preview.element.style.background).toBe(expectedBackground.style.background);
  expect(observer.observe).toHaveBeenCalledWith(preview.element);
  assertFits(540);
  await observer.resize(360);
  assertFits(360);
  // 弹窗暂时不可见或容器折叠时不得产生 Infinity/NaN，重新展示后恢复尺寸。
  await observer.resize(0);
  assertFits(0);
  await observer.resize(720);
  assertFits(720);
  wrapper.unmount();
  expect(observer.disconnect).toHaveBeenCalled();
});

it('延后小数宽度更新、合并重复通知，且忽略自身高度变化', async () => {
  const observer = mockPreviewResize(600);
  vi.mocked(getAiSceneTaskApi).mockResolvedValueOnce({
    taskId: 'task-1',
    stage: 'DONE',
    progress: 100,
    canvas: { width: 1200, height: 800, background: '#102030' },
    layoutNodes: [edgeNode(1200, 800)],
    result: completedResult,
  });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('测试预览');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  const preview = wrapper.find<HTMLElement>('.build-preview');
  expect(preview.element.style.height).toBe('400px');
  observer.notify(600.5);
  observer.notify(600.75);
  await nextTick();
  // ResizeObserver 同一投递周期中不应更新高度，且每帧只执行一次。
  expect(preview.element.style.height).toBe('400px');
  expect(observer.requestFrame).toHaveBeenCalledTimes(1);
  await observer.flushFrame();
  expect(parseFloat(preview.element.style.height)).toBeCloseTo(400.5);
  observer.notify(600.75);
  expect(observer.requestFrame).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it('卸载时取消待执行的尺寸更新并忽略已断开的通知', async () => {
  const observer = mockPreviewResize(600);
  vi.mocked(getAiSceneTaskApi).mockResolvedValueOnce({
    taskId: 'task-1',
    stage: 'DONE',
    progress: 100,
    layoutNodes: [edgeNode(1920, 1080)],
    result: completedResult,
  });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('测试预览');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  observer.notify(700.5);
  expect(observer.requestFrame).toHaveBeenCalledTimes(1);
  wrapper.unmount();
  expect(observer.cancelFrame).toHaveBeenCalledTimes(1);
  observer.notify(800.5);
  await observer.flushFrame();
  expect(observer.requestFrame).toHaveBeenCalledTimes(1);
  expect(observer.disconnect).toHaveBeenCalled();
});

it('任务由宽屏切换竖屏再完成时采用最终快照，并继续响应 Resize', async () => {
  vi.useFakeTimers();
  const observer = mockPreviewResize(600);
  const wide = { width: 2400, height: 1000, background: '#102030' };
  const portrait = { width: 800, height: 1600, background: '#304050' };
  const finalCanvas = { width: 1200, height: 800, background: '#506070' };
  const finalNode = edgeNode(finalCanvas.width, finalCanvas.height, '已保存组件');
  vi.mocked(getAiSceneTaskApi)
    .mockResolvedValueOnce({
      taskId: 'task-1',
      stage: 'GENERATING',
      progress: 25,
      canvas: wide,
      layoutNodes: [edgeNode(wide.width, wide.height, '初始组件')],
    })
    .mockResolvedValueOnce({
      taskId: 'task-1',
      stage: 'PERSISTING',
      progress: 85,
      canvas: portrait,
      layoutNodes: [edgeNode(portrait.width, portrait.height, '竖屏组件')],
    })
    .mockResolvedValueOnce({
      taskId: 'task-1',
      stage: 'DONE',
      progress: 100,
      canvas: finalCanvas,
      layoutNodes: [finalNode],
      result: completedResult,
    });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  let preview = wrapper.find<HTMLElement>('.build-preview').element;
  expect(preview.style.height).toBe('250px');
  await vi.advanceTimersByTimeAsync(1000);
  expect(preview.style.height).toBe('1200px');
  expect(wrapper.find('.build-canvas').attributes('style')).toContain('scale(0.75)');
  expect(wrapper.find('.rendered-widget').text()).toBe('竖屏组件');
  await vi.advanceTimersByTimeAsync(1000);
  expect(wrapper.find('.ai-result').exists()).toBe(true);
  expect(wrapper.find('textarea').exists()).toBe(false);
  preview = wrapper.find<HTMLElement>('.build-preview').element;
  expect(observer.observe).toHaveBeenLastCalledWith(preview);
  expect(preview.style.height).toBe('400px');
  expect(wrapper.find<HTMLElement>('.build-canvas').element.style.background).toBe(
    'rgb(80, 96, 112)',
  );
  expect(wrapper.findComponent(WidgetRenderer).props('node')).toEqual(finalNode);
  expect(wrapper.find('.rendered-widget').text()).toBe('已保存组件');
  expect(wrapper.text()).toContain('画布已保存，可进入编辑器继续调整');
  expect(wrapper.emitted('generated')).toEqual([['scene-1']]);
  await observer.resize(300);
  expect(preview.style.height).toBe('200px');
  expect(wrapper.find('.build-canvas').attributes('style')).toContain('scale(0.25)');
  await vi.advanceTimersByTimeAsync(3000);
  expect(getAiSceneTaskApi).toHaveBeenCalledTimes(3);
  wrapper.unmount();
  expect(observer.disconnect).toHaveBeenCalled();
});

it('首次查询即完成时仍按最终竖屏快照挂载预览，完成后释放 ResizeObserver', async () => {
  const observer = mockPreviewResize(450);
  const canvas = { width: 900, height: 1600, background: '#182838' };
  vi.mocked(getAiSceneTaskApi).mockResolvedValueOnce({
    taskId: 'task-1',
    stage: 'DONE',
    progress: 100,
    canvas,
    layoutNodes: [edgeNode(canvas.width, canvas.height)],
    result: completedResult,
  });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(wrapper.find('.rendered-widget').isVisible()).toBe(true);
  expect(wrapper.find<HTMLElement>('.build-preview').element.style.height).toBe('800px');
  expect(wrapper.find<HTMLElement>('.build-canvas').element.style.transform).toBe('scale(0.5)');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === '完成')!
    .trigger('click');
  expect(wrapper.find('.build-preview').exists()).toBe(false);
  expect(observer.disconnect).toHaveBeenCalledOnce();
  expect(wrapper.emitted('update:visible')).toEqual([[false]]);
  wrapper.unmount();
});

it('retries a disconnected poll without starting a second task', async () => {
  vi.useFakeTimers();
  vi.mocked(getAiSceneTaskApi).mockRejectedValueOnce(new Error('网络断开')).mockResolvedValueOnce({
    taskId: 'task-1',
    stage: 'GENERATING',
    progress: 25,
    layoutNodes: [],
  });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('正在重连');
  await vi.advanceTimersByTimeAsync(2000);
  expect(wrapper.text()).toContain('布局已构建，正在生成模型');
  expect(vi.mocked(getAiSceneTaskApi)).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  await vi.advanceTimersByTimeAsync(2000);
  expect(vi.mocked(getAiSceneTaskApi)).toHaveBeenCalledTimes(2);
});

it('allows a new generation after the task is no longer available', async () => {
  vi.mocked(getAiSceneTaskApi).mockRejectedValueOnce(
    new ApiError(BizCode.AI_TASK_NOT_FOUND, '任务不存在'),
  );
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('任务已不可查询');
  expect(wrapper.text()).toContain('请先检查场景列表');
  const generate = wrapper.findAll('button').find((button) => button.text().includes('生成场景'))!;
  expect(generate.attributes('disabled')).toBeUndefined();
  await generate.trigger('click');
  expect(startAiSceneTaskApi).toHaveBeenCalledTimes(2);
  wrapper.unmount();
});

it('retains manual retry after repeated network errors and permits explicit abandonment', async () => {
  vi.useFakeTimers();
  vi.mocked(getAiSceneTaskApi).mockRejectedValue(new Error('网络断开'));
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  await vi.advanceTimersByTimeAsync(4000);
  expect(wrapper.text()).toContain('重试查询任务');
  expect(
    wrapper
      .findAll('button')
      .find((button) => button.text().includes('生成场景'))!
      .attributes('disabled'),
  ).toBeDefined();
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('停止查询并重新开始'))!
    .trigger('click');
  expect(wrapper.text()).toContain('原任务可能仍在后台运行');
  expect(
    wrapper
      .findAll('button')
      .find((button) => button.text().includes('生成场景'))!
      .attributes('disabled'),
  ).toBeUndefined();
  await wrapper
    .findAll('button')
    .find((button) => button.text() === '取消')!
    .trigger('click');
  expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
  wrapper.unmount();
  vi.mocked(getAiSceneTaskApi).mockReset();
});

it('blocks every close path during submission, polling and retry recovery until completion', async () => {
  vi.useFakeTimers();
  let start!: (value: any) => void;
  vi.mocked(startAiSceneTaskApi).mockReturnValueOnce(
    new Promise((resolve) => {
      start = resolve;
    }),
  );
  vi.mocked(getAiSceneTaskApi).mockReset().mockRejectedValue(new Error('网络断开'));
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const assertLocked = async () => {
    const modal = wrapper.findComponent(BaseModal);
    expect(modal.find('button[aria-label="关闭"]').attributes('disabled')).toBeDefined();
    await modal.find('button[aria-label="关闭"]').trigger('click');
    await modal.find('.fixed').trigger('click');
    const cancel = wrapper.findAll('button').find((button) => button.text() === '取消');
    if (cancel) {
      expect(cancel.attributes('disabled')).toBeDefined();
      await cancel.trigger('click');
    }
    expect(wrapper.emitted('update:visible')).toBeUndefined();
  };
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await assertLocked();
  start({ taskId: 'task-1', stage: 'PARSING', progress: 0 });
  await flushPromises();
  await assertLocked();
  await vi.advanceTimersByTimeAsync(4000);
  expect(wrapper.text()).toContain('重试查询任务');
  await assertLocked();
  let complete!: (value: any) => void;
  vi.mocked(getAiSceneTaskApi).mockReturnValueOnce(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('重试查询任务'))!
    .trigger('click');
  await assertLocked();
  complete({
    taskId: 'task-1',
    stage: 'DONE',
    progress: 100,
    result: {
      sceneId: 'scene-1',
      warnings: [],
      stats: { buildings: 1, pois: 0, triangles: 1, bytes: 1, elapsedMs: 1 },
    },
  });
  await flushPromises();
  await wrapper.findComponent(BaseModal).find('button[aria-label="关闭"]').trigger('click');
  expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
  wrapper.unmount();
  vi.mocked(getAiSceneTaskApi).mockReset();
});

it('keeps default modal close behavior', async () => {
  const wrapper = mount(BaseModal, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('.fixed').trigger('click');
  await wrapper.find('button[aria-label="关闭"]').trigger('click');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === '取消')!
    .trigger('click');
  expect(wrapper.emitted('update:visible')).toEqual([[false], [false], [false]]);
  expect(wrapper.emitted('cancel')).toHaveLength(3);
  wrapper.unmount();
});

it('shows generation failure and retains the last snapshot', async () => {
  vi.mocked(getAiSceneTaskApi).mockResolvedValueOnce({
    taskId: 'task-1',
    stage: 'FAILED',
    progress: 25,
    error: '模型服务不可用',
    layoutNodes: [],
  });
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(startAiSceneTaskApi).toHaveBeenCalledWith(expect.objectContaining({ planner: 'auto' }));
  expect(wrapper.text()).toContain('模型服务不可用');
  expect(wrapper.emitted('generated')).toBeUndefined();
  wrapper.unmount();
});
