#!/usr/bin/env node
/**
 * 阶段 4：性能与资源治理 — 可复现基准测试脚本
 *
 * 严格遵循《基线与对账-阶段0.md》第 4 节固定口径：
 * - 浏览器：Playwright Chromium（--use-gl=angle），视口 1920x1080，deviceScaleFactor=1
 * - 场景 S1（典型）：1 GLB 模型 + 15 POI + 4 图表/KPI + 低频 IoT
 * - 场景 S2（压力）：12 GLB 模型（含 7.2MB 大模型）+ 80 POI + 16 图表/KPI + 20 msg/s 高频 MQTT→Socket.IO
 * - 指标：冷启动加载（3 次中位数）、12s 交互帧时间（P50/P95/P99/FPS/掉帧率/Max）、
 *         交互事件响应耗时、5 轮进出场景（/scenes ↔ /preview/:id）后 GC 内存/DOM/监听器/WebGL 上下文与告警。
 * - 缺失内存指标严禁记 0，统一记 'N/A'。
 *
 * 用法：
 *   node scripts/perf-benchmark.mjs --label baseline
 *   node scripts/perf-benchmark.mjs --label optimized
 */
import { chromium } from '@playwright/test';
import mqtt from 'mqtt';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const API_BASE = process.env.PERF_API_BASE ?? 'http://127.0.0.1:3001/api/v1';
const WEB_BASE = process.env.PERF_WEB_BASE ?? 'http://localhost:5199';
const MQTT_BROKER = process.env.MQTT_BROKER ?? 'mqtt://localhost:1883';
const USERNAME = process.env.E2E_USERNAME ?? 'admin';
const PASSWORD = process.env.E2E_PASSWORD ?? 'Admin@123';

const args = process.argv.slice(2);
const labelIdx = args.indexOf('--label');
const LABEL = labelIdx >= 0 && args[labelIdx + 1] ? args[labelIdx + 1] : 'run';
const ONLY_IDX = args.indexOf('--only');
const ONLY = ONLY_IDX >= 0 ? args[ONLY_IDX + 1] : null; // 'S1' | 'S2' | null

const MODEL_COMP_ID = '50000000-0000-4000-8000-000000000001';
const POI_COMP_ID = '50000000-0000-4000-8000-000000000003';
const DEVICE_ID = '90000000-0000-4000-8000-000000000001'; // TRANS-001

const GLB_MEDIUM_1 = '/static/2026/09/15/ebb8c9e85a5d2a6999f72659b0cc03bf.glb'; // 180.9 KB
const GLB_MEDIUM_2 = '/static/2026/09/15/235d5246e9b40df01ff586ecee116e35.glb'; // 132.5 KB
const GLB_MEDIUM_3 = '/static/2026/09/16/650f4ee4bbb6d3fbf89e6fad8a07116d.glb'; // 128.0 KB
const GLB_LARGE =
  '/static/2026/09/16/0bf0b9045d7cdfbec3149946c3f5ae19082f7d1d3413b89f12a37bd77f7414c3.glb'; // 7225.2 KB

const ANCHOR = { longitude: 116.397428, latitude: 39.90923, height: 0 };

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function median(arr) {
  const valid = arr
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return Number((valid.length % 2 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2).toFixed(2));
}

async function api(pathname, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok || (json.code !== undefined && json.code !== 0 && json.code !== 200)) {
    throw new Error(`API ${method} ${pathname} failed: ${res.status} ${JSON.stringify(json)}`);
  }
  return json.data;
}

function buildEngineConfig() {
  return {
    cesium: {
      enabled: true,
      // 禁用外网瓦片，保证 100% 离线确定性与同条件可复现对比
      imageryLayers: [],
      terrain: { enabled: false },
      tilesets: [],
      initialView: {
        longitude: ANCHOR.longitude,
        latitude: ANCHOR.latitude - 0.004,
        height: 450,
        heading: 0,
        pitch: -35,
        roll: 0,
      },
      scene: {
        globeShow: true,
        skyAtmosphere: true,
        fxaa: true,
        depthTestAgainstTerrain: false,
        maximumScreenSpaceError: 16,
      },
      environment: { rain: 0, snow: 0, fog: 0, enableLighting: false },
    },
    threejs: {
      enabled: true,
      renderer: {
        antialias: true,
        pixelRatioLimit: 2,
        shadowMap: true,
        toneMapping: 'ACES_FILMIC',
        exposure: 1,
      },
      environment: {
        background: '#0b1220',
        ambientIntensity: 0.6,
        directionalIntensity: 1.2,
        directionalPosition: { x: 50, y: 80, z: 50 },
      },
      postProcessing: { bloom: false, outline: true, ssao: false },
      lod: {
        enabled: true,
        levels: [
          { distance: 100, detail: 'HIGH' },
          { distance: 500, detail: 'MEDIUM' },
          { distance: 2000, detail: 'LOW' },
          { distance: 10000, detail: 'HIDDEN' },
        ],
        autoDegradeFps: 30,
        autoDegradeMemoryMb: 2048,
      },
      anchor: ANCHOR,
    },
    layers: [
      { id: 'layer-gis', name: 'GIS 图层', visible: true, sortOrder: 0, engine: 'CESIUM' },
      { id: 'layer-model', name: '精细模型', visible: true, sortOrder: 1, engine: 'THREE' },
      { id: 'layer-ui', name: '大屏面板', visible: true, sortOrder: 2, engine: 'DOM' },
    ],
    canvas: { width: 1920, height: 1080, fitMode: 'CONTAIN', background: 'transparent' },
    performance: { targetFps: 60, minFps: 30, maxMemoryMb: 2048, maxDrawCall: 3000 },
  };
}

function makeChartData(seed = 1) {
  return Array.from({ length: 12 }, (_, i) => ({
    name: `${i + 1}时`,
    value: Math.round(40 + ((i * 13 + seed * 7) % 55)),
  }));
}

function makeUuid(prefixHex, index) {
  return `${prefixHex}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function buildS1Payload() {
  const s1ModelId = makeUuid('41000001', 1);
  const components = [
    {
      id: s1ModelId,
      componentId: MODEL_COMP_ID,
      componentType: 'MODEL_3D',
      name: '主建筑模型',
      componentConfig: { modelUrl: GLB_MEDIUM_1 },
      position: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: 15 },
      layerId: 'layer-model',
      sortOrder: 0,
      visible: true,
    },
  ];

  for (let i = 0; i < 15; i++) {
    const attached = i < 5;
    components.push({
      id: makeUuid('41000002', i + 1),
      componentId: POI_COMP_ID,
      componentType: 'POI',
      name: `监测点-${i + 1}`,
      componentConfig: {
        label: `监测点-${i + 1}`,
        color: i % 2 === 0 ? '#00eaff' : '#34d399',
        ...(attached ? { parentId: s1ModelId, localOffset: { x: (i - 2) * 3, y: 6, z: 0 } } : {}),
      },
      position: {
        cartographic: {
          longitude: ANCHOR.longitude + ((i % 5) - 2) * 0.0008,
          latitude: ANCHOR.latitude + (Math.floor(i / 5) - 1) * 0.0006,
          height: 25,
        },
      },
      layerId: 'layer-gis',
      sortOrder: i + 1,
      visible: true,
    });
  }

  const nodes = [
    {
      id: 's1-chart-line',
      type: 'CHART_LINE',
      name: '负荷趋势',
      rect: { x: 24, y: 80, width: 420, height: 240 },
      props: { title: '园区负荷趋势', smooth: true, area: true, data: makeChartData(1) },
      style: {},
    },
    {
      id: 's1-chart-bar',
      type: 'CHART_BAR',
      name: '分区能耗',
      rect: { x: 24, y: 340, width: 420, height: 240 },
      props: { title: '分区能耗统计', data: makeChartData(2) },
      style: {},
    },
    {
      id: 's1-chart-pie',
      type: 'CHART_PIE',
      name: '设备占比',
      rect: { x: 1476, y: 80, width: 420, height: 240 },
      props: { title: '设备类型占比', data: makeChartData(3).slice(0, 5) },
      style: {},
    },
    {
      id: 's1-metric-1',
      type: 'METRIC_CARD',
      name: '1号主变温度',
      rect: { x: 1476, y: 340, width: 200, height: 110 },
      props: { title: '1号主变温度', value: 65.2, unit: '°C' },
      style: {},
      dataBinding: {
        deviceId: DEVICE_ID,
        propertyCode: 'temperature',
        refreshInterval: 5000,
      },
    },
  ];

  return {
    name: 'Stage4-Perf-S1-Typical',
    description: '阶段4性能治理标准典型场景 S1（1模型 + 15 POI + 4图表/KPI）',
    sceneType: 'HYBRID',
    config: buildEngineConfig(),
    components,
    layout: {
      canvas: { width: 1920, height: 1080 },
      nodes,
      events: [],
      variables: [],
    },
  };
}

function buildS2Payload() {
  const modelUrls = [GLB_LARGE, GLB_MEDIUM_1, GLB_MEDIUM_2, GLB_MEDIUM_3];
  const components = [];

  for (let i = 0; i < 12; i++) {
    const row = Math.floor(i / 4);
    const col = i % 4;
    components.push({
      id: makeUuid('42000001', i + 1),
      componentId: MODEL_COMP_ID,
      componentType: 'MODEL_3D',
      name: `压力模型-${i + 1}`,
      componentConfig: { modelUrl: modelUrls[i % modelUrls.length] },
      position: {
        position: { x: (col - 1.5) * 90, y: 0, z: (row - 1) * 90 },
        rotation: { x: 0, y: (i * 30) % 360, z: 0 },
        scale: i === 0 ? 1 : 12,
      },
      layerId: 'layer-model',
      sortOrder: i,
      visible: true,
    });
  }

  for (let i = 0; i < 80; i++) {
    const attached = i < 30;
    const parentIdx = (i % 12) + 1;
    components.push({
      id: makeUuid('42000002', i + 1),
      componentId: POI_COMP_ID,
      componentType: 'POI',
      name: `压力点位-${i + 1}`,
      componentConfig: {
        label: `P-${i + 1}`,
        color: i % 3 === 0 ? '#00eaff' : i % 3 === 1 ? '#f59e0b' : '#34d399',
        ...(attached
          ? {
              parentId: makeUuid('42000001', parentIdx),
              localOffset: { x: (i % 5) * 2, y: 5, z: 0 },
            }
          : {}),
      },
      position: {
        cartographic: {
          longitude: ANCHOR.longitude + ((i % 10) - 4.5) * 0.0005,
          latitude: ANCHOR.latitude + (Math.floor(i / 10) - 4) * 0.0004,
          height: 20 + (i % 4) * 5,
        },
      },
      layerId: 'layer-gis',
      sortOrder: 12 + i,
      visible: true,
    });
  }

  const nodes = [];
  // 10 个 ECharts 图表（其中 6 个绑定 TRANS-001 高频遥测）
  for (let i = 0; i < 10; i++) {
    const isLeft = i < 5;
    const colY = 60 + (i % 5) * 198;
    const chartType = i % 3 === 0 ? 'CHART_LINE' : i % 3 === 1 ? 'CHART_BAR' : 'CHART_PIE';
    const bindIot = i < 6;
    nodes.push({
      id: `s2-chart-${i + 1}`,
      type: chartType,
      name: `压力图表-${i + 1}`,
      rect: { x: isLeft ? 16 : 1524, y: colY, width: 380, height: 186 },
      props: {
        title: `压力监控-${i + 1}`,
        smooth: true,
        data: makeChartData(i + 1),
      },
      style: {},
      ...(bindIot
        ? {
            dataBinding: {
              deviceId: DEVICE_ID,
              propertyCode: i % 2 === 0 ? 'temperature' : 'load',
              refreshInterval: 5000,
              // 无脚本转换，直接测试推送链路 + 图表重绘吞吐
            },
          }
        : {}),
    });
  }
  // 6 个 MetricCard（其中 4 个绑定 TRANS-001）
  for (let i = 0; i < 6; i++) {
    nodes.push({
      id: `s2-metric-${i + 1}`,
      type: 'METRIC_CARD',
      name: `指标-${i + 1}`,
      rect: { x: 420 + i * 180, y: 16, width: 168, height: 86 },
      props: { title: `主变指标-${i + 1}`, value: 60 + i, unit: i % 2 === 0 ? '°C' : '%' },
      style: {},
      ...(i < 4
        ? {
            dataBinding: {
              deviceId: DEVICE_ID,
              propertyCode: i % 2 === 0 ? 'temperature' : 'load',
              refreshInterval: 5000,
            },
          }
        : {}),
    });
  }

  return {
    name: 'Stage4-Perf-S2-Stress',
    description: '阶段4性能治理压力场景 S2（12模型 + 80 POI + 16图表/KPI + 20msg/s IoT）',
    sceneType: 'HYBRID',
    config: buildEngineConfig(),
    components,
    layout: {
      canvas: { width: 1920, height: 1080 },
      nodes,
      events: [],
      variables: [],
    },
  };
}

async function ensureScene(token, payload) {
  const list = await api('/scenes?page=1&pageSize=100', { token });
  const existing = (list.dataList ?? []).find((s) => s.name === payload.name);
  if (existing) {
    await api(`/scenes/${existing.id}`, { method: 'PUT', token, body: payload });
    return existing.id;
  }
  const created = await api('/scenes', {
    method: 'POST',
    token,
    body: {
      name: payload.name,
      description: payload.description,
      sceneType: payload.sceneType,
      config: payload.config,
    },
  });
  await api(`/scenes/${created.id}`, { method: 'PUT', token, body: payload });
  return created.id;
}

/** 启动高速 MQTT 遥测模拟器，返回 stop() 与已发送条数 */
async function startHighFreqIot(intervalMs = 50) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(MQTT_BROKER, { clientId: `dt-perf-sim-${Date.now()}` });
    let sent = 0;
    let timer = null;
    const timeout = setTimeout(() => reject(new Error('MQTT connect timeout')), 8000);
    client.on('connect', () => {
      clearTimeout(timeout);
      const startedAt = Date.now();
      timer = setInterval(() => {
        const t = Date.now() / 1000;
        const msg = JSON.stringify({
          deviceCode: 'TRANS-001',
          properties: {
            temperature: Number((65 + Math.sin(t) * 8 + (Math.random() - 0.5) * 2).toFixed(2)),
            load: Number((70 + Math.cos(t) * 10 + (Math.random() - 0.5) * 2).toFixed(2)),
          },
          timestamp: new Date().toISOString(),
        });
        client.publish('device/TRANS-001/telemetry', msg, { qos: 0 });
        sent += 1;
      }, intervalMs);
      resolve({
        stop: () =>
          new Promise((res) => {
            if (timer) clearInterval(timer);
            const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
            client.end(true, () =>
              res({
                sent,
                elapsedSec: Number(elapsedSec.toFixed(2)),
                msgPerSec: Number((sent / elapsedSec).toFixed(1)),
              }),
            );
          }),
      });
    });
    client.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

async function getCdpMetrics(cdp) {
  await cdp.send('HeapProfiler.enable');
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  await new Promise((r) => setTimeout(r, 300));
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  return {
    jsHeapUsedMb:
      typeof map.JSHeapUsedSize === 'number' && map.JSHeapUsedSize > 0
        ? Number((map.JSHeapUsedSize / (1024 * 1024)).toFixed(2))
        : 'N/A',
    nodes: map.Nodes ?? null,
    jsEventListeners: map.JSEventListeners ?? null,
    documents: map.Documents ?? null,
  };
}

/** 注入零侵入 WebGL 上下文计数 + 告警收集 */
async function attachPerfInitScript(context) {
  await context.addInitScript(() => {
    const tracker = { created: 0, lost: 0, contexts: [] };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      const ctx = origGetContext.call(this, type, attrs);
      if (ctx && (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl')) {
        tracker.created += 1;
        tracker.contexts.push(new WeakRef(ctx));
        this.addEventListener('webglcontextlost', () => {
          tracker.lost += 1;
        });
      }
      return ctx;
    };
    window.__perfWebGL = tracker;
  });
}

async function loginInBrowser(page) {
  await page.goto(`${WEB_BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('请输入用户名').fill(USERNAME);
  await page.getByPlaceholder('请输入密码').fill(PASSWORD);
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 });
}

async function waitPreviewReady(page) {
  // 等待加载遮罩消失（场景详情 + TwinViewer + 所有实体加载完）
  await page.waitForSelector('.preview-canvas canvas', { timeout: 45_000 });
  await page.waitForFunction(() => !document.querySelector('.mask'), { timeout: 60_000 });
  // 再等 2 个 rAF 确保首帧真正绘制完成
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function readStatsPanel(page) {
  const btn = page.locator('button[title*="性能面板"]');
  if (await btn.isVisible()) {
    const visiblePanel = await page.locator('.stats-panel').isVisible();
    if (!visiblePanel) await btn.click();
    await page.waitForTimeout(1300);
  }
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('.stats-panel .stat-row')];
    const out = {};
    for (const r of rows) {
      const k = r.querySelector('span')?.textContent?.trim();
      const v = r.querySelector('b')?.textContent?.trim();
      if (k) out[k] = v;
    }
    const perfMemAvailable = 'memory' in performance && Boolean(performance.memory?.usedJSHeapSize);
    return { panel: out, perfMemAvailable };
  });
}

async function measureScenario(browser, sceneId, name, { withHighFreqIot = false } = {}) {
  console.log(`\n========== 开始测压：${name} (${sceneId}) ==========`);
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  });
  await attachPerfInitScript(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  const webglWarnings = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    const txt = msg.text();
    if (/webgl|context lost|too many active/i.test(txt)) {
      webglWarnings.push(`[${msg.type()}] ${txt}`);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await loginInBrowser(page);

  let iotHandle = null;
  if (withHighFreqIot) {
    iotHandle = await startHighFreqIot(50); // 20 msg/s
    console.log('  [IoT] 高频 MQTT 模拟器已启动（50ms / 20 msg/s）');
  }

  // ---------- 1. 冷启动加载（3 次取中位数） ----------
  const loadRuns = [];
  for (let i = 0; i < 3; i++) {
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    const t0 = Date.now();
    await page.goto(`${WEB_BASE}/preview/${sceneId}`, { waitUntil: 'domcontentloaded' });
    const dclMs = Date.now() - t0;
    await waitPreviewReady(page);
    const firstFrameMs = Date.now() - t0;
    loadRuns.push({ run: i + 1, dclMs, firstFrameMs });
    console.log(`  [冷启动 #${i + 1}] DCL=${dclMs}ms, FirstFrame=${firstFrameMs}ms`);
    if (i < 2) {
      await page.goto(`${WEB_BASE}/scenes`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
    }
  }
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });

  // 读取性能面板（此时停留在第 3 次冷启动后的预览页）
  const statsPanel = await readStatsPanel(page);
  console.log(`  [面板快照]`, JSON.stringify(statsPanel.panel));

  // ---------- 2. 稳态交互与帧时间（12s：鼠标移动 + 拖拽漫游 + 滚轮缩放 + 点击） ----------
  await page.waitForTimeout(2000);
  await page.evaluate(() => {
    window.__perfFrames = [];
    window.__perfRunning = true;
    let last = performance.now();
    function tick(now) {
      window.__perfFrames.push(now - last);
      last = now;
      if (window.__perfRunning) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });

  // 执行固定 12 秒交互脚本（覆盖 pointermove / drag / wheel / click）
  const interactLatencies = [];
  const startInteract = Date.now();
  // a) 鼠标连续扫过中心 3D 区域（真实触发 pointermove / Picker）
  for (let step = 0; step < 30; step++) {
    const x = 520 + (step % 10) * 85;
    const y = 260 + Math.floor(step / 10) * 180;
    const t0 = Date.now();
    await page.mouse.move(x, y, { steps: 3 });
    interactLatencies.push(Date.now() - t0);
    await page.waitForTimeout(80);
  }
  // b) 相机拖拽平移 + 滚轮缩放
  await page.mouse.move(960, 540);
  await page.mouse.down();
  for (let s = 1; s <= 12; s++) {
    await page.mouse.move(960 + s * 22, 540 - s * 8);
    await page.waitForTimeout(100);
  }
  await page.mouse.up();
  for (let z = 0; z < 6; z++) {
    await page.mouse.wheel(0, z < 3 ? -240 : 240);
    await page.waitForTimeout(250);
  }
  // c) 5 次点击拾取
  const clickLatencies = [];
  for (let c = 0; c < 5; c++) {
    const t0 = Date.now();
    await page.mouse.click(760 + c * 90, 480 + (c % 2) * 60);
    clickLatencies.push(Date.now() - t0);
    await page.waitForTimeout(250);
  }
  // 补足到 ~12s
  const remain = Math.max(0, 12_000 - (Date.now() - startInteract));
  if (remain > 0) await page.waitForTimeout(remain);

  const frameDts = await page.evaluate(() => {
    window.__perfRunning = false;
    return window.__perfFrames ?? [];
  });
  const sortedDt = [...frameDts].sort((a, b) => a - b);
  const totalMs = frameDts.reduce((a, b) => a + b, 0);
  const avgFps = totalMs > 0 ? Number(((frameDts.length * 1000) / totalMs).toFixed(1)) : 0;
  const dropped = frameDts.filter((dt) => dt > 33.3).length;
  const dropRatePct = frameDts.length ? Number(((dropped / frameDts.length) * 100).toFixed(2)) : 0;

  const frameStats = {
    sampleCount: frameDts.length,
    avgFps,
    p50Ms: percentile(sortedDt, 50),
    p95Ms: percentile(sortedDt, 95),
    p99Ms: percentile(sortedDt, 99),
    maxMs: sortedDt.length ? Number(sortedDt[sortedDt.length - 1].toFixed(2)) : null,
    dropRatePct,
    moveLatencyMedianMs: median(interactLatencies),
    clickLatencyMedianMs: median(clickLatencies),
  };
  console.log(
    `  [帧时间 12s] avgFPS=${frameStats.avgFps} | P50=${frameStats.p50Ms}ms | P95=${frameStats.p95Ms}ms | P99=${frameStats.p99Ms}ms | Max=${frameStats.maxMs}ms | 掉帧=${frameStats.dropRatePct}% | move中位=${frameStats.moveLatencyMedianMs}ms`,
  );

  // ---------- 3. 反复进出场景 5 轮资源观察（真实 SPA 路由切换，不整页刷新） ----------
  await page.goto(`${WEB_BASE}/scenes`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.scene-card', { timeout: 20_000 });
  await page.waitForTimeout(800);
  const baseRound0 = await getCdpMetrics(cdp);
  console.log(
    `  [进出第 0 轮基线(/scenes)] JSHeap=${baseRound0.jsHeapUsedMb}MB | Nodes=${baseRound0.nodes} | Listeners=${baseRound0.jsEventListeners}`,
  );

  const spaPush = async (targetPath) => {
    await page.evaluate((p) => {
      const app = document.querySelector('#app')?.__vue_app__;
      const router = app?.config?.globalProperties?.$router;
      if (!router) throw new Error('Vue Router instance not found on #app');
      return router.push(p);
    }, targetPath);
  };

  const rounds = [
    { round: 0, ...baseRound0, webgl: { createdTotal: 0, lostEvents: 0, aliveNonLost: 0 } },
  ];
  for (let r = 1; r <= 5; r++) {
    await spaPush(`/preview/${sceneId}`);
    await waitPreviewReady(page);
    await page.waitForTimeout(1800);

    // SPA 返回 /scenes，触发 PreviewView onBeforeUnmount → TwinViewer.destroy()
    await spaPush('/scenes');
    await page.waitForSelector('.scene-card', { timeout: 15_000 });
    await page.waitForTimeout(800);

    const cdpMetrics = await getCdpMetrics(cdp);
    const extra = await page.evaluate(() => {
      const t = window.__perfWebGL;
      let aliveNonLost = 0;
      if (t) {
        for (const ref of t.contexts) {
          const gl = ref.deref();
          if (gl && !gl.isContextLost()) aliveNonLost += 1;
        }
      }
      return {
        domInDocument: document.querySelectorAll('*').length,
        webgl: t ? { createdTotal: t.created, lostEvents: t.lost, aliveNonLost } : null,
      };
    });
    const { webgl, domInDocument } = extra;
    rounds.push({ round: r, ...cdpMetrics, domInDocument, webgl });
    console.log(
      `  [进出第 ${r} 轮退出] JSHeap=${cdpMetrics.jsHeapUsedMb}MB | Nodes=${cdpMetrics.nodes}(doc=${domInDocument}) | Listeners=${cdpMetrics.jsEventListeners} | WebGL(created=${webgl?.createdTotal}, aliveNonLost=${webgl?.aliveNonLost}, lost=${webgl?.lostEvents})`,
    );
  }

  let iotStats = null;
  if (iotHandle) {
    iotStats = await iotHandle.stop();
    console.log(`  [IoT] 停止发送：共 ${iotStats.sent} 条，速率 ${iotStats.msgPerSec} msg/s`);
  }

  await context.close();

  return {
    name,
    sceneId,
    coldLoad: {
      runs: loadRuns,
      dclMedianMs: median(loadRuns.map((r) => r.dclMs)),
      firstFrameMedianMs: median(loadRuns.map((r) => r.firstFrameMs)),
    },
    statsPanel,
    interaction12s: frameStats,
    iotStats,
    leakCheck5Rounds: rounds,
    webglWarnings,
    pageErrors,
  };
}

async function main() {
  console.log(`=== 性能与资源治理基准测试 [label=${LABEL}] ===`);
  const login = await api('/auth/login', {
    method: 'POST',
    body: { username: USERNAME, password: PASSWORD },
  });
  const token = login.accessToken;

  const s1Id = await ensureScene(token, buildS1Payload());
  const s2Id = await ensureScene(token, buildS2Payload());
  console.log(`场景就绪：S1=${s1Id} | S2=${s2Id}`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
  });

  const result = {
    label: LABEL,
    timestamp: new Date().toISOString(),
    env: {
      node: process.version,
      viewport: '1920x1080',
      deviceScaleFactor: 1,
      chromiumArgs: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
    },
    scenarios: {},
  };

  try {
    if (!ONLY || ONLY === 'S1') {
      result.scenarios.S1 = await measureScenario(browser, s1Id, 'S1-典型场景', {
        withHighFreqIot: false,
      });
    }
    if (!ONLY || ONLY === 'S2') {
      result.scenarios.S2 = await measureScenario(browser, s2Id, 'S2-压力场景', {
        withHighFreqIot: true,
      });
    }
  } finally {
    await browser.close();
  }

  mkdirSync('e2e/.artifacts', { recursive: true });
  const outPath = path.join('e2e/.artifacts', `perf-${LABEL}.json`);
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  console.log(`\n基准结果已写入：${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
