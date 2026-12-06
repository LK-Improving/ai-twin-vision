// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useEditorStore } from '@/stores/editor';
import { evaluateStateExpr, resolveTemplateProps } from '@dt/widgets';
import { resolveInitialStateVars } from '@dt/shared-types';

describe('编辑器 2D/3D 交互模式与隐藏 2D 面板开关', () => {
  it('默认 2D 排版模式，可平滑切换 3D 视角与隐藏 2D 覆盖层', () => {
    setActivePinia(createPinia());
    const store = useEditorStore();

    expect(store.interactionMode).toBe('2d');
    expect(store.hide2DOverlay).toBe(false);

    store.setInteractionMode('3d');
    expect(store.interactionMode).toBe('3d');

    store.toggleInteractionMode();
    expect(store.interactionMode).toBe('2d');

    store.toggleHide2DOverlay();
    expect(store.hide2DOverlay).toBe(true);
  });
});

describe('场景全局变量 stateVars 与属性表达式 {{ expr }}', () => {
  it('合并 variables 默认值与 stateVars', () => {
    const vars = resolveInitialStateVars({
      variables: [
        { key: 'activeZone', type: 'string', defaultValue: 'A区' },
        { key: 'count', type: 'number', defaultValue: 10 },
      ],
      stateVars: {
        count: 25,
        alarmOn: true,
      },
    });
    expect(vars).toEqual({ activeZone: 'A区', count: 25, alarmOn: true });
  });

  it('支持路径访问、算术/比较/三元表达式与模板插值，并拒绝原型链逃逸', () => {
    const vars = {
      activeZone: '研发北区',
      count: 12,
      activeTab: 1,
      items: [{ title: '一号厂房' }],
    };

    expect(evaluateStateExpr('count * 2 + 1', vars)).toEqual({ ok: true, value: 25 });
    expect(evaluateStateExpr("activeTab === 0 ? '总览' : '详情'", vars)).toEqual({
      ok: true,
      value: '详情',
    });
    expect(evaluateStateExpr('items[0].title', vars)).toEqual({ ok: true, value: '一号厂房' });
    expect(evaluateStateExpr('__proto__', vars)).toEqual({ ok: true, value: undefined });
    expect(evaluateStateExpr('constructor', vars)).toEqual({ ok: true, value: undefined });

    const resolved = resolveTemplateProps(
      {
        title: '当前：{{ activeZone }}（{{ count }}家）',
        value: '{{ count * 10 }}',
        nested: { sub: '{{ items[0].title }}' },
        __data: { raw: '{{ untouched }}' },
      },
      vars,
    );

    expect(resolved.title).toBe('当前：研发北区（12家）');
    expect(resolved.value).toBe(120);
    expect((resolved.nested as Record<string, unknown>).sub).toBe('一号厂房');
    expect((resolved.__data as Record<string, unknown>).raw).toBe('{{ untouched }}');
  });
});
