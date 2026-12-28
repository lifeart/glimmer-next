/**
 * `{{#each}}` over an iterable that is not an array, under the Ember native
 * runtime (the EMBER_NATIVE build constant).
 *
 * Glimmer builds the iterator of an `{{#each}}` inside the tracking frame of
 * the list's reference, so what the iterable reads while it is iterated — a
 * cell read in its `[Symbol.iterator]()`, in its `forEach` — invalidates the
 * list. The list formula therefore iterates such a source itself; an array is
 * returned as it is.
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
import { cell } from './reactive';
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

function compileNative(tpl: string) {
  const { source, scopeNames, errors } = compileTemplateSource(tpl, { flags: FLAGS });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  // eslint-disable-next-line no-new-func
  return new Function(...scopeNames, `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => exported[name]),
  ) as (...args: unknown[]) => unknown;
}

function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

describe('{{#each}} over an iterable that reads tracked state while it is iterated (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;

  function render(tpl: string, self: object) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(withSelf(compileNative(tpl), self) as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, instance);
    return parent;
  }

  const text = () => fixture.container.textContent;

  // An iterable over `items` that reads `version` when it is iterated.
  function iterable(kind: 'iterator' | 'forEach') {
    const version = cell(0);
    const items: number[] = [1, 2, 3, 4];
    const change = (fn: () => void) => {
      fn();
      version.update(version.value + 1);
    };
    const source =
      kind === 'iterator'
        ? {
            [Symbol.iterator]() {
              void version.value;
              return items[Symbol.iterator]();
            },
          }
        : {
            get length() {
              return items.length;
            },
            forEach(callback: (item: number, index: number) => void) {
              void version.value;
              items.forEach(callback);
            },
          };
    return { source, items, change };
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
  });

  afterEach(() => {
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  for (const key of ['', ' key="@index"', ' key="@identity"']) {
    for (const kind of ['iterator', 'forEach'] as const) {
      test(`a ${kind} source${key || ' with the default key'}: its rows follow what the iteration read`, async () => {
        const { source, items, change } = iterable(kind);
        const parent = render(
          `{{#each this.list${key} as |item|}}{{item}}{{else}}Empty{{/each}}`,
          { list: source },
        );
        expect(text()).toBe('1234');

        change(() => items.push(5, 6));
        await syncDom();
        expect(text()).toBe('123456');

        change(() => items.splice(0, items.length));
        await syncDom();
        expect(text()).toBe('Empty');

        change(() => items.push(7, 8));
        await syncDom();
        expect(text()).toBe('78');

        destroyElementSync(parent, false, fixture.api);
      });
    }
  }

  test('an array source is the list formula\'s value itself', async () => {
    const version = cell(0);
    const items = [1, 2, 3];
    const self = {
      get list() {
        void version.value;
        return items;
      },
    };
    const parent = render('{{#each this.list as |item|}}{{item}}{{/each}}', self);
    expect(text()).toBe('123');
    items.push(4);
    version.update(1);
    await syncDom();
    expect(text()).toBe('1234');
    destroyElementSync(parent, false, fixture.api);
  });
});
