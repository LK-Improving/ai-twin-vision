// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ComponentType, type WidgetNode } from '@dt/shared-types';
import { useEditorStore } from '@/stores/editor';
import WidgetCanvasLayer from './WidgetCanvasLayer.vue';

vi.mock('@dt/widgets', () => ({ WidgetRenderer: { template: '<div />' } }));

function node(
  id: string,
  type: ComponentType,
  x: number,
  y: number,
  width: number,
  height: number,
): WidgetNode {
  return { id, name: id, type, rect: { x, y, width, height }, props: {} } as WidgetNode;
}

describe('嵌套画布命中', () => {
  it('按缩放后的坐标命中子图表，空白处仍选中面板', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    const panel = node('panel', ComponentType.PANEL, 20, 100, 300, 200);
    panel.children = [node('pie', ComponentType.CHART_PIE, 10, 34, 200, 150)];
    store.page.nodes = [panel];
    const wrapper = mount(WidgetCanvasLayer, { global: { plugins: [pinia] } });
    const hit = wrapper.find('.node-hit');
    vi.spyOn(hit.element, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 200,
      width: 150,
      height: 100,
    } as DOMRect);
    await hit.trigger('mousedown', { button: 0, clientX: 110, clientY: 225 });
    expect(store.selectedIds).toEqual(['pie']);
    window.dispatchEvent(new MouseEvent('mouseup'));
    await hit.trigger('mousedown', { button: 0, clientX: 102, clientY: 202 });
    expect(store.selectedIds).toEqual(['panel']);
    window.dispatchEvent(new MouseEvent('mouseup'));
    wrapper.unmount();
  });
});

describe('图层组显隐', () => {
  it('关闭 DOM 图层组后不再渲染该层节点', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    const item = node('title', ComponentType.TEXT, 0, 0, 100, 30);
    item.layerId = 'layer-ui';
    store.page.nodes = [item];
    const layer = store.engineConfig.layers.find((l) => l.id === 'layer-ui');
    expect(layer).toBeTruthy();
    layer!.visible = false;
    const wrapper = mount(WidgetCanvasLayer, { global: { plugins: [pinia] } });
    expect(wrapper.findAll('.node-hit')).toHaveLength(0);
    layer!.visible = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('.node-hit')).toHaveLength(1);
    wrapper.unmount();
  });
});
