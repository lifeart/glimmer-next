/**
 * A dynamic component whose content changed its kind, under the Ember native
 * runtime (constants and dynamic-content binding).
 *
 * A content mustache that renders text renders into a text node. When its
 * value becomes a DOM node (or trusted HTML, or a component) the binding
 * renders a content unit before that text node, and the unit takes the text
 * node's place in the rendered nodes of the component that owns it.
 *
 * The parent of a `$_dc` invocation renders the reference the invocation
 * returns, so the root-level bindings of the first definition were bound to
 * that reference, which nothing destroyed: when another definition took the
 * component's place, the binding of the outgoing component stayed subscribed.
 * A later change of the outgoing value then tore down the content unit the
 * binding still held, by a tree id that the incoming render had been given
 * since, and removed what the incoming definition showed.
 *
 * The bindings of the first definition now go with it: when it is replaced,
 * and when the invocation is destroyed.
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

describe('a dynamic component whose content changed its kind (Ember native runtime)', () => {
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

  const compile = (tpl: string, scope: Record<string, unknown> = {}) =>
    template(tpl, { flags: {}, scope });

  function mount(tpl: string, scope: Record<string, unknown>) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const rendered = $_c(compile(tpl, scope) as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, rendered);
    return () => destroyElementSync(parent, false, fixture.api);
  }

  // Without the comments gxt keeps and the ids it gives elements in development.
  const html = () =>
    fixture.container.innerHTML.replace(/<!--.*?-->/g, '').replace(/ data-node-id="\d+"/g, '');

  for (const [name, content, wrap] of [
    ['the content is the value', '{{value.value}}', (inner: string) => inner],
    ['the content starts with the value', '{{value.value}}!', (inner: string) => `${inner}!`],
    ['the content ends with the value', '!{{value.value}}', (inner: string) => `!${inner}`],
    [
      'the value is between elements',
      '<s>a</s>{{value.value}}<s>b</s>',
      (inner: string) => `<s>a</s>${inner}<s>b</s>`,
    ],
  ] as const) {
    test(`${name}: another definition takes its place after text became a node`, async () => {
      const node = fixture.document.createElement('p');
      const value = cell<unknown>('text');
      const Content = compile(content, { value });
      const Plain = compile('Plain');
      const current = cell<unknown>(Content);
      const destroy = mount('[<current.value />]', { current });
      expect(html()).toBe(`[${wrap('text')}]`);

      value.update(node);
      await settle();
      expect(html()).toBe(`[${wrap('<p></p>')}]`);

      current.update(Plain);
      await settle();
      expect(html()).toBe('[Plain]');

      value.update('text');
      await settle();
      expect(html()).toBe('[Plain]');

      current.update(Content);
      await settle();
      expect(html()).toBe(`[${wrap('text')}]`);

      value.update(node);
      await settle();
      expect(html()).toBe(`[${wrap('<p></p>')}]`);

      current.update(null);
      await settle();
      expect(html()).toBe('[]');

      current.update(Content);
      await settle();
      expect(html()).toBe(`[${wrap('<p></p>')}]`);

      destroy();
      expect(html()).toBe('');
    });
  }

  test('a value of the definition that was replaced changes nothing, whatever it becomes', async () => {
    const node = fixture.document.createElement('p');
    const other = fixture.document.createElement('q');
    const value = cell<unknown>('text');
    const Content = compile('{{value.value}}', { value });
    const Plain = compile('<b>Plain</b>');
    const current = cell<unknown>(Content);
    const destroy = mount('[<current.value />]', { current });

    value.update(node);
    await settle();
    current.update(Plain);
    await settle();
    expect(html()).toBe('[<b>Plain</b>]');

    for (const next of ['text', other, node, null, 'again']) {
      value.update(next);
      await settle();
      expect(html()).toBe('[<b>Plain</b>]');
      expect(node.isConnected).toBe(false);
      expect(other.isConnected).toBe(false);
    }

    destroy();
    expect(html()).toBe('');
  });

  test('the invocation is destroyed with the first definition in place: its value writes nothing', async () => {
    const node = fixture.document.createElement('p');
    const value = cell<unknown>('text');
    const Content = compile('{{value.value}}', { value });
    const current = cell<unknown>(Content);
    const destroy = mount('[<current.value />]', { current });
    value.update(node);
    await settle();
    expect(html()).toBe('[<p></p>]');
    // The text node the binding writes a text value to: empty while the value
    // is a node, which is rendered before it.
    const anchor = node.nextSibling as Text;
    expect(anchor.nodeType).toBe(3);
    expect(anchor.textContent).toBe('');

    destroy();
    expect(html()).toBe('');
    expect(node.isConnected).toBe(false);

    value.update('later');
    await settle();
    expect(anchor.textContent).toBe('');
    expect(html()).toBe('');
  });

  test('a text value of the definition that was replaced writes nothing', async () => {
    const node = fixture.document.createElement('p');
    const value = cell<unknown>(node);
    const Content = compile('{{value.value}}', { value });
    const Plain = compile('Plain');
    const current = cell<unknown>(Content);
    const destroy = mount('[<current.value />]', { current });
    expect(html()).toBe('[<p></p>]');

    value.update('text');
    await settle();
    expect(html()).toBe('[text]');
    const text = Array.from(fixture.container.childNodes).find(
      (child) => child.nodeType === 3 && child.textContent === 'text',
    ) as Text;
    expect(text).toBeDefined();

    current.update(Plain);
    await settle();
    expect(html()).toBe('[Plain]');
    expect(text.isConnected).toBe(false);

    value.update('changed');
    await settle();
    expect(text.textContent).toBe('text');
    expect(html()).toBe('[Plain]');

    current.update(Content);
    await settle();
    expect(html()).toBe('[changed]');

    destroy();
    expect(html()).toBe('');
  });

  // The parent keeps the reference of the invocation among its roots. A block
  // destroys its roots one by one, the reference with them: it must not have
  // been destroyed already when the first definition was replaced.
  for (const [name, open, close, hide] of [
    ['an {{#if}} branch', '{{#if shown.value}}', '{{/if}}', (state: any) => state.shown.update(false)],
    [
      'an {{#each}} row',
      '{{#each rows.value as |row|}}',
      '{{/each}}',
      (state: any) => state.rows.update([]),
    ],
  ] as const) {
    test(`a replaced definition in ${name}: the block is torn down once, without a second destroy`, async () => {
      const node = fixture.document.createElement('p');
      const value = cell<unknown>('text');
      const Content = compile('{{value.value}}', { value });
      const Plain = compile('<b>Plain</b>');
      const current = cell<unknown>(Content);
      const state = { shown: cell(true), rows: cell([{ id: 1 }]) };
      const destroy = mount(`[${open}<current.value />${close}]`, { current, ...state });
      value.update(node);
      await settle();
      expect(html()).toBe('[<p></p>]');

      const logged: string[] = [];
      const saved = { info: console.info, error: console.error, warn: console.warn };
      const record = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
      console.info = record;
      console.error = record;
      console.warn = record;
      try {
        current.update(Plain);
        await settle();
        expect(html()).toBe('[<b>Plain</b>]');

        hide(state);
        await settle();
        expect(html()).toBe('[]');

        value.update('later');
        await settle();
        expect(html()).toBe('[]');
        destroy();
      } finally {
        Object.assign(console, saved);
      }
      expect(html()).toBe('');
      expect(logged.filter((line) => line.includes('destroyed'))).toEqual([]);
    });
  }
});

