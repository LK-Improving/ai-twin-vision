// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import AiSceneDialog from './AiSceneDialog.vue';
import {
  startAiSceneTaskApi,
  startAiSceneReferenceTaskApi,
  getAiSceneTaskApi,
} from '@/services/api/scene';
import type { AiSceneTaskItem } from '@dt/shared-types';

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/services/api/scene', () => ({
  startAiSceneTaskApi: vi
    .fn()
    .mockResolvedValue({ taskId: 'task-1', stage: 'PARSING', progress: 0 }),
  startAiSceneReferenceTaskApi: vi
    .fn()
    .mockResolvedValue({ taskId: 'task-1', stage: 'PARSING', progress: 0 }),
  getAiSceneTaskApi: vi.fn().mockResolvedValue({
    taskId: 'task-1',
    stage: 'DONE',
    progress: 100,
    result: {
      sceneId: 'scene-1',
      warnings: [],
      stats: { buildings: 1, pois: 0, triangles: 1, bytes: 1, elapsedMs: 1 },
    },
  }),
  publishSceneApi: vi.fn(),
}));

it.each([
  ['off', 'off'],
  ['auto', 'off'],
  ['off', 'auto'],
  ['rule', 'procedural'],
])('独立提交规划 %s 和三维 %s', async (planner, strategy) => {
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const selects = wrapper.findAll('select');
  await selects[0].setValue(planner);
  await selects[1].setValue(strategy);
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(startAiSceneTaskApi).toHaveBeenLastCalledWith(
    expect.objectContaining({ planner, strategy }),
  );
  wrapper.unmount();
});

it('上传卡位于描述前，提供键盘可操作的上传入口和完整提示', async () => {
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  const input = wrapper.find('input[type=file]');
  const upload = wrapper.find('button.reference-upload');
  const click = vi.spyOn(input.element as HTMLInputElement, 'click').mockImplementation(() => {});
  expect(
    wrapper
      .find('.reference-card')
      .element.compareDocumentPosition(wrapper.find('textarea').element) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(upload.attributes('type')).toBe('button');
  expect(upload.attributes('disabled')).toBeUndefined();
  expect(upload.attributes('aria-describedby')).toBe('reference-help');
  expect(wrapper.find('#reference-help').text()).toContain('第三方视觉模型');
  expect(wrapper.find('#reference-help').text()).toContain('4096×4096');
  expect(wrapper.find('#reference-help').text()).toContain('请勿上传敏感数据');
  expect(wrapper.find('#reference-help').text()).toContain('识别布局、配色和组件数据');
  expect(wrapper.find('#reference-help').text()).toContain('生成可编辑画布');
  expect(wrapper.find('#reference-help').text()).toContain('不保证精确复刻');
  expect(wrapper.find('#reference-help').text()).toContain('中央航拍/实景不会重建');
  expect(wrapper.find('#reference-help').text()).toContain('独立底图');
  expect(wrapper.find('#reference-help').text()).not.toContain('仅生成近似语义规划');
  await upload.trigger('click');
  expect(click).toHaveBeenCalledOnce();
  wrapper.unmount();
});

it('点击卡片各区域或按钮只打开一次选择器，移除不会打开', async () => {
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:card'), revokeObjectURL: vi.fn() }),
  );
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  const input = wrapper.find('input[type=file]');
  // 保留原生 click 行为，让 input 自身的 click 冒泡，检测重复打开和递归。
  const click = vi.spyOn(input.element as HTMLInputElement, 'click');
  for (const selector of [
    '.reference-card',
    '.reference-icon svg',
    '.reference-caption',
    'button.reference-upload',
  ]) {
    click.mockClear();
    await wrapper.find(selector).trigger('click');
    expect(click, selector).toHaveBeenCalledTimes(1);
  }
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'test.png', { type: 'image/png' })],
  });
  await input.trigger('change');
  for (const selector of [
    '.reference-card',
    '.reference-thumbnail',
    '.reference-name',
    'button.reference-action:not(.remove)',
  ]) {
    click.mockClear();
    await wrapper.find(selector).trigger('click');
    expect(click, selector).toHaveBeenCalledTimes(1);
  }
  click.mockClear();
  await wrapper.find('button.reference-action.remove').trigger('click');
  expect(click).not.toHaveBeenCalled();
  expect(wrapper.find('.reference-thumbnail').exists()).toBe(false);
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it('预览、移除和重选参考图，使用专用任务入口', async () => {
  const create = vi.fn(() => 'blob:test');
  const revoke = vi.fn();
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const input = wrapper.find('input[type=file]');
  const file = new File(['test'], 'test.png', { type: 'image/png' });
  Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
  await input.trigger('change');
  expect(wrapper.find('img[alt="参考图预览"]').exists()).toBe(true);
  expect(wrapper.find('.reference-name').text()).toBe('test.png');
  const currentInput = wrapper.find('input[type=file]');
  const click = vi
    .spyOn(currentInput.element as HTMLInputElement, 'click')
    .mockImplementation(() => {});
  await wrapper.find('button.reference-action').trigger('click');
  expect(click).toHaveBeenCalledOnce();
  const replacement = new File(['other'], `${'长文件名'.repeat(50)}.webp`, { type: 'image/webp' });
  Object.defineProperty(currentInput.element, 'files', {
    configurable: true,
    value: [replacement],
  });
  await currentInput.trigger('change');
  expect(revoke).toHaveBeenCalledWith('blob:test');
  expect(wrapper.find('.reference-name').attributes('title')).toBe(replacement.name);
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('移除参考图'))!
    .trigger('click');
  expect(revoke).toHaveBeenCalledWith('blob:test');
  Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
  await input.trigger('change');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  await flushPromises();
  expect(startAiSceneReferenceTaskApi).toHaveBeenCalledWith(
    expect.objectContaining({ prompt: '智慧园区' }),
    file,
  );
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it('大图预览独立于选择器，支持关闭、遮罩和键盘，并保留图片地址', async () => {
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: revoke }),
  );
  const wrapper = mount(AiSceneDialog, {
    attachTo: document.body,
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  const input = wrapper.find('input[type=file]');
  const click = vi.spyOn(input.element as HTMLInputElement, 'click');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'test.png', { type: 'image/png' })],
  });
  await input.trigger('change');
  const open = wrapper.find('button.reference-preview-action');
  await open.trigger('click');
  expect(click).not.toHaveBeenCalled();
  expect(wrapper.find('.image-preview-large').attributes('src')).toBe('blob:preview');
  expect(document.activeElement).toBe(wrapper.find('.image-preview-close').element);
  await wrapper.find('.image-preview-close').trigger('keydown', { key: 'Tab' });
  expect(document.activeElement).toBe(wrapper.find('.image-preview-close').element);
  await wrapper.find('.image-preview-close').trigger('keydown', { key: 'Escape' });
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  expect(document.activeElement).toBe(open.element);
  expect(revoke).not.toHaveBeenCalled();
  expect(wrapper.emitted('update:visible')).toBeUndefined();
  await open.trigger('click');
  await wrapper.find('.image-preview-large').trigger('click');
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(true);
  await wrapper.find('.image-preview-overlay').trigger('click');
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  await open.trigger('click');
  await wrapper.find('.image-preview-close').trigger('click');
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  expect(revoke).not.toHaveBeenCalled();
  await open.trigger('click');
  await wrapper.setProps({ visible: false });
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledWith('blob:preview');
  await wrapper.setProps({ visible: true });
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it('移除或替换图片时关闭大图并只释放旧地址', async () => {
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second'),
      revokeObjectURL: revoke,
    }),
  );
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  const input = wrapper.find('input[type=file]');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'first.png', { type: 'image/png' })],
  });
  await input.trigger('change');
  await wrapper.find('.reference-preview-action').trigger('click');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'second.png', { type: 'image/png' })],
  });
  await input.trigger('change');
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledWith('blob:first');
  await wrapper.find('.reference-preview-action').trigger('click');
  expect(wrapper.find('.image-preview-large').attributes('src')).toBe('blob:second');
  await wrapper.find('.reference-action.remove').trigger('click');
  expect(wrapper.find('.image-preview-overlay').exists()).toBe(false);
  expect(revoke).toHaveBeenLastCalledWith('blob:second');
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it('生成期间禁用图片操作，关闭时释放预览地址', async () => {
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:locked'), revokeObjectURL: revoke }),
  );
  let finish!: (value: any) => void;
  vi.mocked(startAiSceneReferenceTaskApi).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const input = wrapper.find('input[type=file]');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'test.png', { type: 'image/png' })],
  });
  await input.trigger('change');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  expect(wrapper.find('input[type=file]').attributes('disabled')).toBeDefined();
  expect(
    wrapper
      .findAll('.reference-action')
      .every((button) => button.attributes('disabled') !== undefined),
  ).toBe(true);
  const click = vi.spyOn(input.element as HTMLInputElement, 'click');
  await wrapper.find('.reference-card').trigger('click');
  await wrapper.find('.reference-thumbnail').trigger('click');
  for (const button of wrapper.findAll('.reference-action')) await button.trigger('click');
  expect(click).not.toHaveBeenCalled();
  expect(wrapper.find('.reference-thumbnail').exists()).toBe(true);
  await wrapper.find('.reference-preview-action').trigger('click');
  expect(wrapper.find('.image-preview-large').attributes('src')).toBe('blob:locked');
  await wrapper.find('.image-preview-close').trigger('keydown', { key: 'Escape' });
  expect(wrapper.emitted('update:visible')).toBeUndefined();
  expect(wrapper.find('input[type=file]').attributes('disabled')).toBeDefined();
  expect(revoke).not.toHaveBeenCalled();
  await wrapper.setProps({ visible: false });
  expect(revoke).toHaveBeenCalledWith('blob:locked');
  wrapper.unmount();
  finish({ taskId: 'task-1', stage: 'PARSING', progress: 0 });
  await flushPromises();
  vi.unstubAllGlobals();
});

it('参考图提交、识别和完成文案说明可编辑画布与能力边界，重新打开结果仍保留', async () => {
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:reference'),
      revokeObjectURL: vi.fn(),
    }),
  );
  let started!: (snapshot: AiSceneTaskItem) => void;
  let complete!: (snapshot: AiSceneTaskItem) => void;
  vi.mocked(startAiSceneReferenceTaskApi).mockReturnValueOnce(
    new Promise((resolve) => {
      started = resolve;
    }),
  );
  vi.mocked(getAiSceneTaskApi).mockReturnValueOnce(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('参考图生成大屏');
  const input = wrapper.find('input[type=file]');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'screen.png', { type: 'image/png' })],
  });
  await input.trigger('change');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  expect(wrapper.find('.build-status').text()).toContain(
    '将识别布局、配色和组件数据并生成可编辑画布',
  );
  started({ taskId: 'task-1', stage: 'PARSING', progress: 0 });
  await flushPromises();
  expect(wrapper.find('.build-status').text()).toContain('正在识别参考图布局、配色和组件数据');
  complete({
    taskId: 'task-1',
    stage: 'DONE',
    progress: 100,
    result: {
      taskId: 'task-1',
      sceneId: 'scene-1',
      dsl: {},
      warnings: [],
      stats: { buildings: 0, pois: 0, triangles: 0, bytes: 0, elapsedMs: 1 },
    },
  });
  await flushPromises();
  expect(wrapper.find('.ok-banner').text()).toBe('可编辑画布生成成功');
  const assertScope = () => {
    const result = wrapper.find('.ai-result');
    expect(result.text()).toContain('效果取决于模型识别，不保证精确复刻');
    expect(result.text()).toContain('中央航拍/实景不会重建，需要另行配置独立底图');
  };
  expect(wrapper.findAll('button').some((button) => button.text() === '进入编辑器')).toBe(true);
  assertScope();
  await wrapper.setProps({ visible: false });
  await wrapper.setProps({ visible: true });
  expect(wrapper.find('.ok-banner').text()).toBe('可编辑画布生成成功');
  assertScope();
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it('未选图生成期间卡片与上传按钮均不能打开选择器', async () => {
  let finish!: (value: any) => void;
  vi.mocked(startAiSceneTaskApi).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const input = wrapper.find('input[type=file]');
  const click = vi.spyOn(input.element as HTMLInputElement, 'click');
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('生成场景'))!
    .trigger('click');
  expect(wrapper.find('button.reference-upload').attributes('disabled')).toBeDefined();
  await wrapper.find('.reference-card').trigger('click');
  await wrapper.find('.reference-icon').trigger('click');
  await wrapper.find('button.reference-upload').trigger('click');
  expect(click).not.toHaveBeenCalled();
  wrapper.unmount();
  finish({ taskId: 'task-1', stage: 'PARSING', progress: 0 });
  await flushPromises();
});

it.each([
  ['格式无效', new File(['x'], 'bad.gif', { type: 'image/gif' })],
  ['空文件', new File([], 'empty.png', { type: 'image/png' })],
  ['文件过大', new File([new Uint8Array(3 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' })],
])('选择%s时保留旧图并要求明确纠正', async (_label, invalid) => {
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:valid'), revokeObjectURL: vi.fn() }),
  );
  vi.mocked(startAiSceneTaskApi).mockClear();
  vi.mocked(startAiSceneReferenceTaskApi).mockClear();
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const input = wrapper.find('input[type=file]');
  const valid = new File(['valid'], 'valid.png', { type: 'image/png' });
  Object.defineProperty(input.element, 'files', { configurable: true, value: [valid] });
  await input.trigger('change');
  Object.defineProperty(input.element, 'files', { configurable: true, value: [invalid] });
  await input.trigger('change');
  expect(wrapper.find('img[alt="参考图预览"]').attributes('src')).toBe('blob:valid');
  expect(wrapper.find('[role=alert]').text()).toContain('请选择');
  const generate = wrapper.findAll('button').find((button) => button.text().includes('生成场景'))!;
  expect(generate.attributes('disabled')).toBeDefined();
  await generate.trigger('click');
  expect(startAiSceneTaskApi).not.toHaveBeenCalled();
  expect(startAiSceneReferenceTaskApi).not.toHaveBeenCalled();
  Object.defineProperty(input.element, 'files', { configurable: true, value: [valid] });
  await input.trigger('change');
  expect(wrapper.find('[role=alert]').exists()).toBe(false);
  await generate.trigger('click');
  await flushPromises();
  expect(startAiSceneReferenceTaskApi).toHaveBeenCalledWith(expect.anything(), valid);
  wrapper.unmount();
  vi.unstubAllGlobals();
});

it('无有效图时无效选择必须明确移除后才能纯文字生成', async () => {
  vi.mocked(startAiSceneTaskApi).mockClear();
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const input = wrapper.find('input[type=file]');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['x'], 'bad.gif', { type: 'image/gif' })],
  });
  await input.trigger('change');
  const generate = wrapper.findAll('button').find((button) => button.text().includes('生成场景'))!;
  expect(generate.attributes('disabled')).toBeDefined();
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('移除参考图'))!
    .trigger('click');
  expect(wrapper.find('[role=alert]').exists()).toBe(false);
  await generate.trigger('click');
  await flushPromises();
  expect(startAiSceneTaskApi).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it('显示生成按钮，生成后显示结果操作', async () => {
  const wrapper = mount(AiSceneDialog, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
  await wrapper.find('textarea').setValue('智慧园区');
  const generate = wrapper.findAll('button').find((button) => button.text().includes('生成场景'));
  expect(generate).toBeTruthy();
  await generate!.trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('场景生成成功');
  expect(wrapper.text()).toContain('进入编辑器');
  expect(wrapper.text()).toContain('打开预览');
  expect(wrapper.emitted('generated')?.[0]).toEqual(['scene-1']);
});
