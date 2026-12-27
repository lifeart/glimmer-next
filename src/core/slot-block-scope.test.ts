/**
 * The render scope of a block under the Ember native runtime.
 *
 * `<Shell>…</Shell>` hands `Shell` a block, and `{{yield}}` renders it in a
 * slot: a render-tree node of the component that yields. Everything the block
 * renders belongs to that slot:
 *
 *   - the components at the top of the block, which are created in it;
 *   - the control flow at the top of the block (`{{#if}}` / `{{#each}}`), which
 *     takes the active render scope as its tree parent — the slot, while the
 *     block renders — and so the components of its branches and rows.
 *
 * The render tree then lists the content of a block under the component that
 * renders it, wherever in the block it is written (Glimmer's render tree, which
 * Ember Inspector shows), a context the component provides reaches all of it,
 * and all of it is destroyed when the component stops yielding.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from './__test-utils__/list-harness';
import { Component } from './component';
import {
  $template,
  COMPONENT_ID_PROPERTY,
  RENDERED_NODES_PROPERTY,
  addToTree,
  type ComponentLike,
} from './shared';
import { cell } from './reactive';
import { template } from '../../plugins/runtime-compiler';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { registerDestructor } from './glimmer/destroyable';
import { setNativeContentBinding } from './native-content';
import { getContext, provideContext } from './context';
import { PARENT, TREE } from './tree';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

describe('the render scope of a block (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;
  let made: string[];
  let destroyed: string[];
  // The live components, by the name they were made under.
  let live: Map<object, string>;

  beforeEach(() => {
    savedConstants = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    setNativeContentBinding(bindNativeContent);
    fixture = createDOMFixture();
    setupRuntimeTemplateGlobals();
    made = [];
    destroyed = [];
    live = new Map();
  });

  afterEach(() => {
    fixture.cleanup();
    setNativeContentBinding(null);
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  const compile = (tpl: string, scope: Record<string, unknown> = {}) => template(tpl, { scope });

  // A class component that records its creation and its destruction under
  // `name`; `setup` runs in its constructor.
  function counted(
    name: string,
    tpl: string,
    scope: Record<string, unknown> = {},
    setup?: (instance: Component<any>) => void,
  ) {
    const render = compile(tpl, scope);
    return class Counted extends Component {
      constructor(args: any) {
        super(args);
        made.push(name);
        live.set(this, name);
        registerDestructor(this, () => {
          destroyed.push(name);
          live.delete(this);
        });
        setup?.(this);
      }
      [$template] = render;
    };
  }

  function mount(tpl: string, scope: Record<string, unknown>) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const Root = counted('Root', tpl, scope);
    const rendered = $_c(Root as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, rendered);
    return { destroy: () => destroyElementSync(parent, false, fixture.api) };
  }

  const count = (names: string[], name: string) => names.filter((entry) => entry === name).length;
  const all = (selector: string) => fixture.container.querySelectorAll(selector);
  const named = (name: string) =>
    [...live].filter(([, entry]) => entry === name).map(([instance]) => instance as ComponentLike);

  // The components above `node` in the render tree, nearest first.
  function componentsAbove(node: ComponentLike): string[] {
    const names: string[] = [];
    let id = PARENT.get(node[COMPONENT_ID_PROPERTY]);
    while (id !== undefined && id !== null) {
      const parent = TREE.get(id);
      if (parent === undefined) break;
      const name = live.get(parent);
      if (name !== undefined) names.push(name);
      id = PARENT.get(id);
    }
    return names;
  }

  // Where each live component named `name` is in the render tree.
  const placesOf = (name: string) => named(name).map((node) => componentsAbove(node).join(' < '));

  const BLOCK =
    '{{#each items.value as |item|}}<Row />{{/each}}{{#if shown.value}}<Inner />{{/if}}<Sibling />';

  function blockScope() {
    return {
      items: cell([{ id: 1 }, { id: 2 }]),
      shown: cell(true),
      Row: counted('Row', '<em>r</em>'),
      Inner: counted('Inner', '<b>i</b>'),
      Sibling: counted('Sibling', '<i>s</i>'),
    };
  }

  test('the control flow of a block is in the tree under the component that yields', async () => {
    const scope = blockScope();
    const Shell = counted('Shell', '<section>{{yield}}</section>');
    const root = mount(`<Shell>${BLOCK}</Shell>`, { ...scope, Shell });

    expect(fixture.container.querySelector('section')!.textContent).toBe('rris');
    expect(placesOf('Sibling')).toEqual(['Shell < Root']);
    expect(placesOf('Row')).toEqual(['Shell < Root', 'Shell < Root']);
    expect(placesOf('Inner')).toEqual(['Shell < Root']);

    // What a later change renders is there too.
    scope.items.update([...scope.items.value, { id: 3 }]);
    scope.shown.update(false);
    await settle();
    scope.shown.update(true);
    await settle();
    expect(fixture.container.querySelector('section')!.textContent).toBe('rrris');
    expect(placesOf('Row')).toEqual(['Shell < Root', 'Shell < Root', 'Shell < Root']);
    expect(placesOf('Inner')).toEqual(['Shell < Root']);

    root.destroy();
    expect([...destroyed].sort()).toEqual([...made].sort());
  });

  test('a block in a block: under the nearest component that yields it', () => {
    const scope = blockScope();
    const Outer = counted('Outer', '<article>{{yield}}</article>');
    const Shell = counted('Shell', '<section>{{yield}}</section>');
    const root = mount(`<Outer><Shell>${BLOCK}</Shell></Outer>`, { ...scope, Outer, Shell });

    expect(fixture.container.querySelector('article > section')!.textContent).toBe('rris');
    expect(placesOf('Shell')).toEqual(['Outer < Root']);
    expect(placesOf('Sibling')).toEqual(['Shell < Outer < Root']);
    expect(placesOf('Row')).toEqual(['Shell < Outer < Root', 'Shell < Outer < Root']);
    expect(placesOf('Inner')).toEqual(['Shell < Outer < Root']);

    root.destroy();
    expect([...destroyed].sort()).toEqual([...made].sort());
  });

  test('a block passed on to another component: under the component that renders it', () => {
    const scope = blockScope();
    const Leaf = counted('Leaf', '<section>{{yield}}</section>');
    const Shell = counted('Shell', '<Leaf>{{yield}}</Leaf>', { Leaf });
    const root = mount(`<Shell>${BLOCK}</Shell>`, { ...scope, Shell });

    expect(fixture.container.querySelector('section')!.textContent).toBe('rris');
    expect(placesOf('Sibling')).toEqual(['Leaf < Shell < Root']);
    expect(placesOf('Row')).toEqual(['Leaf < Shell < Root', 'Leaf < Shell < Root']);
    expect(placesOf('Inner')).toEqual(['Leaf < Shell < Root']);

    root.destroy();
    expect([...destroyed].sort()).toEqual([...made].sort());
  });

  test('a block yielded twice: each rendering under the component, and following the block', async () => {
    const scope = blockScope();
    const Shell = counted('Shell', '<p>{{yield}}</p><q>{{yield}}</q>');
    const root = mount(`<Shell>${BLOCK}</Shell>`, { ...scope, Shell });

    expect(fixture.container.querySelector('p')!.textContent).toBe('rris');
    expect(fixture.container.querySelector('q')!.textContent).toBe('rris');
    expect(placesOf('Row')).toEqual(Array(4).fill('Shell < Root'));
    expect(placesOf('Inner')).toEqual(Array(2).fill('Shell < Root'));
    expect(placesOf('Sibling')).toEqual(Array(2).fill('Shell < Root'));

    scope.items.update([scope.items.value[0]]);
    scope.shown.update(false);
    await settle();
    expect(fixture.container.querySelector('p')!.textContent).toBe('rs');
    expect(fixture.container.querySelector('q')!.textContent).toBe('rs');
    expect(count(destroyed, 'Row')).toBe(2);
    expect(count(destroyed, 'Inner')).toBe(2);

    root.destroy();
    expect([...destroyed].sort()).toEqual([...made].sort());
  });

  test('a component that stops yielding destroys what the block rendered', async () => {
    const scope = blockScope();
    const open = cell(true);
    const Shell = counted('Shell', '{{#if open.value}}<section>{{yield}}</section>{{/if}}', {
      open,
    });
    const root = mount(`<Shell>${BLOCK}</Shell>`, { ...scope, Shell });
    expect(fixture.container.querySelector('section')!.textContent).toBe('rris');
    expect(placesOf('Row')).toEqual(['Shell < Root', 'Shell < Root']);

    open.update(false);
    await settle();
    expect(all('section')).toHaveLength(0);
    expect(count(destroyed, 'Row')).toBe(2);
    expect(count(destroyed, 'Inner')).toBe(1);
    expect(count(destroyed, 'Sibling')).toBe(1);
    expect(count(destroyed, 'Shell')).toBe(0);

    // The destroyed render follows nothing it read.
    scope.items.update([...scope.items.value, { id: 3 }]);
    scope.shown.update(false);
    await settle();
    scope.shown.update(true);
    await settle();
    expect(count(made, 'Row')).toBe(2);
    expect(count(made, 'Inner')).toBe(1);
    expect(all('em')).toHaveLength(0);

    open.update(true);
    await settle();
    expect(fixture.container.querySelector('section')!.textContent).toBe('rrris');
    expect(placesOf('Row')).toEqual(['Shell < Root', 'Shell < Root', 'Shell < Root']);
    expect(placesOf('Inner')).toEqual(['Shell < Root']);
    expect(placesOf('Sibling')).toEqual(['Shell < Root']);

    root.destroy();
    expect([...destroyed].sort()).toEqual([...made].sort());
  });

  test('a block with params, yielded for each row of a list: under the component, torn down with its row', async () => {
    const first = { id: 1, on: true };
    const second = { id: 2, on: true };
    const rows = cell([first, second]);
    const Row = counted('Row', '<em>r</em>');
    const Each = counted(
      'Each',
      '<ul>{{#each rows.value as |row|}}<li>{{yield row}}</li>{{/each}}</ul>',
      { rows },
    );
    const root = mount('<Each as |row|>{{#if row.on}}<Row />{{/if}}</Each>', { Each, Row });

    expect(all('li > em')).toHaveLength(2);
    expect(placesOf('Row')).toEqual(['Each < Root', 'Each < Root']);

    rows.update([first]);
    await settle();
    expect(all('li > em')).toHaveLength(1);
    expect(count(destroyed, 'Row')).toBe(1);
    expect(placesOf('Row')).toEqual(['Each < Root']);

    root.destroy();
    expect([...destroyed].sort()).toEqual([...made].sort());
  });

  test('a context the component provides reaches the control flow of its block', () => {
    const THEME = Symbol('theme');
    const scope = blockScope();
    const Shell = counted('Shell', '<section>{{yield}}</section>', {}, (shell) => {
      provideContext(shell, THEME, 'dark');
    });
    const root = mount(`<Shell>${BLOCK}</Shell>`, { ...scope, Shell });
    const themeOf = (name: string) =>
      named(name).map((node) => getContext<string>(node, THEME, false));

    expect(themeOf('Sibling')).toEqual(['dark']);
    expect(themeOf('Row')).toEqual(['dark', 'dark']);
    expect(themeOf('Inner')).toEqual(['dark']);
    expect(themeOf('Shell')).toEqual(['dark']);
    expect(themeOf('Root')).toEqual([null]);

    root.destroy();
  });
});
