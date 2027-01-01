/**
 * What an `{{#in-element}}` block takes out of its destination when it leaves:
 * its own nodes, from its first to its last, as Glimmer clears the bounds of a
 * remote block. What the destination held before the block, what was added to
 * it after the block's last node (another `{{#in-element}}` block with
 * `insertBefore=null`, a node of the page) and what is before its first node
 * stay. The block's nodes are the ones it has when it leaves: what an
 * `{{#if}}` of the block opened later and the rows a list added are among
 * them.
 *
 * The rule is the same with and without the Ember native runtime, and so is
 * the rest of the block: it follows a destination that changes, and its
 * elements take the namespace of the destination.
 *
 * The first part exercises the render engine directly, like
 * in-element.test.ts. The second compiles templates with the native flags, as
 * in in-element-render-node.test.ts.
 */
import { expect, test, describe, beforeEach, afterEach } from 'vitest';
import * as main from './index';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from './shared';
import { $SELF } from './self';
import { cId } from './tree';
import {
  $_c,
  $_args,
  $_edp,
  $_if,
  $_inElement,
  IN_ELEMENT_APPEND,
  IN_ELEMENT_CLEAR,
  bindNativeContent,
} from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { registerDestructor } from './glimmer/destroyable';
import { initDOM } from './context';
import { cell } from './reactive';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { setNativeContentBinding } from './native-content';
import { NS_HTML, NS_SVG } from './namespaces';
import { compileTemplateSource } from '../../plugins/runtime-compiler';
import type { ComponentLike } from './types';

// The content of `element` without the node ids of a development build and
// without comments.
const html = (element: Element) =>
  element.innerHTML.replace(/ data-node-id="\d+"/g, '').replace(/<!--.*?-->/g, '');

describe('an {{#in-element}} block removes its own nodes', () => {
  let fixture: DOMFixture;
  let dest: HTMLElement;

  beforeEach(() => {
    fixture = createDOMFixture();
    dest = fixture.document.createElement('section') as unknown as HTMLElement;
    fixture.document.body.appendChild(dest);
  });

  afterEach(() => {
    dest.remove();
    fixture.cleanup();
  });

  const el = (name: string, text = '') => {
    const node = fixture.document.createElement(name);
    node.textContent = text;
    return node as unknown as Node;
  };

  // A render context of its own, so that one block can leave while another stays.
  function owner(): ComponentLike {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    return parent as unknown as ComponentLike;
  }

  const leave = (parent: ComponentLike) => destroyElementSync(parent, false, fixture.api);

  for (const [name, mode] of [
    ['insertBefore=null', IN_ELEMENT_APPEND],
    ['no mode (a call with three arguments)', undefined],
  ] as const) {
    test(`two blocks in one destination: the one that leaves takes its own nodes (${name})`, () => {
      dest.appendChild(el('u', 'kept'));
      const first = owner();
      const second = owner();
      $_inElement(dest, () => [el('i', 'first')], first, mode);
      $_inElement(dest, () => [el('b', 'second')], second, mode);
      expect(html(dest)).toBe('<u>kept</u><i>first</i><b>second</b>');

      leave(first);
      expect(html(dest)).toBe('<u>kept</u><b>second</b>');

      leave(second);
      expect(html(dest)).toBe('<u>kept</u>');
    });
  }

  test('the last block leaves first: the earlier one stays', () => {
    const first = owner();
    const second = owner();
    $_inElement(dest, () => [el('i', 'first')], first, IN_ELEMENT_APPEND);
    $_inElement(dest, () => [el('b', 'second')], second, IN_ELEMENT_APPEND);

    leave(second);
    expect(html(dest)).toBe('<i>first</i>');
  });

  test('a block that clears its destination removes its own nodes when it leaves', () => {
    dest.appendChild(el('u', 'replaced'));
    const parent = owner();
    $_inElement(dest, () => [el('i', 'one'), el('i', 'two')], parent, IN_ELEMENT_CLEAR);
    expect(html(dest)).toBe('<i>one</i><i>two</i>');
    // what the page adds after the block is not the block's
    dest.appendChild(el('u', 'after'));
    dest.insertBefore(el('u', 'before'), dest.firstChild);

    leave(parent);
    expect(html(dest)).toBe('<u>before</u><u>after</u>');
  });

  test('a node someone put between the first and the last node of the block goes with it', () => {
    const parent = owner();
    $_inElement(dest, () => [el('i', 'one'), el('i', 'two')], parent, IN_ELEMENT_APPEND);
    dest.insertBefore(el('u', 'between'), dest.lastChild);
    expect(html(dest)).toBe('<i>one</i><u>between</u><i>two</i>');

    leave(parent);
    expect(html(dest)).toBe('');
  });

  test('what an {{#if}} at the start of the block opened later is removed with the block', async () => {
    const open = cell(false);
    const other = owner();
    const parent = owner();
    $_inElement(dest, () => [el('u', 'other')], other, IN_ELEMENT_APPEND);
    $_inElement(
      dest,
      (ctx) => [$_if(open, () => [el('b', 'opened')], () => [], ctx) as never, el('i', 'last')],
      parent,
      IN_ELEMENT_APPEND,
    );
    expect(html(dest)).toBe('<u>other</u><i>last</i>');

    open.update(true);
    await syncDom();
    expect(html(dest)).toBe('<u>other</u><b>opened</b><i>last</i>');

    leave(parent);
    expect(html(dest)).toBe('<u>other</u>');
    expect(dest.childNodes).toHaveLength(1);
  });

  test('a block whose {{#if}} is closed again leaves nothing behind', async () => {
    const open = cell(true);
    const other = owner();
    const parent = owner();
    $_inElement(dest, () => [el('u', 'other')], other, IN_ELEMENT_APPEND);
    $_inElement(
      dest,
      (ctx) => [$_if(open, () => [el('b', 'opened')], () => [], ctx) as never],
      parent,
      IN_ELEMENT_APPEND,
    );
    expect(html(dest)).toBe('<u>other</u><b>opened</b>');

    open.update(false);
    await syncDom();
    expect(html(dest)).toBe('<u>other</u>');

    leave(parent);
    expect(dest.childNodes).toHaveLength(1);
  });

  test('a destination outside the document is left as the block found it', () => {
    const detached = fixture.document.createElement('div') as unknown as HTMLElement;
    detached.appendChild(el('u', 'kept'));
    const parent = owner();
    $_inElement(detached, () => [el('i', 'one'), 'text' as never], parent, IN_ELEMENT_APPEND);
    expect(html(detached)).toBe('<u>kept</u><i>one</i>text');

    leave(parent);
    expect(html(detached)).toBe('<u>kept</u>');
    expect(detached.childNodes).toHaveLength(1);
  });

  test('a block whose destination was emptied takes nothing out, and does not throw', () => {
    const first = owner();
    const second = owner();
    $_inElement(dest, () => [el('i', 'first')], first, IN_ELEMENT_APPEND);
    // a block without `insertBefore` replaces what the destination holds
    $_inElement(dest, () => [el('b', 'second')], second, IN_ELEMENT_CLEAR);
    expect(html(dest)).toBe('<b>second</b>');

    leave(first);
    expect(html(dest)).toBe('<b>second</b>');
  });

  test('the block follows a destination that changes, with its own nodes only', async () => {
    const other = fixture.document.createElement('section') as unknown as HTMLElement;
    fixture.document.body.appendChild(other);
    dest.appendChild(el('u', 'kept'));
    const destination = cell<HTMLElement>(dest);
    const parent = owner();
    let rendered = 0;
    $_inElement(
      destination as never,
      () => {
        rendered++;
        return [el('i', 'moving')];
      },
      parent,
      IN_ELEMENT_APPEND,
    );
    expect(html(dest)).toBe('<u>kept</u><i>moving</i>');

    destination.update(other);
    await syncDom();
    expect(html(dest)).toBe('<u>kept</u>');
    expect(html(other)).toBe('<i>moving</i>');
    expect(rendered).toBe(2);

    leave(parent);
    expect(html(other)).toBe('');
    other.remove();
  });

  test('under an Ember host outside the native runtime a destination expression is read once', async () => {
    // The host's own in-element moves the block of a template it compiles at
    // runtime; here the block would render again outside of its render pass.
    const constants = globalThis as unknown as { WITH_EMBER_INTEGRATION: boolean };
    const saved = constants.WITH_EMBER_INTEGRATION;
    constants.WITH_EMBER_INTEGRATION = true;
    const other = fixture.document.createElement('section') as unknown as HTMLElement;
    try {
      const destination = cell<HTMLElement>(dest);
      const parent = owner();
      $_inElement(destination as never, () => [el('i', 'shown')], parent, IN_ELEMENT_CLEAR);
      expect(html(dest)).toBe('<i>shown</i>');

      destination.update(other);
      await syncDom();
      expect(html(dest)).toBe('<i>shown</i>');
      expect(html(other)).toBe('');

      leave(parent);
      expect(dest.childNodes).toHaveLength(0);
    } finally {
      constants.WITH_EMBER_INTEGRATION = saved;
    }
  });

  test('the elements of the block take the namespace of the destination', () => {
    const svg = fixture.document.body.appendChild(
      fixture.document.createElementNS(NS_SVG, 'svg'),
    ) as unknown as HTMLElement;
    const parent = owner();
    $_inElement(svg, (ctx) => [initDOM(ctx).element('g')], parent, IN_ELEMENT_APPEND);
    $_inElement(dest, (ctx) => [initDOM(ctx).element('p')], parent, IN_ELEMENT_APPEND);
    expect((svg.firstChild as Element).namespaceURI).toBe(NS_SVG);
    expect((dest.firstChild as Element).namespaceURI).toBe(NS_HTML);

    leave(parent);
    expect(svg.childNodes).toHaveLength(0);
    svg.remove();
  });

  test('what the block rendered is destroyed with it', () => {
    const parent = owner();
    let destroyed = 0;
    $_inElement(
      dest,
      (ctx) => {
        registerDestructor(ctx, () => {
          destroyed++;
        });
        return [el('i', 'one')];
      },
      parent,
      IN_ELEMENT_APPEND,
    );

    leave(parent);
    expect(destroyed).toBe(1);
    expect(html(dest)).toBe('');
  });
});

const FLAGS = {
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  FORCE_SYNC_LIST: true,
  EMBER_IN_ELEMENT: true,
  EMBER_NATIVE: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
};

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

function compileNative(tpl: string, scope: Record<string, unknown> = {}) {
  const bindings = new Set(Object.keys(scope));
  const { source, scopeNames, errors } = compileTemplateSource(tpl, { flags: FLAGS, bindings });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  const names = [...scopeNames, ...bindings];
  // eslint-disable-next-line no-new-func
  return new Function(...names, `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => exported[name]),
    ...[...bindings].map((name) => scope[name]),
  ) as (...args: unknown[]) => unknown;
}

// A component that renders `tpl` with `self` as its `this`.
function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

describe('an {{#in-element}} block removes its own nodes (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;
  let dest: HTMLElement;

  function render(tpl: unknown) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(tpl as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, instance);
    return parent as unknown as ComponentLike;
  }

  async function set(obj: Record<string, unknown>, key: string, value: unknown) {
    obj[key] = value;
    dirtyCell(tagFor(obj, key));
    await syncDom();
  }

  beforeEach(() => {
    savedConstants = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    fixture = createDOMFixture();
    setNativeContentBinding(bindNativeContent);
    dest = fixture.document.createElement('section') as unknown as HTMLElement;
    fixture.document.body.appendChild(dest);
  });

  afterEach(() => {
    dest.remove();
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  test('two blocks with insertBefore=null in one destination: the first leaves, the second stays and follows', async () => {
    const self = { first: true, show: true };
    render(
      withSelf(
        compileNative(
          '{{#if this.first}}{{#in-element dest insertBefore=null}}<i>first</i>{{/in-element}}{{/if}}{{#in-element dest insertBefore=null}}{{#if this.show}}<b>second</b>{{/if}}{{/in-element}}',
          { dest },
        ),
        self,
      ),
    );
    expect(html(dest)).toBe('<i>first</i><b>second</b>');

    await set(self, 'first', false);
    expect(html(dest)).toBe('<b>second</b>');

    await set(self, 'show', false);
    expect(html(dest)).toBe('');

    await set(self, 'show', true);
    expect(html(dest)).toBe('<b>second</b>');

    await set(self, 'first', true);
    expect(html(dest)).toBe('<b>second</b><i>first</i>');
  });

  test('two components that render their blocks in one destination', async () => {
    const Modal = compileNative('{{#in-element @to insertBefore=null}}{{yield}}{{/in-element}}');
    const self = { first: true };
    render(
      withSelf(
        compileNative(
          '{{#if this.first}}<Modal @to={{dest}}><i>first</i></Modal>{{/if}}<Modal @to={{dest}}><b>second</b></Modal>',
          { dest, Modal },
        ),
        self,
      ),
    );
    expect(html(dest)).toBe('<i>first</i><b>second</b>');

    await set(self, 'first', false);
    expect(html(dest)).toBe('<b>second</b>');

    await set(self, 'first', true);
    expect(html(dest)).toBe('<b>second</b><i>first</i>');
  });

  test('what the page added to the destination before and after the block stays', async () => {
    const self = { on: true, show: false };
    const mark = (text: string) => {
      const node = fixture.document.createElement('u');
      node.textContent = text;
      return node;
    };
    dest.appendChild(mark('before'));
    render(
      withSelf(
        compileNative(
          '{{#if this.on}}{{#in-element dest insertBefore=null}}{{#if this.show}}<b>opened</b>{{/if}}<i>block</i>{{/in-element}}{{/if}}',
          { dest },
        ),
        self,
      ),
    );
    dest.appendChild(mark('after'));
    expect(html(dest)).toBe('<u>before</u><i>block</i><u>after</u>');

    // what the block renders later, at its start, is the block's
    await set(self, 'show', true);
    expect(html(dest)).toBe('<u>before</u><b>opened</b><i>block</i><u>after</u>');

    await set(self, 'on', false);
    expect(html(dest)).toBe('<u>before</u><u>after</u>');
    expect(dest.childNodes).toHaveLength(2);
  });

  test('an open {{#if}} follows the block to a new destination, which keeps what it held', async () => {
    const other = fixture.document.createElement('section') as unknown as HTMLElement;
    fixture.document.body.appendChild(other);
    const kept = fixture.document.createElement('u');
    kept.textContent = 'kept';
    dest.appendChild(kept);
    const self = { destination: dest as HTMLElement, show: true };
    render(
      withSelf(
        compileNative(
          '{{#in-element this.destination insertBefore=null}}{{#if this.show}}<i>shown</i>{{/if}}{{/in-element}}',
        ),
        self,
      ),
    );
    expect(html(dest)).toBe('<u>kept</u><i>shown</i>');

    await set(self, 'destination', other);
    expect(html(dest)).toBe('<u>kept</u>');
    expect(html(other)).toBe('<i>shown</i>');

    await set(self, 'show', false);
    expect(html(other)).toBe('');

    await set(self, 'show', true);
    expect(html(other)).toBe('<i>shown</i>');
    expect(html(dest)).toBe('<u>kept</u>');
    other.remove();
  });

  test('a destination outside the document is left as the block found it', async () => {
    const detached = fixture.document.createElement('div') as unknown as HTMLElement;
    const kept = fixture.document.createElement('u');
    detached.appendChild(kept);
    const self = { on: true, items: [1] as unknown[] };
    render(
      withSelf(
        compileNative(
          '{{#if this.on}}{{#in-element detached insertBefore=null}}{{#each this.items as |item|}}<b>{{item}}</b>{{/each}}{{/in-element}}{{/if}}',
          { detached },
        ),
        self,
      ),
    );
    await set(self, 'items', [1, 2]);
    expect(html(detached)).toBe('<u></u><b>1</b><b>2</b>');

    await set(self, 'on', false);
    expect(html(detached)).toBe('<u></u>');
    expect(detached.childNodes).toHaveLength(1);
  });
});
