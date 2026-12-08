// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { ComponentType, type WidgetNode } from '@dt/shared-types';
import WidgetRenderer from '../../../../../../../packages/widgets/src/runtime/WidgetRenderer.vue';
import { DataRuntime, type RealtimeChannel } from '@/views/preview/runtime/data-runtime';
import { resetComputeClient } from '@dt/data-processor';
import type { ScriptSandbox } from '@/sandbox';
import ChartPie from '../../../../../../../packages/widgets/src/components/chart/ChartPie.vue';
import StatBlock from '../../../../../../../packages/widgets/src/components/ui/StatBlock.vue';

const chartOption = vi.hoisted(() => ({ build: undefined as (() => any) | undefined }));
vi.mock('../../../../../../../packages/widgets/src/composables/useEcharts', () => ({
  useEcharts: (_el: unknown, build: () => unknown) => {
    chartOption.build = build;
    return { resize: vi.fn() };
  },
}));

vi.mock('../../../../../../../packages/widgets/src/registry', () => {
  const component = defineComponent({
    props: ['data'],
    setup(props, { slots }) {
      return () => h('div', { class: 'value' }, [JSON.stringify(props.data), slots.default?.()]);
    },
  });
  return { getWidget: () => ({ component, defaultProps: {} }) };
});

function node(id: string, dataBinding?: WidgetNode['dataBinding']): WidgetNode {
  return {
    id,
    type: ComponentType.CHART_BAR,
    name: id,
    rect: { x: 0, y: 0, width: 100, height: 100 },
    props: {},
    dataBinding,
  } as WidgetNode;
}

describe('组件数据渲染', () => {
  it('参考图紧凑指标保留单位并移除超出区域的装饰', async () => {
    const config = { compact: true, items: [{ label: '工业产值', value: 492.53, unit: '亿元' }] };
    const wrapper = mount(StatBlock, { props: { config } });
    expect(wrapper.classes()).toContain('dt-stat-block--compact');
    expect(wrapper.find('.dt-stat-block__unit').text()).toBe('亿元');
    expect(wrapper.find('.dt-stat-block__icon').exists()).toBe(false);
    await wrapper.setProps({ config: { ...config, compact: false } });
    expect(wrapper.find('.dt-stat-block__icon').exists()).toBe(true);
    wrapper.unmount();
  });
  it('饼图选项使用更新的数据而非旧 config.data', async () => {
    const wrapper = mount(ChartPie, {
      props: { config: { data: [{ name: '旧', value: 1 }] }, data: [{ name: '新', value: 8 }] },
    });
    expect(chartOption.build!().series[0].data).toEqual([{ name: '新', value: 8 }]);
    await wrapper.setProps({ data: [{ name: '再次修改', value: 12 }] });
    expect(chartOption.build!().series[0].data).toEqual([{ name: '再次修改', value: 12 }]);
    wrapper.unmount();
  });
  it('编辑画布显示静态数组及字段映射结果', async () => {
    const rows = [{ name: '一月', value: 120 }];
    const wrapper = mount(WidgetRenderer, { props: { node: node('chart', { staticData: rows }) } });
    expect(wrapper.find('.value').text()).toContain(JSON.stringify(rows));
    await wrapper.setProps({
      node: node('chart', { staticData: { result: { rows } }, fieldMap: { data: 'result.rows' } }),
    });
    expect(wrapper.find('.value').text()).toContain(JSON.stringify(rows));
  });

  it('运行时字段映射输出可直接供图表消费', async () => {
    const rows = [{ name: '一月', value: 5 }];
    const chart = node('chart', {
      staticData: { payload: { rows } },
      fieldMap: { data: 'payload.rows' },
    });
    const runtime = new DataRuntime(
      { nodes: new Map([[chart.id, chart]]), request: vi.fn() },
      {} as ScriptSandbox,
    );
    await runtime.refresh(chart);
    const wrapper = mount(WidgetRenderer, {
      props: { node: chart, runtime: true, data: chart.props.__data },
    });
    expect(wrapper.find('.value').text()).toBe(JSON.stringify(rows));
    runtime.dispose();
  });

  it('Worker 故障时保留最新点位并聚合一次，旧轮询与重新绑定的结果不会串写', async () => {
    vi.useFakeTimers();
    let starts = 0;
    const fail: Array<() => void> = [];
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          starts += 1;
        }
        onerror?: () => void;
        postMessage() {
          fail.push(() => this.onerror?.());
        }
        terminate() {}
      },
    );
    const binding = {
      mode: 'device' as const,
      deviceId: 'device',
      propertyCode: 'temp',
      refreshInterval: 0,
    };
    const first = node('first', binding);
    const second = node('second', binding);
    const any = node('any', { ...binding, propertyCode: undefined });
    let push!: Parameters<RealtimeChannel['onTelemetry']>[0];
    const channel: RealtimeChannel = {
      connected: true,
      subscribeDevices: vi.fn(),
      unsubscribeDevices: vi.fn(),
      onTelemetry(handler) {
        push = handler;
        return vi.fn();
      },
      onConnection: () => vi.fn(),
    };
    const polls: Array<() => void> = [];
    const request = vi.fn(() => new Promise((resolve) => polls.push(() => resolve({ value: 1 }))));
    const onError = vi.fn();
    const runtime = new DataRuntime(
      {
        nodes: new Map(),
        request: request as ConstructorParameters<typeof DataRuntime>[0]['request'],
        onError,
      },
      {} as ScriptSandbox,
    );
    try {
      runtime.attachRealtime(channel);
      for (const widget of [first, second, any]) runtime.bind(widget);
      const timestamp = '2026-12-07T10:00:00Z';
      const send = (...points: Array<[string, number]>) =>
        push({
          deviceId: 'device',
          points: points.map(([propertyCode, value]) => ({ propertyCode, value, timestamp })),
        });
      send(['temp', 10], ['temp', 30], ['state', 5]);
      await vi.advanceTimersByTimeAsync(120);
      expect(starts).toBe(1);
      fail.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
      for (const widget of [first, second]) {
        expect(widget.props.__data).toEqual({ propertyCode: 'temp', value: 30, timestamp });
        expect(widget.props.__telemetry).toMatchObject({ count: 2, last: 30, avg: 20, timestamp });
      }
      expect(any.props.__telemetry).toMatchObject({ propertyCode: 'state', last: 5, count: 1 });
      polls.splice(0).forEach((resolve) => resolve());
      await vi.advanceTimersByTimeAsync(0);
      expect(first.props.__data).toMatchObject({ value: 30 });

      send(['temp', 50]);
      await vi.advanceTimersByTimeAsync(120);
      expect(starts).toBe(2);
      runtime.bind(first);
      fail.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.props.__data).toMatchObject({ value: 30 });
      expect(first.props.__telemetry).toBeUndefined();
      expect(second.props.__data).toMatchObject({ value: 50 });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
      resetComputeClient();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('轮询超过刷新间隔时仍接受已完成的新数据，并忽略迟到的旧响应', async () => {
    vi.useFakeTimers();
    const widget = node('poll', { mode: 'device', deviceId: 'device', refreshInterval: 200 });
    const pending: Array<(value: number) => void> = [];
    const request = <T>() =>
      new Promise<T>((resolve) => {
        pending.push((value) => resolve({ value } as T));
      });
    const runtime = new DataRuntime({ nodes: new Map(), request }, {} as ScriptSandbox);
    try {
      runtime.bind(widget);
      await vi.advanceTimersByTimeAsync(200);
      pending[0](1);
      await vi.advanceTimersByTimeAsync(0);
      expect(widget.props.__data).toEqual({ value: 1 });
      await vi.advanceTimersByTimeAsync(200);
      pending[2](3);
      await vi.advanceTimersByTimeAsync(0);
      pending[1](2);
      await vi.advanceTimersByTimeAsync(0);
      expect(widget.props.__data).toEqual({ value: 3 });

      const subscribeDevices = vi.fn();
      runtime.attachRealtime({
        connected: true,
        subscribeDevices,
        unsubscribeDevices: vi.fn(),
        onTelemetry: () => vi.fn(),
        onConnection: () => vi.fn(),
      });
      expect(subscribeDevices).toHaveBeenCalledWith(['device']);
      expect(pending).toHaveLength(4);
      pending[3](4);
      await vi.advanceTimersByTimeAsync(600);
      expect(pending).toHaveLength(4);
      expect(widget.props.__data).toEqual({ value: 4 });
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('脚本间隔至少 200ms，执行中跳过触发，停止后不再写入', async () => {
    vi.useFakeTimers();
    const widget = node('script', { mode: 'script', script: 'return 1', refreshInterval: 1 });
    let complete!: (result: { ok: boolean; value: number; logs: string[] }) => void;
    const runDataScript = vi.fn(
      () =>
        new Promise<{ ok: boolean; value: number; logs: string[] }>((resolve) => {
          complete = resolve;
        }),
    );
    const runtime = new DataRuntime({ nodes: new Map(), request: vi.fn() }, {
      runDataScript,
    } as unknown as ScriptSandbox);
    try {
      runtime.bind(widget);
      await vi.advanceTimersByTimeAsync(200);
      expect(runDataScript).toHaveBeenCalledTimes(1);
      complete({ ok: true, value: 1, logs: [] });
      await vi.advanceTimersByTimeAsync(199);
      expect(runDataScript).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runDataScript).toHaveBeenLastCalledWith('return 1', 1, expect.any(AbortSignal));
      runtime.stop(widget.id);
      complete({ ok: true, value: 2, logs: [] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(runDataScript).toHaveBeenCalledTimes(2);
      expect(widget.props.__data).toBe(1);
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('运行态解包图表映射，子节点使用自身数据而非父节点', () => {
    const rows = [{ name: '子', value: 12 }];
    const child = node('child', { fieldMap: { data: 'rows' } });
    child.props = { __data: { data: rows } };
    const parent = { ...node('parent'), type: ComponentType.PANEL, children: [child] };
    const wrapper = mount(WidgetRenderer, {
      props: { node: parent, runtime: true, data: { parent: true } },
    });
    const values = wrapper.findAll('.value');
    expect(values[0].text()).toContain('parent');
    expect(values[1].text()).toBe(JSON.stringify(rows));
  });
});
