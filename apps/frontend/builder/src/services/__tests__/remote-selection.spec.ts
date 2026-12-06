// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import type { CollabMember, WidgetNode } from '@dt/shared-types';

vi.mock('@/services/realtime', () => ({ realtime: { clientId: 'local' } }));
vi.mock('@dt/widgets', () => ({ WidgetRenderer: { template: '<div />' } }));

import { useEditorStore } from '@/stores/editor';
import WidgetCanvasLayer from '@/views/editor/components/WidgetCanvasLayer.vue';

const member = (clientId: string, selectedNodeId: string | null): CollabMember => ({
  clientId,
  userId: 'same-user',
  username: clientId,
  color: '#00eaff',
  canEdit: true,
  selectedNodeId,
});
const node = (id: string, visible = true): WidgetNode =>
  ({
    id,
    type: 'text',
    name: id,
    visible,
    rect: { x: 10, y: 20, width: 100, height: 50 },
  }) as WidgetNode;

describe('远端画布选中', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('选中提示独立于组件绘制层，保留同账号连接标识和服务端颜色', () => {
    const store = useEditorStore();
    store.page.nodes = [node('a'), node('overlap')];
    store.collabStatus = 'connected';
    store.collabMembers = [
      { ...member('local', 'a'), username: '张工' },
      { ...member('other-tab', 'a'), username: '张工', color: '#ffcc00' },
      { ...member('peer', 'a'), username: '李工', color: '#ff6b6b' },
    ];
    const wrapper = mount(WidgetCanvasLayer);
    const overlay = wrapper.get('.remote-selection');
    expect(overlay.element.closest('.node-hit')).toBeNull();
    const badges = wrapper.findAll('.remote-member');
    expect(badges[0].text()).toContain('张工');
    expect(badges[0].text()).toContain('连接2');
    expect(badges[0].attributes('title')).toContain('other-tab');
    expect(badges[0].attributes('style')).toContain('rgb(255, 204, 0)');
    expect(badges[1].text()).toBe('李工');
    wrapper.unmount();
  });

  it('画布边缘的成员标签锚点保持在设计表面内', async () => {
    const store = useEditorStore();
    const edge = node('edge');
    edge.rect.x = -30;
    edge.rect.y = -10;
    store.page.nodes = [edge];
    store.collabStatus = 'connected';
    store.collabMembers = [member('peer', 'edge')];
    const wrapper = mount(WidgetCanvasLayer);
    expect(wrapper.get('.remote-members').attributes('style')).toContain('left: 0px');
    expect(wrapper.get('.remote-members').attributes('style')).toContain('top: 0px');
    store.page.nodes[0]!.rect.x = 1910;
    store.page.nodes[0]!.rect.y = 1070;
    await nextTick();
    expect(wrapper.get('.remote-members').attributes('style')).toContain('left: 1740px');
    expect(wrapper.get('.remote-members').attributes('style')).toContain('top: 1062px');
    wrapper.unmount();
  });

  it('按连接过滤并随选中、节点和连接状态更新', async () => {
    const store = useEditorStore();
    store.page.nodes = [node('a'), node('hidden', false)];
    store.collabStatus = 'connected';
    store.collabMembers = [
      member('local', 'a'),
      member('other-tab', 'a'),
      member('peer', 'a'),
      member('invalid', 'missing'),
      member('hidden-peer', 'hidden'),
    ];
    const wrapper = mount(WidgetCanvasLayer);
    expect(wrapper.findAll('.remote-selection')).toHaveLength(1);
    expect(wrapper.findAll('.remote-member').map((el) => el.text())).toEqual(['other-tab', 'peer']);
    expect(wrapper.find('[data-id="a"]').attributes('style')).toContain('left: 10px');
    store.canvasScale = 0.5;
    store.page.nodes[0]!.rect.x = 30;
    await nextTick();
    expect(wrapper.find('[data-id="a"]').attributes('style')).toContain('left: 30px');
    expect(wrapper.findAll('.remote-member')).toHaveLength(2);
    store.collabMembers = [member('local', 'a'), member('other-tab', null)];
    await nextTick();
    expect(wrapper.findAll('.remote-selection')).toHaveLength(0);
    store.collabMembers = [member('peer', 'a')];
    store.page.nodes = [];
    await nextTick();
    expect(wrapper.findAll('.remote-selection')).toHaveLength(0);
    store.page.nodes = [node('a')];
    store.collabStatus = 'reconnecting';
    await nextTick();
    expect(wrapper.findAll('.remote-selection')).toHaveLength(0);
    wrapper.unmount();
  });
});
