// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_CONFIG, type EngineConfig } from '@dt/shared-types';
import { eventHitsPure3DLayer } from './pure-3d';
import { deepClone } from './object';

function config(cesiumEnabled: boolean): EngineConfig {
  const next = deepClone(DEFAULT_ENGINE_CONFIG);
  next.cesium.enabled = cesiumEnabled;
  next.threejs.enabled = true;
  return next;
}

describe('纯三维指针归属', () => {
  it('只有纯三维且落点在 three 层内才交给 Orbit', () => {
    const layer = document.createElement('div');
    const canvas = document.createElement('canvas');
    const widget = document.createElement('div');
    layer.append(canvas);

    expect(eventHitsPure3DLayer(canvas, layer, config(false))).toBe(true);
    expect(eventHitsPure3DLayer(layer, layer, config(false))).toBe(true);
    expect(eventHitsPure3DLayer(widget, layer, config(false))).toBe(false);
    expect(eventHitsPure3DLayer(canvas, layer, config(true))).toBe(false);
    expect(eventHitsPure3DLayer(canvas, null, config(false))).toBe(false);
  });
});
