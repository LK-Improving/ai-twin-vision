// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { DEFAULT_ENGINE_CONFIG, type WidgetNode } from '@dt/shared-types';
import { useEditorStore } from '@/stores/editor';
import OutlineTreePanel from './OutlineTreePanel.vue';
import { deepClone } from '@/views/editor/utils/object';

vi.mock('@dt/widgets', () => ({
  getWidget: (type: string) => ({
    name: type,
    type,
    defaultRect: { x: 0, y: 0, width: 10, height: 10 },
    defaultProps: {},
  }),
}));

function node(id: string, name: string, extra: Partial<WidgetNode> = {}): WidgetNode {
  return {
    id,
    type: 'TEXT',
    name,
    rect: { x: 0, y: 0, width: 40, height: 20 },
    props: {},
    layerId: 'layer-ui',
    visible: true,
    locked: false,
    ...extra,
  };
}

describe('图层树搜索与定位', () => {
  it('搜索保留祖先，画布选中后展开并滚动，隐藏锁定删除排序仍可用', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.engineConfig = deepClone(DEFAULT_ENGINE_CONFIG);
    store.page.nodes = [
      node('panel', '企业列表面板', {
        children: [node('kpi', '顶部指标'), node('list', '企业列表')],
      }),
      node('other', '底栏时间'),
    ];
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const wrapper = mount(OutlineTreePanel, { global: { plugins: [pinia] } });

    expect(wrapper.text()).toContain('企业列表面板');
    expect(wrapper.text()).toContain('顶部指标');
    await wrapper.get('input[aria-label="搜索图层"]').setValue('指标');
    expect(wrapper.text()).toContain('企业列表面板');
    expect(wrapper.text()).toContain('顶部指标');
    expect(wrapper.find('[data-id="other"]').exists()).toBe(false);
    expect(wrapper.find('[data-id="list"]').exists()).toBe(false);

    await wrapper.get('input[aria-label="搜索图层"]').setValue('');
    await wrapper.get('[data-id="panel"] .expand-btn').trigger('click');
    expect(wrapper.find('[data-id="kpi"]').exists()).toBe(false);

    store.selectNodes(['kpi']);
    await nextTick();
    await nextTick();
    const row = wrapper.get('[data-id="kpi"]');
    expect(row.classes()).toContain('selected');
    expect(wrapper.get('[data-id="panel"]').classes()).not.toContain('selected');
    expect(scroll).toHaveBeenCalled();

    await row.get('.item-actions').findAll('svg')[0].trigger('click');
    expect(store.page.nodes[0].children?.[0].visible).toBe(false);
    await row.get('.item-actions').findAll('svg')[1].trigger('click');
    expect(store.page.nodes[0].children?.[0].locked).toBe(true);

    await wrapper.get('[data-id="other"]').trigger('contextmenu');
    await wrapper.get('.ctx-menu').findAll('li').at(-1)!.trigger('click');
    expect(store.page.nodes.map((item) => item.id)).toEqual(['panel']);

    store.page.nodes = [node('a', '甲'), node('b', '乙')];
    await nextTick();
    await wrapper.get('[data-id="a"]').trigger('contextmenu');
    const down = wrapper
      .get('.ctx-menu')
      .findAll('li')
      .find((item) => item.text() === '下移一层');
    await down!.trigger('click');
    expect(store.page.nodes.map((item) => item.id)).toEqual(['b', 'a']);
    wrapper.unmount();
  });
});
