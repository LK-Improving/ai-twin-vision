/**
 * 数据运行时：按节点的 DataBinding 拉取/接收数据并注入，驱动 2D 组件与三维实体刷新。
 *
 * 数据来源：
 * 1. 静态数据 staticData —— 直接返回，不发起请求。
 * 2. 数据源 dataSourceId —— 轮询平台代理接口 /data-sources/:id/query。
 * 3. IoT 设备 deviceId + propertyCode —— 实时通道优先（/socket.io 推送），
 *    未连接或重连失败时自动降级为轮询 /devices/:id/properties/latest?propertyCode=… 。
 */
import { resolveDataBindingMode, type DataBinding, type WidgetNode } from '@dt/shared-types';
import {
  aggregateTelemetry,
  getComputeClient,
  type TelemetryAggregate,
  type TelemetrySample,
} from '@dt/data-processor';
import { getScriptSandbox, type ScriptSandbox } from '@/sandbox';
import { resolveField } from './event-runtime';

/** 实时通道最小接口（由 services/realtime 的 singleton 实现，解耦 socket.io） */
export interface RealtimeChannel {
  readonly connected: boolean;
  subscribeDevices(deviceIds: string[]): void;
  unsubscribeDevices(deviceIds: string[]): void;
  onTelemetry(
    handler: (msg: {
      deviceId: string;
      propertyCode?: string;
      points?: Array<{ propertyCode: string; value: number; timestamp: string }>;
    }) => void,
  ): () => void;
  onConnection(handler: (connected: boolean) => void): () => void;
}

export interface DataRuntimeOptions {
  /** 节点表（响应式），数据写入 node.props.__data 供组件消费 */
  nodes: Map<string, WidgetNode>;
  /** 请求封装（已解包 ApiResponse） */
  request: <T = unknown>(
    url: string,
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE',
    body?: unknown,
  ) => Promise<T>;
  /** 数据变更回调：可用于触发 dataChange 事件 */
  onChange?: (nodeId: string, data: unknown) => void;
  /** 异常回调 */
  onError?: (nodeId: string, error: Error) => void;
  onErrorCleared?: (nodeId: string) => void;
  /** 场景级全局变量只读快照（注入 script 模式的 ctx.vars） */
  getVars?: () => Record<string, unknown>;
}

/** 节点运行时数据挂载点，组件通过 props.__data 读取 */
export const DATA_KEY = '__data';

interface DeviceBinding {
  node: WidgetNode;
  binding: DataBinding;
  deviceId: string;
  revision: number;
  pushedRevision: number;
  appliedRevision: number;
}

interface PendingPush {
  target: DeviceBinding;
  value: unknown;
  propertyCode: string;
  revision: number;
}

export class DataRuntime {
  private opts: DataRuntimeOptions;
  private timers = new Map<string, number>();
  private scriptJobs = new Map<
    string,
    { abort: AbortController; running: boolean; pending: boolean; prev?: unknown }
  >();

  /** 脚本成功后恢复节点状态，即使结果没有变化。 */
  private clearError(nodeId: string): void {
    this.opts.onErrorCleared?.(nodeId);
  }
  /** 节点 id → 最近一次数据，避免无变化时重复触发 */
  private lastData = new Map<string, string>();
  /** 实时通道（PreviewView 通过 attachRealtime 注入） */
  private realtime: RealtimeChannel | null = null;
  private realtimeUnsubs: Array<() => void> = [];
  private deviceNodes = new Map<string, DeviceBinding>();
  /** 按设备索引绑定，推送时只遍历对应设备的节点。 */
  private deviceIndex = new Map<string, Set<DeviceBinding>>();
  private subscribedDevices = new Set<string>();
  /** 每个入站样本只统计一次，每个节点只保留最新的组件负载。 */
  private pushSamples: TelemetrySample[] = [];
  private pushBuffer = new Map<string, PendingPush>();
  private pushFlushTimer: number | null = null;
  private flushingPushes = false;
  private realtimeEpoch = 0;
  private readonly pushFlushIntervalMs = 120;
  private disposed = false;

  constructor(opts: DataRuntimeOptions, sandbox: ScriptSandbox = getScriptSandbox()) {
    this.opts = opts;
    this.sandbox = sandbox;
  }

  private sandbox: ScriptSandbox;

  /**
   * 接入实时推送通道。绑定 IoT 设备的节点将改为推送驱动（不再轮询），
   * 通道断开时自动回退轮询，恢复后重新订阅并立即拉取一次。
   */
  attachRealtime(channel: RealtimeChannel): void {
    this.detachRealtime();
    this.realtime = channel;
    this.realtimeUnsubs = [
      channel.onTelemetry((msg) => this.handleTelemetry(msg)),
      channel.onConnection((connected) => this.onRealtimeState(connected)),
    ];

    // 既有轮询绑定切换到在线通道时，沿用重连的停轮询、订阅与补拉流程。
    if (channel.connected) this.onRealtimeState(true);
    else if (this.deviceNodes.size > 0) channel.subscribeDevices(this.collectBoundDevices());
  }

  detachRealtime(): void {
    this.realtimeUnsubs.forEach((un) => un());
    this.realtimeUnsubs = [];
    this.realtime = null;
    this.invalidatePushes();
  }

  /** 同一条实时消息的点位连续入队，保持服务端给出的顺序。 */
  private handleTelemetry(msg: {
    deviceId: string;
    points?: Array<{ propertyCode: string; value: number; timestamp: string }>;
  }): void {
    if (msg.points?.length) {
      for (const point of msg.points) {
        this.queuePush(msg.deviceId, point.propertyCode, point, point.value, point.timestamp);
      }
      return;
    }
    // 无点位明细（如仅状态变化）：按设备维度重新拉取最新值
    this.deviceIndex.get(msg.deviceId)?.forEach(({ node }) => void this.refresh(node));
  }

  /** 推送通道断开 → 全部设备节点回退轮询；恢复 → 停轮询、重订阅、立即拉取 */
  private onRealtimeState(connected: boolean): void {
    this.invalidatePushes();
    if (this.deviceNodes.size === 0) return;
    if (connected) {
      this.realtime?.subscribeDevices(this.collectBoundDevices());
      this.deviceNodes.forEach(({ node }) => {
        this.stopTimer(node.id);
        void this.refresh(node);
      });
    } else {
      this.deviceNodes.forEach(({ node }) => {
        this.stopTimer(node.id);
        this.startPolling(node);
      });
    }
  }

  private collectBoundDevices(): string[] {
    return [...this.subscribedDevices];
  }

  /** 绑定节点 → 维护设备订阅表与 O(1) 索引 */
  private trackDeviceNode(node: WidgetNode, binding: DataBinding): void {
    if (!binding.deviceId) return;
    const target: DeviceBinding = {
      node,
      binding,
      deviceId: binding.deviceId,
      revision: 0,
      pushedRevision: 0,
      appliedRevision: 0,
    };
    this.deviceNodes.set(node.id, target);
    let set = this.deviceIndex.get(binding.deviceId);
    if (!set) {
      set = new Set();
      this.deviceIndex.set(binding.deviceId, set);
    }
    set.add(target);
    if (!this.subscribedDevices.has(binding.deviceId)) {
      this.subscribedDevices.add(binding.deviceId);
      this.realtime?.subscribeDevices([binding.deviceId]);
    }
  }

  /** 释放节点 → 若无其他节点绑定该设备则取消订阅 */
  private untrackDeviceNode(nodeId: string): void {
    const target = this.deviceNodes.get(nodeId);
    if (!target) return;
    const { deviceId, node } = target;
    this.deviceNodes.delete(nodeId);
    this.pushBuffer.delete(nodeId);
    if (Object.hasOwn(node.props, '__telemetry')) delete node.props.__telemetry;
    const set = this.deviceIndex.get(deviceId);
    if (set) {
      set.delete(target);
      if (set.size === 0) this.deviceIndex.delete(deviceId);
    }
    if (!this.deviceIndex.has(deviceId)) {
      this.subscribedDevices.delete(deviceId);
      this.realtime?.unsubscribeDevices([deviceId]);
    }
  }

  /** 为单个节点启动数据刷新（IoT 绑定优先走推送，否则按 refreshInterval 轮询，默认 5s） */
  bind(node: WidgetNode): void {
    this.stop(node.id);
    const binding = node.dataBinding;
    if (!binding || this.disposed) return;
    const mode = resolveDataBindingMode(binding);
    if (mode === 'script') {
      const interval = binding.refreshInterval ?? 0;
      void this.refresh(node);
      if (Number.isFinite(interval) && interval > 0) {
        this.startPolling(node, Math.min(2_147_483_647, Math.max(200, interval)));
      }
      return;
    }
    if (
      mode === 'static' ||
      (mode === 'device' && !binding.deviceId) ||
      (mode === 'dataSource' && !binding.dataSourceId)
    ) {
      void this.refresh(node);
      return;
    }

    // IoT 设备绑定：登记到推送订阅表；通道在线时改为推送驱动（仅拉一次初始值）
    if (mode === 'device') {
      this.trackDeviceNode(node, binding);
      if (this.realtime?.connected) {
        void this.refresh(node);
        return;
      }
    }

    const interval = binding.refreshInterval ?? 5000;
    if (interval <= 0) {
      // 0 表示仅由推送驱动，拉一次兜底
      void this.refresh(node);
      return;
    }
    void this.refresh(node);
    this.startPolling(node, interval);
  }

  /** 启动节点轮询定时器 */
  private startPolling(node: WidgetNode, interval?: number): void {
    const ms = interval ?? node.dataBinding?.refreshInterval ?? 5000;
    if (ms <= 0) return;
    const timer = window.setInterval(() => void this.refresh(node), ms);
    this.timers.set(node.id, timer);
  }

  /** 批量绑定（含子节点） */
  bindAll(nodes: WidgetNode[]): void {
    const walk = (list: WidgetNode[]): void => {
      list.forEach((n) => {
        if (n.dataBinding) this.bind(n);
        if (n.children && n.children.length > 0) walk(n.children);
      });
    };
    walk(nodes);
  }

  /** 手动刷新单个节点 */
  async refresh(node: WidgetNode, opts?: { queueIfRunning?: boolean }): Promise<void> {
    const binding = node.dataBinding;
    if (!binding || this.disposed) return;
    const mode = resolveDataBindingMode(binding);
    if (mode === 'script') {
      await this.refreshScript(node, binding, opts?.queueIfRunning === true);
      return;
    }
    const target = this.deviceNodes.get(node.id);
    const epoch = this.realtimeEpoch;
    const revision = target ? ++target.revision : 0;
    const isCurrent = () =>
      !this.disposed &&
      (!target ||
        (this.deviceNodes.get(node.id) === target &&
          node.dataBinding === binding &&
          this.realtimeEpoch === epoch &&
          revision > target.appliedRevision &&
          revision > target.pushedRevision));
    try {
      let raw: unknown;
      if (mode === 'dataSource') {
        if (!binding.dataSourceId) throw new Error('请选择数据源');
        raw = await this.opts.request(
          `/data-sources/${encodeURIComponent(binding.dataSourceId)}/query`,
          'POST',
          {
            // 供后端按映射裁剪返回字段，未实现时返回全量亦可
            fieldMap: binding.fieldMap ?? {},
          },
        );
      } else if (mode === 'device') {
        if (!binding.deviceId) throw new Error('请输入设备 ID');
        const query = binding.propertyCode
          ? `?${new URLSearchParams({ propertyCode: binding.propertyCode })}`
          : '';
        raw = await this.opts.request(
          `/devices/${encodeURIComponent(binding.deviceId)}/properties/latest${query}`,
        );
      } else {
        raw = binding.staticData;
      }
      if (!isCurrent()) return;
      const mapped = this.mapFields(raw, binding);
      const transformed = await this.runTransform(mapped, binding, node.id, isCurrent);
      if (isCurrent()) {
        if (target) target.appliedRevision = revision;
        this.applyData(node, transformed);
      }
    } catch (error) {
      if (isCurrent()) this.reportError(node.id, error);
    }
  }

  private async refreshScript(
    node: WidgetNode,
    binding: DataBinding,
    queueIfRunning = false,
  ): Promise<void> {
    let job = this.scriptJobs.get(node.id);
    if (!job) {
      job = { abort: new AbortController(), running: false, pending: false };
      this.scriptJobs.set(node.id, job);
    }
    if (job.running) {
      // 变量变更触发的刷新在运行中标记待补跑，避免连续设变量或快切标签丢失最新状态；
      // 周期定时器触发仍直接跳过，防止堆积。
      if (queueIfRunning) job.pending = true;
      return;
    }
    const { signal } = job.abort;
    job.running = true;
    try {
      const res = this.opts.getVars
        ? await this.sandbox.runDataScript(
            binding.script ?? '',
            job.prev,
            signal,
            this.opts.getVars(),
          )
        : await this.sandbox.runDataScript(binding.script ?? '', job.prev, signal);
      if (signal.aborted) return;
      if (!res.ok) throw new Error(res.error ?? '脚本执行失败');
      if (res.value === undefined) throw new Error('脚本必须通过 return 返回数据');
      const data = this.mapFields(res.value, binding);
      job.prev = res.value;
      this.clearError(node.id);
      this.applyData(node, data);
    } catch (e) {
      if (!signal.aborted)
        this.opts.onError?.(node.id, e instanceof Error ? e : new Error(String(e)));
    } finally {
      job.running = false;
      if (
        !signal.aborted &&
        !this.disposed &&
        job.pending &&
        this.scriptJobs.get(node.id) === job
      ) {
        job.pending = false;
        void this.refreshScript(node, binding, false);
      }
    }
  }

  /** 按 fieldMap 抽取字段；未配置映射时原样返回 */
  private mapFields(raw: unknown, binding: DataBinding): unknown {
    const map = binding.fieldMap;
    if (!map || Object.keys(map).length === 0) return raw;
    const out: Record<string, unknown> = {};
    Object.entries(map).forEach(([target, path]) => {
      out[target] = resolveField(raw, path);
    });
    return out;
  }

  /**
   * 执行转换脚本：入参 data，返回值作为最终数据。
   * 安全边界：脚本在 Worker 沙箱内执行，无 window/document/fetch，超时自动中断；
   * 执行失败则回退原始数据并通过 onError 上报，不让一个坏脚本卡死整张屏。
   */
  private async runTransform(
    data: unknown,
    binding: DataBinding,
    nodeId: string,
    isCurrent: () => boolean,
  ): Promise<unknown> {
    const script = binding.transformScript;
    if (!script || !script.trim()) return data;
    const res = await this.sandbox.runTransform(script, data);
    if (!res.ok) {
      if (isCurrent()) {
        console.warn('[data-runtime] 转换脚本执行失败，回退原始数据', res.error);
        this.reportError(nodeId, new Error(res.error ?? '转换脚本执行失败'));
      }
      return data;
    }
    return res.value === undefined ? data : res.value;
  }

  private reportError(nodeId: string, error: unknown): void {
    this.opts.onError?.(nodeId, error instanceof Error ? error : new Error(String(error)));
  }

  /** 最新值和统计一起写入，只有组件数据变化才触发原有事件。 */
  private applyData(node: WidgetNode, data: unknown, telemetry?: TelemetryAggregate): void {
    const serialized = JSON.stringify(data ?? null);
    const changed = this.lastData.get(node.id) !== serialized;
    if (!changed && !telemetry && !Object.hasOwn(node.props, '__telemetry')) return;
    const props: WidgetNode['props'] = { ...node.props, [DATA_KEY]: data };
    if (telemetry) props.__telemetry = telemetry;
    else delete props.__telemetry;
    this.lastData.set(node.id, serialized);
    node.props = props;
    if (changed) this.opts.onChange?.(node.id, data);
  }

  /**
   * 推送分发（由 RealtimeChannel 遥测事件驱动）：
   * 通过 deviceIndex O(1) 定位目标节点，高频推送按 nodeId 合批节流刷新，
   * 防止 20+ msg/s 遥测导致每帧重复触发 Vue 响应式与 ECharts 全量重绘。
   */
  async dispatchPush(msg: {
    deviceId: string;
    propertyCode?: string;
    value: unknown;
  }): Promise<void> {
    this.queuePush(msg.deviceId, msg.propertyCode, msg.value, msg.value);
  }

  private queuePush(
    deviceId: string,
    propertyCode: string | undefined,
    value: unknown,
    sampleValue: unknown,
    timestamp?: string,
  ): void {
    const bound = this.deviceIndex.get(deviceId);
    if (this.disposed || !bound) return;
    const code = propertyCode || 'value';
    let queued = false;
    for (const target of bound) {
      const { node, binding } = target;
      if (node.dataBinding !== binding) continue;
      if (binding.propertyCode && propertyCode && binding.propertyCode !== propertyCode) continue;
      const revision = ++target.revision;
      target.pushedRevision = revision;
      this.pushBuffer.set(node.id, { target, value, propertyCode: code, revision });
      queued = true;
    }
    if (!queued) return;
    if (typeof sampleValue === 'number') {
      this.pushSamples.push({ deviceId, propertyCode: code, value: sampleValue, timestamp });
    }
    this.schedulePushFlush();
  }

  private schedulePushFlush(): void {
    if (this.disposed || this.flushingPushes || this.pushFlushTimer !== null) return;
    if (this.pushBuffer.size === 0) return;
    this.pushFlushTimer = window.setTimeout(() => {
      this.pushFlushTimer = null;
      void this.flushPushBuffer();
    }, this.pushFlushIntervalMs);
  }

  private invalidatePushes(): void {
    this.realtimeEpoch += 1;
    this.pushBuffer.clear();
    this.pushSamples = [];
    if (this.pushFlushTimer !== null) window.clearTimeout(this.pushFlushTimer);
    this.pushFlushTimer = null;
  }

  private async flushPushBuffer(): Promise<void> {
    const batch = [...this.pushBuffer.values()];
    const samples = this.pushSamples;
    const epoch = this.realtimeEpoch;
    this.pushBuffer.clear();
    this.pushSamples = [];
    this.flushingPushes = true;
    try {
      let aggregates: TelemetryAggregate[] = [];
      if (samples.length) {
        try {
          aggregates = await getComputeClient().aggregate(samples);
        } catch {
          if (this.realtimeEpoch === epoch) aggregates = aggregateTelemetry(samples);
        }
      }
      const stats = new Map(
        aggregates.map((row) => [`${row.deviceId}\u0000${row.propertyCode}`, row]),
      );
      for (const { target, value, propertyCode, revision } of batch) {
        if (this.disposed || this.realtimeEpoch !== epoch) return;
        const { node, binding, deviceId } = target;
        const isCurrent = () =>
          !this.disposed &&
          this.realtimeEpoch === epoch &&
          this.deviceNodes.get(node.id) === target &&
          node.dataBinding === binding &&
          revision > target.appliedRevision;
        if (!isCurrent()) continue;
        try {
          const mapped = this.mapFields(value, binding);
          const transformed = await this.runTransform(mapped, binding, node.id, isCurrent);
          if (!isCurrent()) continue;
          target.appliedRevision = revision;
          this.applyData(node, transformed, stats.get(`${deviceId}\u0000${propertyCode}`));
        } catch (error) {
          if (isCurrent()) this.reportError(node.id, error);
        }
      }
    } finally {
      this.flushingPushes = false;
      this.schedulePushFlush();
    }
  }

  /** 全局变量变更时，主动触发所有 script 模式节点重新求值（若执行中则排队补跑一次最新快照） */
  refreshScripts(): void {
    if (this.disposed) return;
    this.opts.nodes.forEach((node) => {
      if (node.dataBinding && resolveDataBindingMode(node.dataBinding) === 'script') {
        void this.refresh(node, { queueIfRunning: true });
      }
    });
  }

  /** 停止某节点的数据刷新并解除设备订阅 */
  stop(nodeId: string): void {
    this.stopTimer(nodeId);
    this.scriptJobs.get(nodeId)?.abort.abort();
    this.scriptJobs.delete(nodeId);
    this.lastData.delete(nodeId);
    this.untrackDeviceNode(nodeId);
  }

  /** 释放全部定时器、取消设备订阅与缓存 */
  dispose(): void {
    this.disposed = true;
    this.timers.forEach((t) => window.clearInterval(t));
    this.timers.clear();
    this.lastData.clear();
    this.scriptJobs.forEach((job) => job.abort.abort());
    this.scriptJobs.clear();
    // 退出场景前先取消服务端设备订阅，避免后台持续接收无主遥测
    if (this.subscribedDevices.size > 0) {
      this.realtime?.unsubscribeDevices([...this.subscribedDevices]);
    }
    this.detachRealtime();
    this.deviceNodes.clear();
    this.deviceIndex.clear();
    this.subscribedDevices.clear();
  }

  private stopTimer(nodeId: string): void {
    const t = this.timers.get(nodeId);
    if (t !== undefined) {
      window.clearInterval(t);
      this.timers.delete(nodeId);
    }
  }
}
