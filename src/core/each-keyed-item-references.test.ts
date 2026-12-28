/**
 * A list keyed by a property of its items (`key="id"`) under the Ember native
 * flags: its rows are built with a reference to their item
 * (`$_itemRefKey("@item:id")`, control-flow/list.ts `ITEM_KEY_PREFIX`).
 *
 * A row is kept while its key is in the list. When the list gets another
 * object with that key (a data reload: new objects, same ids), Glimmer updates
 * the item reference of the kept row: the row's nodes stay, and what reads the
 * item renders the new object.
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
import { cId } from './tree';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { setNativeContentBinding } from './native-content';
import { compileTemplateSource } from '../../plugins/runtime-compiler';
import { registerItemReferenceRuntime } from './item-references';

const FLAGS = {
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  FORCE_SYNC_LIST: true,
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

type Item = { id: number; name: string; flag?: boolean };

describe('a kept row of a list keyed by a property follows the object that has its key now (Ember native flags)', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;

  function render(tpl: string, self: object, scope: Record<string, unknown> = {}) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(
      withSelf(compileNative(tpl, scope), self) as any,
      $_args({}, false, $_edp as any),
      parent,
    );
    renderElement(fixture.api, parent, fixture.container, instance);
    return parent;
  }

  async function setList(self: { list: Item[] }, list: Item[]) {
    self.list = list;
    dirtyCell(tagFor(self, 'list'));
    await syncDom();
  }

  const lis = () => Array.from(fixture.container.querySelectorAll('li'));
  const texts = () => lis().map((li) => li.textContent);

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
  });

  afterEach(() => {
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  test('new objects with the same keys: the same nodes, the content of the new objects', async () => {
    const self = { list: [{ id: 1, name: 'Tom' }, { id: 2, name: 'Yehuda' }] as Item[] };
    const parent = render(
      '<ul>{{#each this.list key="id" as |item|}}<li title={{item.name}}>{{item.name}}</li>{{/each}}</ul>',
      self,
    );
    const before = lis();
    expect(texts()).toEqual(['Tom', 'Yehuda']);

    await setList(self, [{ id: 1, name: 'Thomas' }, { id: 2, name: 'Yehuda' }]);
    expect(texts()).toEqual(['Thomas', 'Yehuda']);
    expect(lis().map((li) => li.getAttribute('title'))).toEqual(['Thomas', 'Yehuda']);
    expect(lis()[0]).toBe(before[0]);
    expect(lis()[1]).toBe(before[1]);

    destroyElementSync(parent, false, fixture.api);
  });

  test('the same objects again: nothing is rendered again', async () => {
    const tom = { id: 1, name: 'Tom' };
    const yehuda = { id: 2, name: 'Yehuda' };
    const self = { list: [tom, yehuda] as Item[] };
    const parent = render(
      '<ul>{{#each this.list key="id" as |item|}}<li>{{item.name}}</li>{{/each}}</ul>',
      self,
    );
    const before = lis();
    const textNodes = before.map((li) => li.firstChild);
    await setList(self, [tom, yehuda]);
    expect(lis()).toEqual(before);
    expect(lis().map((li) => li.firstChild)).toEqual(textNodes);
    expect(texts()).toEqual(['Tom', 'Yehuda']);
    destroyElementSync(parent, false, fixture.api);
  });

  test('the index follows, and a reorder, a removal and an insert mix with replaced objects', async () => {
    const self = {
      list: [
        { id: 1, name: 'a' },
        { id: 2, name: 'b' },
        { id: 3, name: 'c' },
      ] as Item[],
    };
    const parent = render(
      '<ul>{{#each this.list key="id" as |item index|}}<li>{{index}}:{{item.name}}</li>{{/each}}</ul>',
      self,
    );
    const [one, , three] = lis();
    expect(texts()).toEqual(['0:a', '1:b', '2:c']);

    await setList(self, [
      { id: 3, name: 'C' },
      { id: 4, name: 'd' },
      { id: 1, name: 'A' },
    ]);
    expect(texts()).toEqual(['0:C', '1:d', '2:A']);
    expect(lis()[0]).toBe(three);
    expect(lis()[2]).toBe(one);

    await setList(self, [{ id: 1, name: 'A2' }]);
    expect(texts()).toEqual(['0:A2']);
    expect(lis()[0]).toBe(one);

    await setList(self, []);
    expect(lis()).toHaveLength(0);
    destroyElementSync(parent, false, fixture.api);
  });

  test('an {{#if}} in the row follows the new object', async () => {
    const self = { list: [{ id: 1, name: 'a', flag: false }] as Item[] };
    const parent = render(
      '<ul>{{#each this.list key="id" as |item|}}<li>{{#if item.flag}}<i>on</i>{{else}}<s>off</s>{{/if}}</li>{{/each}}</ul>',
      self,
    );
    const [li] = lis();
    expect(li!.querySelector('s')).not.toBeNull();
    await setList(self, [{ id: 1, name: 'a', flag: true }]);
    expect(lis()[0]).toBe(li);
    expect(li!.querySelector('i')).not.toBeNull();
    expect(li!.querySelector('s')).toBeNull();
    destroyElementSync(parent, false, fixture.api);
  });

  test('the arguments of a component in the row follow the new object', async () => {
    const Row = compileNative('<b>{{@item.name}}</b><u>{{@name}}</u>');
    const self = { list: [{ id: 1, name: 'a' }] as Item[] };
    const parent = render(
      '<ul>{{#each this.list key="id" as |item|}}<li><Row @item={{item}} @name={{item.name}} /></li>{{/each}}</ul>',
      self,
      { Row },
    );
    const [li] = lis();
    const b = li!.querySelector('b');
    expect(li!.textContent).toBe('aa');
    await setList(self, [{ id: 1, name: 'z' }]);
    expect(lis()[0]).toBe(li);
    expect(li!.querySelector('b')).toBe(b);
    expect(li!.textContent).toBe('zz');
    destroyElementSync(parent, false, fixture.api);
  });

  test('two objects with one key each have a row, before and after a reload', async () => {
    const self = { list: [{ id: 1, name: 'a' }, { id: 1, name: 'b' }] as Item[] };
    const parent = render(
      '<ul>{{#each this.list key="id" as |item|}}<li>{{item.name}}</li>{{/each}}</ul>',
      self,
    );
    expect(texts()).toEqual(['a', 'b']);
    await setList(self, [{ id: 1, name: 'A' }, { id: 1, name: 'B' }]);
    expect(texts()).toEqual(['A', 'B']);
    destroyElementSync(parent, false, fixture.api);
  });
});
