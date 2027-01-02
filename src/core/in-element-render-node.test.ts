/**
 * The render node of an `{{#in-element}}` block under the Ember native runtime.
 *
 * Glimmer gives an in-element a node of its own in the render tree: a
 * `keyword` node named `in-element`, with the destination as its positional
 * argument, `insertBefore` (when given) as its named argument, the nodes of the
 * block in the destination as its bounds, and what the block renders below it.
 * Under the Ember native runtime the block renders in a scope of its own, a
 * render node below the wrapper that stands where the in-element is written:
 *
 *   - what the block renders (components, `{{#if}}`, `{{#each}}`) is a tree
 *     child of that scope, so `captureRenderTree` lists it there and not among
 *     what the enclosing component renders in place;
 *   - the scope's rendered nodes are the block's nodes in the destination (its
 *     bounds); the rendered nodes of the enclosing render nodes hold none of
 *     them, so their first and last node are never read from the destination;
 *   - the scope is destroyed with the in-element, and when the block moves to
 *     another destination.
 *
 * Templates are compiled with the native flags and bound to the main entry,
 * with the native dynamic-content binding registered, as in
 * native-content.test.ts.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as main from './index';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from './shared';
import { $SELF } from './self';
import { cId, PARENT, TREE } from './tree';
import { $_c, $_args, $_edp, $_inElement, IN_ELEMENT_CLEAR, bindNativeContent } from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { registerDestructor } from './glimmer/destroyable';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { setNativeContentBinding } from './native-content';
import { compileTemplateSource } from '../../plugins/runtime-compiler';
import { registerItemReferenceRuntime } from './item-references';
import { captureRenderTree, type CapturedRenderNode } from './inspector/capture-render-tree';
import type { ComponentLike } from './types';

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

function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

// Every node of `nodes` and below them, parents first.
function flat(nodes: CapturedRenderNode[], out: CapturedRenderNode[] = []): CapturedRenderNode[] {
  for (const node of nodes) {
    out.push(node);
    flat(node.children, out);
  }
  return out;
}

describe('the render node of an {{#in-element}} block (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;
  let dest: HTMLElement;

  function render(tpl: unknown) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(tpl as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, instance);
    return { parent, instance: instance as unknown as ComponentLike };
  }

  async function set(obj: Record<string, unknown>, key: string, value: unknown) {
    obj[key] = value;
    dirtyCell(tagFor(obj, key));
    await syncDom();
  }

  // The content of `element` without the node ids of a development build (an
  // attribute of an element, the text of a comment).
  const html = (element: Element) =>
    element.innerHTML.replace(/ data-node-id="\d+"/g, '').replace(/<!--.*?-->/g, '<!---->');
  const capture = (parent: ComponentLike) => flat(captureRenderTree([parent]));
  const keywords = (parent: ComponentLike) =>
    capture(parent).filter((node) => node.type === 'keyword');
  // The captured node of the render node `instance`.
  const nodeOf = (parent: ComponentLike, instance: unknown) =>
    capture(parent).find((node) => node.instance === instance)!;
  // The destination of the in-element node `block`, its one positional
  // argument, and its bounds as [parentElement, firstNode, lastNode]; compared
  // by identity.
  const destinationOf = (block: CapturedRenderNode) => {
    expect(block.args.positional).toHaveLength(1);
    return block.args.positional[0];
  };
  const expectBounds = (block: CapturedRenderNode, parent: Node, first: Node | null, last: Node | null) => {
    expect(block.bounds!.parentElement).toBe(parent);
    expect(block.bounds!.firstNode).toBe(first);
    expect(block.bounds!.lastNode).toBe(last);
  };
  // The nodes above the render node `node` in the tree, nearest first.
  function above(node: ComponentLike): ComponentLike[] {
    const out: ComponentLike[] = [];
    let id = PARENT.get(node[COMPONENT_ID_PROPERTY]);
    while (id !== undefined && id !== null) {
      const parent = TREE.get(id);
      if (parent === undefined) break;
      out.push(parent);
      id = PARENT.get(id);
    }
    return out;
  }
  // Every DOM node in the rendered nodes of `node` and of the render nodes
  // among them.
  function renderedDom(node: ComponentLike, out: Node[] = []): Node[] {
    for (const item of node[RENDERED_NODES_PROPERTY] as unknown[]) {
      if (item === null || typeof item !== 'object') continue;
      if (typeof (item as Node).nodeType === 'number') out.push(item as Node);
      else if (RENDERED_NODES_PROPERTY in (item as object)) renderedDom(item as ComponentLike, out);
    }
    return out;
  }

  beforeEach(() => {
    savedConstants = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    registerItemReferenceRuntime();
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

  test('the block is a `keyword` node with its destination, its bounds there and what it renders', () => {
    dest.innerHTML = '<u>replaced</u>';
    const Leaf = compileNative('<i>leaf</i>');
    const { parent, instance } = render(
      compileNative('<p>here</p>{{#in-element dest}}<Leaf /><b>plain</b>{{/in-element}}', {
        dest,
        Leaf,
      }),
    );
    expect(html(dest)).toBe('<i>leaf</i><b>plain</b>');

    const [block, ...others] = keywords(parent);
    expect(others).toHaveLength(0);
    expect(block.name).toBe('in-element');
    expect(destinationOf(block)).toBe(dest);
    expect(block.args.named).toEqual({});
    expectBounds(block, dest, dest.firstChild, dest.lastChild);
    // what the block renders is below its node, which is below the component
    expect(block.children).toHaveLength(1);
    const leaf = block.children[0]!;
    expect((leaf.bounds!.firstNode as Element).tagName).toBe('I');
    expect(above(leaf.instance as ComponentLike)).toContain(block.instance);
    expect(above(block.instance as ComponentLike)).toContain(instance);
    // and is not among what the component renders in place
    const component = nodeOf(parent, instance);
    expect(component.children.map((child) => child.instance)).not.toContain(leaf.instance);
    // its last node is the comment that holds the block's place
    expect(component.bounds!.parentElement).toBe(fixture.container);
    expect(component.bounds!.lastNode).toBe(fixture.container.lastChild);
    expect(component.bounds!.lastNode.nodeType).toBe(8);
    expect((component.bounds!.lastNode.previousSibling as Element).tagName).toBe('P');

    destroyElementSync(parent, false, fixture.api);
    expect(dest.childNodes).toHaveLength(0);
  });

  test('`insertBefore=null` is the named argument, and the bounds are the nodes the block added', () => {
    dest.innerHTML = '<u>kept</u>';
    const Leaf = compileNative('<i>leaf</i>');
    const { parent } = render(
      compileNative('{{#in-element dest insertBefore=null}}text<Leaf />{{/in-element}}', {
        dest,
        Leaf,
      }),
    );
    expect(html(dest)).toBe('<u>kept</u>text<i>leaf</i>');

    const [block] = keywords(parent);
    expect(destinationOf(block)).toBe(dest);
    expect(block.args.named).toEqual({ insertBefore: null });
    expectBounds(block, dest, dest.childNodes[1]!, dest.lastChild);
    expect(block.bounds!.firstNode.nodeValue).toBe('text');

    destroyElementSync(parent, false, fixture.api);
    expect(html(dest)).toBe('<u>kept</u>');
  });

  test('a binding and an {{#if}} at the edges of the block are its bounds, and follow', async () => {
    const self = { name: 'first', on: true };
    const { parent } = render(
      withSelf(
        compileNative('{{#in-element dest}}{{this.name}}<b>mid</b>{{#if this.on}}<i>last</i>{{/if}}{{/in-element}}', {
          dest,
        }),
        self,
      ),
    );
    expect(dest.textContent).toBe('firstmidlast');
    let [block] = keywords(parent);
    expect(block.bounds!.firstNode).toBe(dest.firstChild);
    expect(block.bounds!.firstNode.nodeType).toBe(3);
    expect(block.bounds!.lastNode).toBe(dest.querySelector('i'));
    expect(block.children.map((child) => child.name)).toContain('if');

    await set(self, 'on', false);
    await set(self, 'name', 'second');
    expect(dest.textContent).toBe('secondmid');
    [block] = keywords(parent);
    expect(block.bounds!.firstNode).toBe(dest.firstChild);
    expect(block.bounds!.lastNode).toBe(dest.lastChild);
    expect(block.bounds!.lastNode.nodeType).toBe(8);

    destroyElementSync(parent, false, fixture.api);
    expect(dest.childNodes).toHaveLength(0);
  });

  test('the nodes in the destination are not rendered nodes of the render nodes around the in-element', () => {
    const Leaf = compileNative('<i>leaf</i>');
    const { parent, instance } = render(
      compileNative('<p>first</p>{{#in-element dest}}<Leaf /><b>plain</b>text{{/in-element}}', {
        dest,
        Leaf,
      }),
    );
    expect(dest.childNodes).toHaveLength(3);
    const inPlace = renderedDom(instance);
    expect(inPlace.length).toBeGreaterThan(0);
    for (const node of inPlace) {
      expect(dest.contains(node)).toBe(false);
    }
    destroyElementSync(parent, false, fixture.api);
  });

  test('the node leaves the tree, and its content is destroyed, when its block is', async () => {
    const self = { on: true };
    const Leaf = compileNative('<i>leaf</i>');
    const { parent } = render(
      withSelf(
        compileNative(
          '<p>here</p>{{#if this.on}}{{#in-element dest}}<Leaf /><b>plain</b>{{/in-element}}{{/if}}',
          { dest, Leaf },
        ),
        self,
      ),
    );
    let destroyed = 0;
    const count = () => {
      const [block] = keywords(parent);
      registerDestructor(block.instance as object, () => {
        destroyed++;
      });
      registerDestructor(block.children[0]!.instance as object, () => {
        destroyed++;
      });
      return block;
    };
    const first = count();
    expect(html(dest)).toBe('<i>leaf</i><b>plain</b>');

    await set(self, 'on', false);
    expect(keywords(parent)).toHaveLength(0);
    expect(destroyed).toBe(2);
    expect(dest.childNodes).toHaveLength(0);
    expect(TREE.get((first.instance as ComponentLike)[COMPONENT_ID_PROPERTY])).not.toBe(first.instance);

    await set(self, 'on', true);
    const second = count();
    expect(second.instance).not.toBe(first.instance);
    expect(html(dest)).toBe('<i>leaf</i><b>plain</b>');
    expect(second.bounds!.firstNode).toBe(dest.firstChild);

    destroyElementSync(parent, false, fixture.api);
    expect(destroyed).toBe(4);
    expect(dest.childNodes).toHaveLength(0);
  });

  test('a block that moves to another destination has a new node there, and the old content is destroyed', async () => {
    const one = fixture.document.createElement('div') as unknown as HTMLElement;
    const two = fixture.document.createElement('div') as unknown as HTMLElement;
    fixture.document.body.append(one as never, two as never);
    const Leaf = compileNative('<i>leaf</i>');
    const self = { items: [{ target: one, name: 'a' }] };
    const { parent } = render(
      withSelf(
        compileNative(
          '{{#each this.items key="@index" as |item|}}{{#in-element item.target}}<Leaf />{{item.name}}{{/in-element}}{{/each}}',
          { Leaf },
        ),
        self,
      ),
    );
    expect(html(one)).toBe('<i>leaf</i>a');
    let destroyed = 0;
    const [first] = keywords(parent);
    expect(destinationOf(first)).toBe(one);
    registerDestructor(first.instance as object, () => {
      destroyed++;
    });
    registerDestructor(first.children[0]!.instance as object, () => {
      destroyed++;
    });

    await set(self, 'items', [{ target: two, name: 'b' }]);
    expect(one.childNodes).toHaveLength(0);
    expect(html(two)).toBe('<i>leaf</i>b');
    expect(destroyed).toBe(2);
    const moved = keywords(parent);
    expect(moved).toHaveLength(1);
    expect(moved[0]!.instance).not.toBe(first.instance);
    expect(destinationOf(moved[0]!)).toBe(two);
    expectBounds(moved[0]!, two, two.firstChild, two.lastChild);
    expect(moved[0]!.children).toHaveLength(1);

    destroyElementSync(parent, false, fixture.api);
    expect(two.childNodes).toHaveLength(0);
    one.remove();
    two.remove();
  });

  test('a block whose destination expression changes moves there, and the old destination is emptied', async () => {
    const one = fixture.document.createElement('div') as unknown as HTMLElement;
    const two = fixture.document.createElement('div') as unknown as HTMLElement;
    fixture.document.body.append(one as never, two as never);
    const Leaf = compileNative('<i>leaf</i>');
    const self: Record<string, unknown> = { target: one, name: 'a' };
    const { parent } = render(
      withSelf(
        compileNative('{{#in-element this.target}}<Leaf />{{this.name}}{{/in-element}}', { Leaf }),
        self,
      ),
    );
    expect(html(one)).toBe('<i>leaf</i>a');
    expect(two.childNodes).toHaveLength(0);
    let destroyed = 0;
    const [first] = keywords(parent);
    expect(destinationOf(first)).toBe(one);
    registerDestructor(first.instance as object, () => {
      destroyed++;
    });
    registerDestructor(first.children[0]!.instance as object, () => {
      destroyed++;
    });

    // the content follows its own bindings where it is
    await set(self, 'name', 'b');
    expect(html(one)).toBe('<i>leaf</i>b');
    expect(destroyed).toBe(0);

    await set(self, 'target', two);
    expect(one.childNodes).toHaveLength(0);
    expect(html(two)).toBe('<i>leaf</i>b');
    expect(destroyed).toBe(2);
    const moved = keywords(parent);
    expect(moved).toHaveLength(1);
    expect(moved[0]!.instance).not.toBe(first.instance);
    expect(destinationOf(moved[0]!)).toBe(two);
    expectBounds(moved[0]!, two, two.firstChild, two.lastChild);

    await set(self, 'name', 'c');
    expect(html(two)).toBe('<i>leaf</i>c');
    expect(one.childNodes).toHaveLength(0);

    // and back
    await set(self, 'target', one);
    expect(two.childNodes).toHaveLength(0);
    expect(html(one)).toBe('<i>leaf</i>c');

    destroyElementSync(parent, false, fixture.api);
    expect(one.childNodes).toHaveLength(0);
    expect(two.childNodes).toHaveLength(0);
    one.remove();
    two.remove();
  });

  test('with `insertBefore=null` a block that moves leaves what the old destination had, and adds to the new one', async () => {
    const one = fixture.document.createElement('div') as unknown as HTMLElement;
    const two = fixture.document.createElement('div') as unknown as HTMLElement;
    one.innerHTML = '<p>one</p>';
    two.innerHTML = '<p>two</p>';
    fixture.document.body.append(one as never, two as never);
    const self: Record<string, unknown> = { target: one, name: 'a' };
    const { parent } = render(
      withSelf(
        compileNative('{{#in-element this.target insertBefore=null}}<b>{{this.name}}</b>{{/in-element}}'),
        self,
      ),
    );
    expect(html(one)).toBe('<p>one</p><b>a</b>');

    await set(self, 'target', two);
    expect(html(one)).toBe('<p>one</p>');
    expect(html(two)).toBe('<p>two</p><b>a</b>');

    destroyElementSync(parent, false, fixture.api);
    expect(html(one)).toBe('<p>one</p>');
    expect(html(two)).toBe('<p>two</p>');
    one.remove();
    two.remove();
  });

  test('an empty comment holds the place of the block, and is the bounds of a component that is only the block', async () => {
    const Only = compileNative('{{#in-element dest}}<b>in</b>{{/in-element}}', { dest });
    const { parent } = render(compileNative('<p>before</p><Only /><i>after</i>', { Only }));
    expect(html(dest)).toBe('<b>in</b>');
    expect(html(fixture.container)).toBe('<p>before</p><!----><i>after</i>');
    const place = fixture.container.childNodes[1]!;
    expect(place.nodeType).toBe(8);

    const all = capture(parent);
    const block = all.find((node) => node.type === 'keyword')!;
    const only = all.find((node) => node.children.includes(block))!;
    expectBounds(only, fixture.container, place, place);
    // the block's own bounds stay its nodes in the destination
    expectBounds(block, dest, dest.firstChild, dest.lastChild);

    destroyElementSync(parent, false, fixture.api);
    expect(html(fixture.container)).toBe('');
    expect(dest.childNodes).toHaveLength(0);
  });

  test('the comment stands where the block is written, between text and in a branch', async () => {
    const self: Record<string, unknown> = { on: true };
    const { parent } = render(
      withSelf(
        compileNative(
          'a{{#in-element dest insertBefore=null}}1{{/in-element}}b{{#if this.on}}<p>{{#in-element dest insertBefore=null}}2{{/in-element}}</p>{{/if}}',
          { dest },
        ),
        self,
      ),
    );
    const texts = () => Array.from(dest.textContent!).sort().join('');
    expect(texts()).toBe('12');
    const [a, place, b] = Array.from(fixture.container.childNodes);
    expect([a!.nodeValue, place!.nodeType, b!.nodeValue]).toEqual(['a', 8, 'b']);
    const inBranch = () => Array.from(fixture.container.querySelector('p')!.childNodes);
    expect(inBranch().map((node) => node.nodeType)).toEqual([8]);
    const first = inBranch()[0]!;

    await set(self, 'on', false);
    expect(texts()).toBe('1');
    expect(fixture.container.querySelector('p')).toBe(null);
    expect(first.isConnected).toBe(false);
    expect(place!.isConnected).toBe(true);

    await set(self, 'on', true);
    expect(texts()).toBe('12');
    expect(inBranch().map((node) => node.nodeType)).toEqual([8]);

    destroyElementSync(parent, false, fixture.api);
    expect(dest.childNodes).toHaveLength(0);
    expect(place!.isConnected).toBe(false);
  });

  test('a list row that is only the block has a node in the list, which leaves with the row', async () => {
    const template = () =>
      compileNative(
        '<ul>{{#each this.rows key="@identity" as |row|}}{{#in-element dest insertBefore=null}}<b>{{row}}</b>{{/in-element}}{{/each}}</ul>',
        { dest },
      );
    const places = () =>
      Array.from(fixture.container.querySelector('ul')!.childNodes).filter(
        (node) => node.nodeType === 8,
      ).length;
    // what a list of one row has
    const single = render(withSelf(template(), { rows: ['x'] }));
    const one = places();
    destroyElementSync(single.parent, false, fixture.api);
    expect(fixture.container.querySelector('ul')).toBe(null);

    const self: Record<string, unknown> = { rows: ['a', 'b', 'c'] };
    const { parent } = render(withSelf(template(), self));
    const rendered = () => Array.from(dest.querySelectorAll('b'), (b) => b.textContent).sort();
    expect(rendered()).toEqual(['a', 'b', 'c']);
    const perRow = (places() - one) / 2;
    expect(perRow).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(perRow)).toBe(true);

    await set(self, 'rows', ['c', 'a']);
    expect(rendered()).toEqual(['a', 'c']);
    expect(places()).toBe(one + perRow);

    await set(self, 'rows', ['a']);
    expect(rendered()).toEqual(['a']);
    expect(places()).toBe(one);

    destroyElementSync(parent, false, fixture.api);
    expect(dest.querySelectorAll('b')).toHaveLength(0);
  });

  test('without the Ember dialect the block leaves no node in its place', () => {
    setNativeContentBinding(null);
    runtime.EMBER_NATIVE = false;
    runtime.WITH_EMBER_INTEGRATION = false;
    const span = fixture.document.createElement('span');
    const wrapper = $_inElement(
      dest,
      () => [span as unknown as Node],
      fixture.root as never,
      IN_ELEMENT_CLEAR,
    ) as unknown as ComponentLike;
    expect(dest.firstChild).toBe(span);
    expect(wrapper[RENDERED_NODES_PROPERTY]).toEqual([]);
  });

  test('an Ember host without the native runtime has the comment too', () => {
    setNativeContentBinding(null);
    runtime.EMBER_NATIVE = false;
    const span = fixture.document.createElement('span');
    const wrapper = $_inElement(
      dest,
      () => [span as unknown as Node],
      fixture.root as never,
      IN_ELEMENT_CLEAR,
    ) as unknown as ComponentLike;
    expect(dest.firstChild).toBe(span);
    const nodes = wrapper[RENDERED_NODES_PROPERTY] as unknown as Node[];
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.nodeType).toBe(8);
  });

  test('without the native runtime the scope of the block is no in-element node of the render tree', () => {
    setNativeContentBinding(null);
    const span = fixture.document.createElement('span');
    $_inElement(dest, () => [span as unknown as Node], fixture.root as never, IN_ELEMENT_CLEAR);
    expect(dest.firstChild).toBe(span);
    expect(flat(captureRenderTree([fixture.root as never])).map((node) => node.type)).not.toContain(
      'keyword',
    );
  });
});
