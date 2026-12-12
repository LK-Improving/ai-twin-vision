// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ActionType, ComponentType, type WidgetNode } from '@dt/shared-types';
import { WidgetRenderer, evaluateVisibleExpr } from '@dt/widgets';
import { useEditorStore } from '@/stores/editor';
import { EventRuntime } from '@/views/preview/runtime/event-runtime';
import { DataRuntime } from '@/views/preview/runtime/data-runtime';
import type { CollabTransport } from '@/services/collab';
import type { ScriptSandbox } from '@/sandbox';
import StateVarsPanel from './StateVarsPanel.vue';
import DataBindingPanel from './DataBindingPanel.vue';
import PropertyPanel from './PropertyPanel.vue';

describe('P3 编辑器全局变量与多页/多视角联动', () => {
  it('StateVarsPanel 支持新增、多页预设、修改值、删除与撤销/重做', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.resetHistory();

    const wrapper = mount(StateVarsPanel, { global: { plugins: [pinia] } });

    // 一键多页预设
    await wrapper.get('button[title="添加多页切换默认变量 activePage"]').trigger('click');
    expect(store.resolvedStateVars.activePage).toBe('综合总览');
    expect(store.page.variables?.some((v) => v.key === 'activePage')).toBe(true);

    // 新增数字变量
    await wrapper
      .findAll('button')
      .find((b) => b.text().trim() === '新增')!
      .trigger('click');
    const form = wrapper.get('[data-testid="state-var-add-form"]');
    const inputs = form.findAll('input');
    await inputs[0].setValue('alarmThreshold');
    await form.get('select').setValue('number');
    await inputs[1].setValue('告警阈值');
    await inputs[2].setValue('85');
    await form
      .findAll('button')
      .find((b) => b.text().includes('确认添加'))!
      .trigger('click');

    expect(store.resolvedStateVars.alarmThreshold).toBe(85);
    expect(wrapper.find('[data-var-key="alarmThreshold"]').exists()).toBe(true);

    // 编辑字符串变量值
    const pageItem = wrapper.get('[data-var-key="activePage"]');
    await pageItem.get('input').setValue('环保监管');
    expect(store.resolvedStateVars.activePage).toBe('环保监管');

    // 撤销与重做
    store.undo();
    expect(store.resolvedStateVars.activePage).toBe('综合总览');
    store.redo();
    expect(store.resolvedStateVars.activePage).toBe('环保监管');

    // 删除变量
    store.removeStateVar('alarmThreshold');
    expect(store.resolvedStateVars.alarmThreshold).toBeUndefined();
    wrapper.unmount();
  });

  it('WidgetRenderer 条件显隐：运行态为假隐藏，编辑态半透明加角标', async () => {
    expect(evaluateVisibleExpr("activePage === '环保监管'", { activePage: '环保监管' })).toBe(true);
    expect(evaluateVisibleExpr("{{ activePage === '环保监管' }}", { activePage: '综合总览' })).toBe(
      false,
    );
    expect(evaluateVisibleExpr('invalid ??? expr', { activePage: '综合总览' })).toBe(true);

    const node: WidgetNode = {
      id: 'env-panel',
      type: ComponentType.TEXT,
      name: '环保专题',
      rect: { x: 0, y: 0, width: 200, height: 60 },
      props: { text: '当前专题：{{ activePage }}' },
      visibleExpr: "activePage === '环保监管'",
    };

    // 编辑态：为假时仍保留可见，但添加半透明样式与「条件隐藏」徽标
    const editWrapper = mount(WidgetRenderer, {
      props: { node, runtime: false, stateVars: { activePage: '综合总览' } },
    });
    expect(editWrapper.classes()).toContain('dt-widget--cond-hidden');
    expect(editWrapper.find('.dt-widget__cond-badge').text()).toBe('条件隐藏');
    expect((editWrapper.element as HTMLElement).style.display).not.toBe('none');

    await editWrapper.setProps({ stateVars: { activePage: '环保监管' } });
    expect(editWrapper.classes()).not.toContain('dt-widget--cond-hidden');
    expect(editWrapper.find('.dt-widget__cond-badge').exists()).toBe(false);
    editWrapper.unmount();

    // 运行态：为假时直接 display: none，切换变量后恢复显示
    const runWrapper = mount(WidgetRenderer, {
      props: { node, runtime: true, stateVars: { activePage: '综合总览' } },
    });
    expect((runWrapper.element as HTMLElement).style.display).toBe('none');
    await runWrapper.setProps({ stateVars: { activePage: '环保监管' } });
    expect((runWrapper.element as HTMLElement).style.display).not.toBe('none');
    runWrapper.unmount();
  });

  it('NavTabs 点击冒泡 dt-widget-event 驱动 SET_VARIABLE 与条件 CAMERA_FLY_TO 多视角联动', async () => {
    const vars: Record<string, unknown> = { activePage: '综合总览' };
    const flyTo = vi.fn();

    const navNode: WidgetNode = {
      id: 'nav-1',
      type: ComponentType.NAV_TABS,
      name: '底部导航',
      rect: { x: 0, y: 0, width: 520, height: 44 },
      props: {
        tabs: ['综合总览', '环保监管', '安全生产'],
        activeTab: '{{ activePage }}',
      },
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const slot = document.createElement('div');
    slot.setAttribute('data-node-id', 'nav-1');
    host.appendChild(slot);

    const wrapper = mount(WidgetRenderer, {
      attachTo: slot,
      props: { node: navNode, runtime: true, stateVars: vars },
    });

    // 轻量模拟沙箱条件求值（验证 payload 已作为 data 传入）
    const fakeSandbox = {
      evalExpression: vi.fn(async (expr: string, data: unknown) => {
        const d = (data ?? {}) as { tab?: string; index?: number };
        if (expr.includes('环保监管')) return { ok: true, value: d.tab === '环保监管', logs: [] };
        return { ok: true, value: false, logs: [] };
      }),
    } as unknown as ScriptSandbox;

    const runtime = new EventRuntime(
      {
        viewer: { flyTo } as unknown as import('@dt/rendering-engine').TwinViewer,
        getVar: (k) => vars[k],
        setVar: (k, v) => {
          vars[k] = v;
        },
        getVars: () => ({ ...vars }),
        nodes: new Map([[navNode.id, navNode]]),
        container: host,
        request: vi.fn(),
      },
      fakeSandbox,
    );

    runtime.setBindings([
      {
        id: 'ev-1',
        sourceId: 'nav-1',
        event: 'change',
        enabled: true,
        actions: [
          {
            id: 'a-1',
            type: ActionType.SET_VARIABLE,
            params: { variable: 'activePage', value: '{{ data.tab }}' },
          },
          {
            id: 'a-2',
            type: ActionType.CAMERA_FLY_TO,
            condition: "data.tab === '环保监管'",
            params: { view: { longitude: 121.55, latitude: 30.12, height: 800 } },
          },
        ],
      },
    ]);
    runtime.bindDomEvents();

    // 点击「环保监管」标签
    const buttons = wrapper.findAll('button.dt-nav-tabs__item');
    await buttons[1].trigger('click');
    await Promise.resolve();
    await Promise.resolve();

    expect(vars.activePage).toBe('环保监管');
    expect(flyTo).toHaveBeenCalledTimes(1);
    expect(flyTo).toHaveBeenCalledWith({ longitude: 121.55, latitude: 30.12, height: 800 });

    // 点击「安全生产」标签：变量切换，但条件相机飞行不触发
    await buttons[2].trigger('click');
    await Promise.resolve();
    await Promise.resolve();

    expect(vars.activePage).toBe('安全生产');
    expect(flyTo).toHaveBeenCalledTimes(1);

    runtime.dispose();
    wrapper.unmount();
    host.remove();
  });

  it('DataBindingPanel 在脚本模式与转换脚本处使用 CodeMirror 6，并支持全局变量模板', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.upsertStateVar({
      key: 'activePage',
      label: '当前专题',
      type: 'string',
      defaultValue: '综合总览',
    });
    store.page.nodes = [
      {
        id: 'txt-1',
        type: ComponentType.TEXT,
        name: '标题文本',
        rect: { x: 0, y: 0, width: 200, height: 60 },
        props: { text: '默认' },
        dataBinding: { mode: 'static', staticData: { text: '静态' } },
      } as WidgetNode,
    ];
    store.selectNodes(['txt-1']);

    const wrapper = mount(DataBindingPanel, { global: { plugins: [pinia] } });
    // 非脚本模式：转换脚本使用 CodeMirror 6
    expect(wrapper.find('[data-testid="transform-script-editor"] .cm-content').exists()).toBe(true);

    // 切到 script 模式：JS 脚本使用 CodeMirror 6，点击「全局变量」模板插入 ctx.vars.activePage
    await wrapper.get('select').setValue('script');
    const scriptEditor = wrapper.get('[data-testid="data-script-editor"] .cm-content');

    await wrapper
      .findAll('button')
      .find((b) => b.text().trim() === '全局变量')!
      .trigger('click');
    expect(store.page.nodes[0].dataBinding?.script).toContain('ctx.vars.activePage');
    expect(scriptEditor.text()).toContain('ctx.vars.activePage');
    wrapper.unmount();
  });

  it('回归：变量新增拦截重名与保留字，连续新增/删除各自独立撤销，object 草稿不跳重排', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.resetHistory();

    const wrapper = mount(StateVarsPanel, { global: { plugins: [pinia] } });
    await wrapper.get('button[title="添加多页切换默认变量 activePage"]').trigger('click');

    // 保留字与重名校验
    await wrapper
      .findAll('button')
      .find((b) => b.text().trim() === '新增')!
      .trigger('click');
    const form = wrapper.get('[data-testid="state-var-add-form"]');
    await form.findAll('input')[0].setValue('vars');
    await form
      .findAll('button')
      .find((b) => b.text().includes('确认添加'))!
      .trigger('click');
    expect(form.text()).toContain('保留关键字');

    await form.findAll('input')[0].setValue('activePage');
    await form
      .findAll('button')
      .find((b) => b.text().includes('确认添加'))!
      .trigger('click');
    expect(form.text()).toContain('已存在');

    // 新增第二个对象变量（验证 600ms 内连续新增不折叠为单条撤销，且 JSON 草稿不强制改写用户输入）
    await form.findAll('input')[0].setValue('meta');
    await form.get('select').setValue('object');
    await form.findAll('input')[2].setValue('{"a":1}');
    await form
      .findAll('button')
      .find((b) => b.text().includes('确认添加'))!
      .trigger('click');
    expect(store.resolvedStateVars.meta).toEqual({ a: 1 });

    // 编辑紧凑单行 JSON：提交后 textarea 保留原草稿文本而不强行格式化跳光标
    const jsonBox = wrapper.get('[data-var-key="meta"] textarea');
    await jsonBox.setValue('{"a":2,"b":3}');
    expect(store.resolvedStateVars.meta).toEqual({ a: 2, b: 3 });
    expect((jsonBox.element as HTMLTextAreaElement).value).toBe('{"a":2,"b":3}');

    // 仅撤销一次应撤回 meta 的修改（而非连带撤掉 activePage）
    store.undo();
    expect(store.resolvedStateVars.meta).toEqual({ a: 1 });
    expect(store.resolvedStateVars.activePage).toBe('综合总览');

    // 再撤销一次撤回 meta 的新增，activePage 仍在
    store.undo();
    expect(store.resolvedStateVars.meta).toBeUndefined();
    expect(store.resolvedStateVars.activePage).toBe('综合总览');
    wrapper.unmount();
  });

  it('回归：Yjs 协同会话下清空 visibleExpr 能标脏、同步并撤销，不复活旧值', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.page.nodes = [
      {
        id: 'n-vis',
        type: ComponentType.TEXT,
        name: '条件卡片',
        rect: { x: 0, y: 0, width: 200, height: 60 },
        props: { text: 'hello' },
        visibleExpr: "activePage === '环保监管'",
      } as WidgetNode,
    ];
    store.selectNodes(['n-vis']);

    const sendCollabUpdate = vi.fn();
    let syncHandler:
      | ((payload: {
          sceneId: string;
          state: string;
          version: number;
          canEdit: boolean;
          members: [];
        }) => void)
      | null = null;
    const mockTransport: CollabTransport = {
      connected: true,
      ensure: vi.fn(async () => {}),
      joinCollab: vi.fn((sceneId: string) => {
        syncHandler?.({ sceneId, state: '', version: 1, canEdit: true, members: [] });
      }),
      leaveCollab: vi.fn(),
      sendCollabUpdate,
      sendCollabAwareness: vi.fn(),
      onConnection: vi.fn(() => () => {}),
      onCollabSync: vi.fn((handler) => {
        syncHandler = handler as typeof syncHandler;
        return () => {};
      }),
      onCollabUpdate: vi.fn(() => () => {}),
      onCollabMembers: vi.fn(() => () => {}),
      onCollabError: vi.fn(() => () => {}),
    };
    await store.startCollab('s1', mockTransport);
    store.dirty = false;

    const wrapper = mount(PropertyPanel, { global: { plugins: [pinia] } });
    const exprInput = wrapper.get('input[placeholder*="activePage"]');
    await exprInput.setValue('');

    expect(store.page.nodes[0].visibleExpr).toBe('');
    expect(store.dirty).toBe(true);
    expect(sendCollabUpdate).toHaveBeenCalled();

    // 撤销可恢复原表达式，重做再清空
    store.undo();
    expect(store.page.nodes[0].visibleExpr).toBe("activePage === '环保监管'");
    store.redo();
    expect(store.page.nodes[0].visibleExpr).toBe('');

    store.stopCollab();
    wrapper.unmount();
  });

  it('回归：DataRuntime.refreshScripts 在脚本运行中排队补跑最新 stateVars，不丢失最后一次状态', async () => {
    let vars: Record<string, unknown> = { activePage: '综合总览' };
    const resolvers: Array<(res: { ok: boolean; value: unknown; logs: string[] }) => void> = [];
    const seenVars: unknown[] = [];

    const runDataScript = vi.fn(
      (_code: string, _prev: unknown, _sig?: AbortSignal, snapshot?: Record<string, unknown>) => {
        seenVars.push(snapshot?.activePage);
        return new Promise<{ ok: boolean; value: unknown; logs: string[] }>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const node: WidgetNode = {
      id: 'script-sync',
      type: ComponentType.TEXT,
      name: '脚本文本',
      rect: { x: 0, y: 0, width: 100, height: 40 },
      props: {},
      dataBinding: { mode: 'script', script: 'return { text: ctx.vars.activePage };' },
    };
    const runtime = new DataRuntime(
      {
        nodes: new Map([[node.id, node]]),
        request: vi.fn(),
        getVars: () => vars,
      },
      { runDataScript } as unknown as ScriptSandbox,
    );

    // 第一次触发运行中，连续切换两次变量并触发 refreshScripts
    runtime.bind(node);
    expect(runDataScript).toHaveBeenCalledTimes(1);
    vars = { activePage: '环保监管' };
    runtime.refreshScripts();
    vars = { activePage: '安全生产' };
    runtime.refreshScripts();
    // 执行中不重叠启动
    expect(runDataScript).toHaveBeenCalledTimes(1);

    // 第一次结束后应自动以最新变量「安全生产」补跑一次
    resolvers[0]({ ok: true, value: { text: '综合总览' }, logs: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(runDataScript).toHaveBeenCalledTimes(2);
    expect(seenVars).toEqual(['综合总览', '安全生产']);

    resolvers[1]({ ok: true, value: { text: '安全生产' }, logs: [] });
    await Promise.resolve();
    expect(node.props.__data).toEqual({ text: '安全生产' });
    runtime.dispose();
  });

  it('回归：PanelBox 嵌套子 NavTabs 点击只触发子节点事件，不误触发父容器绑定', async () => {
    const childNav: WidgetNode = {
      id: 'child-nav',
      type: ComponentType.NAV_TABS,
      name: '嵌套导航',
      rect: { x: 10, y: 40, width: 400, height: 44 },
      props: { tabs: ['总览', '环保'] },
    };
    const panelNode: WidgetNode = {
      id: 'parent-panel',
      type: ComponentType.PANEL,
      name: '外层面板',
      rect: { x: 0, y: 0, width: 500, height: 200 },
      props: { title: '容器' },
      children: [childNav],
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const slot = document.createElement('div');
    slot.setAttribute('data-node-id', panelNode.id);
    host.appendChild(slot);

    const wrapper = mount(WidgetRenderer, {
      attachTo: slot,
      props: { node: panelNode, runtime: true, stateVars: {} },
    });

    const vars: Record<string, unknown> = {};
    const runtime = new EventRuntime({
      viewer: null,
      getVar: (k) => vars[k],
      setVar: (k, v) => {
        vars[k] = v;
      },
      getVars: () => ({ ...vars }),
      nodes: new Map([
        [panelNode.id, panelNode],
        [childNav.id, childNav],
      ]),
      container: host,
      request: vi.fn(),
    });
    runtime.setBindings([
      {
        id: 'ev-parent',
        sourceId: panelNode.id,
        event: 'change',
        enabled: true,
        actions: [
          {
            id: 'a-p',
            type: ActionType.SET_VARIABLE,
            params: { variable: 'parentHit', value: 'yes' },
          },
        ],
      },
      {
        id: 'ev-child',
        sourceId: childNav.id,
        event: 'change',
        enabled: true,
        actions: [
          {
            id: 'a-c',
            type: ActionType.SET_VARIABLE,
            params: { variable: 'activePage', value: '{{ data.tab }}' },
          },
        ],
      },
    ]);
    runtime.bindDomEvents();

    const buttons = wrapper.findAll('button.dt-nav-tabs__item');
    await buttons[1].trigger('click');
    await Promise.resolve();

    expect(vars.activePage).toBe('环保');
    expect(vars.parentHit).toBeUndefined();

    runtime.dispose();
    wrapper.unmount();
    host.remove();
  });

  it('回归：quickBindNavTabsVariable 同步写入 activeTab 且单次撤销完整回退', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useEditorStore();
    store.page.nodes = [
      {
        id: 'nav-q',
        type: ComponentType.NAV_TABS,
        name: '底部导航',
        rect: { x: 0, y: 0, width: 520, height: 44 },
        props: { tabs: '总览,环保,安全' },
      } as WidgetNode,
    ];
    store.resetHistory();

    store.quickBindNavTabsVariable('nav-q', 'activePage', '总览');
    expect(store.resolvedStateVars.activePage).toBe('总览');
    expect(store.page.nodes[0].props.activeTab).toBe('{{ activePage }}');
    expect(store.page.events).toHaveLength(1);

    // 单次撤销完整回退全部三项改动
    store.undo();
    expect(store.resolvedStateVars.activePage).toBeUndefined();
    expect(store.page.nodes[0].props.activeTab).toBeUndefined();
    expect(store.page.events).toHaveLength(0);
  });
});
