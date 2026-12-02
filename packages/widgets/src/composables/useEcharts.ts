import * as echarts from 'echarts';
import { onMounted, onBeforeUnmount, watch, type Ref } from 'vue';

export type EChartsOptionBuilder = () => echarts.EChartsOption;

/**
 * ECharts 组合式封装。
 *
 * 统一处理：初始化、容器尺寸变化（window resize）、配置变化（watch 后 setOption）、卸载 dispose。
 * 组件只需传入「构建 option 的函数」与「需要监听的依赖 getter」。
 */
export function useEcharts(
  elRef: Ref<HTMLElement | null>,
  buildOption: EChartsOptionBuilder,
  watchSource?: () => unknown,
) {
  let chart: echarts.ECharts | null = null;
  let rafId = 0;

  const resize = () => chart?.resize();

  const scheduleUpdate = () => {
    if (!chart || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (chart) {
        // lazyUpdate: true 让 ECharts 在同一绘制周期内合并多次更新，避免高频数据推送阻塞主线程
        chart.setOption(buildOption(), { notMerge: true, lazyUpdate: true });
      }
    });
  };

  onMounted(() => {
    if (elRef.value) {
      chart = echarts.init(elRef.value, undefined, { renderer: 'canvas' });
      chart.setOption(buildOption());
    }
    window.addEventListener('resize', resize);
  });

  if (watchSource) {
    watch(watchSource, scheduleUpdate, { deep: true });
  }

  onBeforeUnmount(() => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    window.removeEventListener('resize', resize);
    chart?.dispose();
    chart = null;
  });

  return {
    resize,
    getInstance: () => chart,
  };
}
