import { describe, it, expect, vi, afterEach } from 'vitest';
import { PerformanceMonitor } from '../perf/monitor';
import { LodController } from '../three/lod-controller';
import { EventBus } from '../core/event-bus';
import { Picker } from '../interaction/picker';
import { DEFAULT_LOD_CONFIG } from '@dt/shared-types';

describe('阶段 4：性能监控与资源治理单测', () => {
  const originalMemoryDesc = Object.getOwnPropertyDescriptor(performance, 'memory');

  afterEach(() => {
    if (originalMemoryDesc) {
      Object.defineProperty(performance, 'memory', originalMemoryDesc);
    } else {
      delete (performance as unknown as Record<string, unknown>).memory;
    }
  });

  it('PerformanceMonitor 在浏览器不提供 performance.memory 时返回 null（严禁记为 0）', () => {
    delete (performance as unknown as Record<string, unknown>).memory;
    const monitor = new PerformanceMonitor({ entityCount: () => 5 });
    expect(monitor.memoryMb).toBeNull();
    const stats = monitor.getStats();
    expect(stats.memoryMb).toBeNull();
    expect(stats.entityCount).toBe(5);
  });

  it('PerformanceMonitor 在提供 performance.memory 时返回准确 MB 数值', () => {
    Object.defineProperty(performance, 'memory', {
      configurable: true,
      value: { usedJSHeapSize: 128 * 1024 * 1024 },
    });
    const monitor = new PerformanceMonitor({ entityCount: () => 3 });
    expect(monitor.memoryMb).toBeCloseTo(128, 1);
    expect(monitor.getStats().memoryMb).toBe(128);
  });

  it('LodController.considerDegrade 在 memoryMb 为 null 时跳过内存阈值判定', () => {
    const lod = new LodController({
      ...DEFAULT_LOD_CONFIG,
      autoDegradeFps: 30,
      autoDegradeMemoryMb: 512,
    });
    // FPS 正常、内存缺失（null）：不应触发降级
    expect(lod.considerDegrade(60, null)).toEqual({ changed: false, level: 0 });
    // FPS 低于阈值、内存缺失（null）：仍应触发降级
    expect(lod.considerDegrade(20, null)).toEqual({ changed: true, level: 1 });
  });

  it('EventBus.listenerCount 准确追踪订阅者数量', () => {
    const bus = new EventBus();
    expect(bus.listenerCount('hover')).toBe(0);
    const off1 = bus.on('hover', () => {});
    const off2 = bus.on('hover', () => {});
    expect(bus.listenerCount('hover')).toBe(2);
    off1();
    expect(bus.listenerCount('hover')).toBe(1);
    off2();
    expect(bus.listenerCount('hover')).toBe(0);
  });

  it('Picker 无 hover 监听者时 pointermove 短路，不触发 Cesium pick / pickPosition', () => {
    const listeners = new Map<string, EventListener>();
    const container = {
      addEventListener: vi.fn((type: string, fn: EventListener) => listeners.set(type, fn)),
      removeEventListener: vi.fn((type: string) => listeners.delete(type)),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
    } as unknown as HTMLElement;

    const cesiumPick = vi.fn();
    const cesiumPickPosition = vi.fn();
    const onPick = vi.fn();

    const picker = new Picker({
      container,
      threeScene: { children: [] } as never,
      threeCamera: {} as never,
      cesiumViewer: {
        scene: { pick: cesiumPick, pickPosition: cesiumPickPosition },
      } as never,
      hasHoverListener: () => false,
      getEntityIdByObject: () => undefined,
      onPick,
    });

    picker.attach();
    const moveHandler = listeners.get('pointermove');
    expect(moveHandler).toBeDefined();
    moveHandler!({ clientX: 500, clientY: 500, buttons: 0 } as unknown as Event);

    expect(cesiumPick).not.toHaveBeenCalled();
    expect(cesiumPickPosition).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
    picker.detach();
  });
});
