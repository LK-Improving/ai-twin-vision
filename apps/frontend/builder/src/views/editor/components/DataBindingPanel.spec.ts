// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import * as sceneApi from '@/services/api/scene';
import { DataRuntime } from '@/views/preview/runtime/data-runtime';
import type { ScriptSandbox } from '@/sandbox';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ComponentType, type WidgetNode } from '@dt/shared-types';
import { useEditorStore } from '@/stores/editor';
import DataBindingPanel from './DataBindingPanel.vue';

describe('静态数据编辑', () => {
  it('旧场景嵌套饼图展示原数据，编辑后保存并供预览运行时使用', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    const chart = {
      id: 'pie',
      type: ComponentType.CHART_PIE,
      name: '饼图',
      rect: { x: 10, y: 34, width: 100, height: 100 },
      props: { data: [{ name: '原数据', value: 3 }] },
    } as WidgetNode;
    store.page.nodes = [
      {
        id: 'panel',
        type: ComponentType.PANEL,
        name: '面板',
        rect: { x: 0, y: 0, width: 200, height: 200 },
        props: {},
        children: [chart],
      } as WidgetNode,
    ];
    store.selectNodes(['pie']);
    const wrapper = mount(DataBindingPanel, { global: { plugins: [pinia] } });
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toContain('原数据');
    expect(wrapper.text()).toContain('图表数据');
    expect(wrapper.text()).toContain('一月');
    await wrapper.find('textarea').setValue('[{"name":"修改后","value":9}]');
    const edited = store.page.nodes[0].children![0];
    expect(edited.dataBinding?.staticData).toEqual([{ name: '修改后', value: 9 }]);
    store.sceneId = 'scene';
    const save = vi.spyOn(sceneApi, 'updateSceneApi').mockResolvedValue({} as never);
    expect(await store.save()).toBe(true);
    const saved = save.mock.calls[0][1].layout!.nodes[0].children![0];
    expect(saved.dataBinding?.staticData).toEqual([{ name: '修改后', value: 9 }]);
    const runtime = new DataRuntime(
      { nodes: new Map([[saved.id, saved]]), request: vi.fn() },
      {} as ScriptSandbox,
    );
    await runtime.refresh(saved);
    expect(saved.props.__data).toEqual([{ name: '修改后', value: 9 }]);
    runtime.dispose();
    save.mockRestore();
  });

  it('已有静态绑定优先于旧 props.data', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.page.nodes = [
      {
        id: 'pie',
        type: ComponentType.CHART_PIE,
        name: '饼图',
        rect: { x: 0, y: 0, width: 100, height: 100 },
        props: { data: [{ name: '旧' }] },
        dataBinding: { staticData: [{ name: '新' }] },
      } as WidgetNode,
    ];
    store.selectNodes(['pie']);
    const wrapper = mount(DataBindingPanel, { global: { plugins: [pinia] } });
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toContain('新');
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).not.toContain('旧');
  });
  it('绑定外部数据源时不把旧图表数据当作静态绑定', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.page.nodes = [
      {
        id: 'pie',
        type: ComponentType.CHART_PIE,
        name: '饼图',
        rect: { x: 0, y: 0, width: 100, height: 100 },
        props: { data: [{ name: '旧' }] },
        dataBinding: { dataSourceId: 'source' },
      } as WidgetNode,
    ];
    store.selectNodes(['pie']);
    const wrapper = mount(DataBindingPanel, { global: { plugins: [pinia] } });
    expect(wrapper.text()).toContain('远程数据源');
    expect(wrapper.text()).not.toContain('静态数据');
    expect(store.page.nodes[0].dataBinding?.staticData).toBeUndefined();
  });

  it('无效 JSON 不覆盖已保存数据，修正后正常提交并预览', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.page.nodes = [
      {
        id: 'chart',
        type: ComponentType.CHART_BAR,
        name: '图表',
        rect: { x: 0, y: 0, width: 100, height: 100 },
        props: {},
        dataBinding: { staticData: [{ name: '原值', value: 1 }] },
      } as WidgetNode,
    ];
    store.selectNodes(['chart']);
    const wrapper = mount(DataBindingPanel, { global: { plugins: [pinia] } });
    const input = wrapper.find('textarea');
    await input.setValue('{');
    expect(wrapper.text()).toContain('JSON 格式无效');
    expect(store.page.nodes[0].dataBinding?.staticData).toEqual([{ name: '原值', value: 1 }]);
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('预览数据'))!
      .trigger('click');
    expect(wrapper.text()).not.toContain('预览成功');
    await input.setValue('[{"name":"新值","value":2}]');
    expect(wrapper.text()).not.toContain('JSON 格式无效');
    expect(store.page.nodes[0].dataBinding?.staticData).toEqual([{ name: '新值', value: 2 }]);
    expect(wrapper.text()).toContain('数据示例');
  });
});
