/**
 * The index of an `{{#each}}` row follows the row.
 *
 * A row that reads its index gets it as a cell, whose value is the row's
 * position in the list as it is now: when an earlier row is removed, a row is
 * inserted before it or the rows are reordered, what read the index updates in
 * place, and the row — its DOM and its components — is kept. That holds
 * wherever the row reads the index:
 *
 *   - `{{yield item index}}`, in the block the index is yielded to (the default
 *     block, a named block, a block the component passes on);
 *   - `{{#let index as |position|}}`.
 *
 * A name declared inside the row — the index of a nested `{{#each}}`, a
 * `{{#let}}` binding — is that declaration's, not the row's index.
 *
 * Each test runs standalone, under the Ember compat runtime constants and
 * under the Ember native runtime (constants and dynamic-content binding).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from './__test-utils__/list-harness';
import { Component } from './component';
import { $template, RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { cell, type Cell } from './reactive';
import { template } from '../../plugins/runtime-compiler';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { setNativeContentBinding } from './native-content';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

interface Mode {
  name: string;
  /** Compiler flags of the templates. */
  flags: Record<string, boolean>;
  ember: boolean;
  native: boolean;
}

const MODES: Mode[] = [
  {
    name: 'standalone',
    flags: {
      WITH_EMBER_INTEGRATION: false,
      WITH_HELPER_MANAGER: false,
      WITH_MODIFIER_MANAGER: false,
    },
    ember: false,
    native: false,
  },
  { name: 'Ember compat runtime', flags: {}, ember: true, native: false },
  { name: 'Ember native runtime', flags: {}, ember: true, native: true },
];

interface Item {
  id: string;
}

for (const mode of MODES) {
  describe(`the index of an {{#each}} row (${mode.name})`, () => {
    let fixture: DOMFixture;
    let savedConstants: RuntimeConstants;
    let made: string[];

    beforeEach(() => {
      savedConstants = {
        EMBER_NATIVE: runtime.EMBER_NATIVE,
        WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
      };
      runtime.WITH_EMBER_INTEGRATION = mode.ember;
      runtime.EMBER_NATIVE = mode.native;
      if (mode.native) {
        setNativeContentBinding(bindNativeContent);
      }
      fixture = createDOMFixture();
      setupRuntimeTemplateGlobals();
      made = [];
    });

    afterEach(() => {
      fixture.cleanup();
      if (mode.native) {
        setNativeContentBinding(null);
      }
      runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
      runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
    });

    // A class component that renders `tpl` and records its creation under `name`.
    function define(name: string, tpl: string, scope: Record<string, unknown> = {}) {
      const render = template(tpl, { flags: mode.flags, scope });
      return class Defined extends Component {
        constructor(args: any) {
          super(args);
          made.push(name);
        }
        [$template] = render;
      };
    }

    function mount(tpl: string, scope: Record<string, unknown>) {
      const parent = new Component({});
      parent[RENDERED_NODES_PROPERTY] = [];
      addToTree(fixture.root, parent);
      const Root = define('Root', tpl, scope);
      const rendered = $_c(Root as any, $_args({}, false, $_edp as any), parent);
      renderElement(fixture.api, parent, fixture.container, rendered);
      return { destroy: () => destroyElementSync(parent, false, fixture.api) };
    }

    const text = () => fixture.container.textContent!.replace(/\s+/g, '');
    const count = (name: string) => made.filter((entry) => entry === name).length;

    const a: Item = { id: 'a' };
    const b: Item = { id: 'b' };
    const c: Item = { id: 'c' };
    const x: Item = { id: 'x' };

    // The rows after: an earlier row removed, a row inserted before, the rows
    // reordered (twice), the last row removed.
    const STEPS: Array<[Item[], string]> = [
      [[b, c], 'b0,c1,'],
      [[x, b, c], 'x0,b1,c2,'],
      [[c, b, x], 'c0,b1,x2,'],
      [[b, x, c], 'b0,x1,c2,'],
      [[b, x], 'b0,x1,'],
    ];

    async function follows(items: Cell<Item[]>) {
      expect(text()).toBe('a0,b1,c2,');
      for (const [next, expected] of STEPS) {
        items.update(next);
        await settle();
        expect(text()).toBe(expected);
      }
    }

    for (const [label, key] of [
      ['no key', ''],
      ['key="id"', ' key="id"'],
      ['key="@identity"', ' key="@identity"'],
    ]) {
      test(`a yielded index follows its row (${label})`, async () => {
        const items = cell([a, b, c]);
        const List = define(
          'List',
          `{{#each @items${key} as |item index|}}{{yield item index}}{{/each}}`,
        );
        const root = mount(
          '<List @items={{items.value}} as |item index|>{{item.id}}{{index}},</List>',
          { List, items },
        );
        await follows(items);
        root.destroy();
      });
    }

    test('a yielded index follows a row of a primitive', async () => {
      const items = cell(['a', 'b', 'c']);
      const List = define('List', '{{#each @items as |item index|}}{{yield item index}}{{/each}}');
      const root = mount('<List @items={{items.value}} as |item index|>{{item}}{{index}},</List>', {
        List,
        items,
      });
      expect(text()).toBe('a0,b1,c2,');
      items.update(['b', 'c']);
      await settle();
      expect(text()).toBe('b0,c1,');
      items.update(['x', 'b', 'c']);
      await settle();
      expect(text()).toBe('x0,b1,c2,');
      items.update(['c', 'b', 'x']);
      await settle();
      expect(text()).toBe('c0,b1,x2,');
      root.destroy();
    });

    test('the block of a kept row is kept: only what reads the index updates', async () => {
      const items = cell([a, b, c]);
      const Row = define('Row', '<i>r</i>');
      const List = define(
        'List',
        '{{#each @items key="id" as |item index|}}{{yield item index}}{{/each}}',
      );
      const root = mount(
        '<List @items={{items.value}} as |item index|><Row />{{item.id}}{{index}},</List>',
        { List, Row, items },
      );
      expect(text()).toBe('ra0,rb1,rc2,');
      expect(count('Row')).toBe(3);
      const kept = [...fixture.container.querySelectorAll('i')].slice(1);

      items.update([b, c]);
      await settle();
      expect(text()).toBe('rb0,rc1,');
      expect(count('Row')).toBe(3);
      const after = [...fixture.container.querySelectorAll('i')];
      expect(after).toHaveLength(2);
      expect(after.every((node, i) => node === kept[i])).toBe(true);

      items.update([c, b]);
      await settle();
      expect(text()).toBe('rc0,rb1,');
      expect(count('Row')).toBe(3);

      items.update([x, c, b]);
      await settle();
      expect(text()).toBe('rx0,rc1,rb2,');
      expect(count('Row')).toBe(4);
      root.destroy();
    });

    test('an index yielded to a named block, and from an {{#if}} of the row', async () => {
      const items = cell([a, b, c]);
      const shown = cell(true);
      const List = define(
        'List',
        '{{#each @items as |item index|}}{{#if shown.value}}{{yield item index to="row"}}{{/if}}{{/each}}',
        { shown },
      );
      const root = mount(
        '<List @items={{items.value}}><:row as |item index|>{{item.id}}{{index}},</:row></List>',
        { List, items },
      );
      await follows(items);
      root.destroy();
    });

    test('a yielded index that the block yields on', async () => {
      const items = cell([a, b, c]);
      const List = define('List', '{{#each @items as |item index|}}{{yield item index}}{{/each}}');
      const Outer = define(
        'Outer',
        '<List @items={{@items}} as |item index|>{{yield item index}}</List>',
        { List },
      );
      const root = mount(
        '<Outer @items={{items.value}} as |item index|>{{item.id}}{{index}},</Outer>',
        { Outer, items },
      );
      await follows(items);
      root.destroy();
    });

    test('an index bound by {{#let}} follows its row', async () => {
      const items = cell([a, b, c]);
      const root = mount(
        '{{#each items.value as |item index|}}{{#let index as |position|}}{{item.id}}{{position}},{{/let}}{{/each}}',
        { items },
      );
      await follows(items);
      root.destroy();
    });

    test('the index of a nested {{#each}} of the same name is the inner row\'s', async () => {
      const first = { id: 'a', cells: ['p', 'q'] };
      const second = { id: 'b', cells: ['r'] };
      const rows = cell([first, second]);
      const root = mount(
        '{{#each rows.value as |row index|}}{{row.id}}{{index}}:{{#each row.cells as |cell index|}}{{cell}}{{index}}{{/each}};{{/each}}',
        { rows },
      );
      expect(text()).toBe('a0:p0q1;b1:r0;');
      rows.update([second]);
      await settle();
      expect(text()).toBe('b0:r0;');
      root.destroy();
    });

    test('a {{#let}} binding of the same name is not the index', async () => {
      const items = cell([a, b, c]);
      const root = mount(
        '{{#each items.value as |item index|}}{{#let item.id as |index|}}{{index}},{{/let}}{{/each}}',
        { items },
      );
      expect(text()).toBe('a,b,c,');
      items.update([b, c]);
      await settle();
      expect(text()).toBe('b,c,');
      root.destroy();
    });
  });
}
