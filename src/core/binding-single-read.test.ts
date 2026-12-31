/**
 * A reactive attribute, property or class binding evaluates its value once
 * when it is created (Ember native runtime).
 *
 * `resolveBindingValue` reads a binding's value to learn whether it is
 * constant; the opcode then read it again for its first apply, so a getter the
 * binding reads ran twice on the first render. Glimmer evaluates a binding
 * once per render. Under the Ember native runtime the first apply now takes
 * the value that was read; an update reads it again, once.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from './__test-utils__/list-harness';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { cell } from './reactive';
import { template } from '../../plugins/runtime-compiler';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { setNativeContentBinding } from './native-content';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

describe('a reactive binding evaluates its value once when it is created (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let saved: RuntimeConstants;

  beforeEach(() => {
    saved = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    setNativeContentBinding(bindNativeContent);
    fixture = createDOMFixture();
    setupRuntimeTemplateGlobals();
  });

  afterEach(() => {
    fixture.cleanup();
    setNativeContentBinding(null);
    runtime.EMBER_NATIVE = saved.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = saved.WITH_EMBER_INTEGRATION;
  });

  function mount(tpl: string, scope: Record<string, unknown>) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const rendered = $_c(
      template(tpl, { flags: {}, scope }) as any,
      $_args({}, false, $_edp as any),
      parent,
    );
    renderElement(fixture.api, parent, fixture.container, rendered);
    return () => destroyElementSync(parent, false, fixture.api);
  }

  test('an attribute, a property, a class and a text binding', async () => {
    const source = cell('a');
    const reads: string[] = [];
    const state = {
      get title() {
        reads.push('title');
        return `title ${source.value}`;
      },
      get id() {
        reads.push('id');
        return `id-${source.value}`;
      },
      get cls() {
        reads.push('class');
        return `class-${source.value}`;
      },
      get text() {
        reads.push('text');
        return `text ${source.value}`;
      },
    };
    const destroy = mount(
      '<p title={{state.title}} id={{state.id}} class={{state.cls}}>{{state.text}}</p>',
      { state },
    );
    const p = fixture.container.querySelector('p')!;
    expect([p.getAttribute('title'), p.id, p.className, p.textContent]).toEqual([
      'title a',
      'id-a',
      'class-a',
      'text a',
    ]);
    expect([...reads].sort()).toEqual(['class', 'id', 'text', 'title']);

    reads.length = 0;
    source.update('b');
    await settle();
    expect([p.getAttribute('title'), p.id, p.className, p.textContent]).toEqual([
      'title b',
      'id-b',
      'class-b',
      'text b',
    ]);
    expect([...reads].sort()).toEqual(['class', 'id', 'text', 'title']);

    reads.length = 0;
    source.update('c');
    await settle();
    expect(p.getAttribute('title')).toBe('title c');
    expect([...reads].sort()).toEqual(['class', 'id', 'text', 'title']);
    destroy();
  });

  test('a binding that is empty at first follows its value', async () => {
    const source = cell<string | undefined>(undefined);
    const state = {
      get title() {
        return source.value;
      },
    };
    const destroy = mount('<p title={{state.title}}></p>', { state });
    const p = fixture.container.querySelector('p')!;
    expect(p.getAttribute('title')).not.toBe('now');

    source.update('now');
    await settle();
    expect(p.getAttribute('title')).toBe('now');
    destroy();
  });
});
