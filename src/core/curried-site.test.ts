/**
 * A `(component …)` expression gives ONE curried value per call site and
 * render context while its definition is the same (Ember native runtime), as
 * a Glimmer curry reference does. What renders the value — here the dynamic
 * content binding, which compares the value it rendered by identity — then
 * keeps the component when an expression around the curry is evaluated again.
 *
 * Templates are compiled with the native flags and bound to the main entry.
 * The host component manager is a stub that counts what it is asked to
 * create and renders the curried definition.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as main from './index';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from './shared';
import { $SELF } from './self';
import { cId } from './tree';
import { $_c, $_args, $_edp, $_componentHelper, $_helperHelper } from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { useNativeRuntime } from './__test-utils__/native-runtime';
import { renderElement } from './render-core';
import { HOST_HOOKS, registerHostHooks } from './host-hooks';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { $_MANAGERS } from './manager-integration';
import { getCurried, isCurried, resolveCurried, CURRIED_COMPONENT, CURRIED_HELPER } from './curried';
import { compileTemplateSource } from '../../plugins/runtime-compiler';
import { registerItemReferenceRuntime } from './item-references';

useNativeRuntime();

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

// `$_componentHelper` as the compiler called it before it passed the call
// site: the curry is a new value on every evaluation.
const WITHOUT_SITE = {
  $_componentHelper: (params: unknown[], hash: Record<string, unknown>, ctx: unknown) =>
    $_componentHelper(params as never, hash, ctx),
};

function compileNative(
  tpl: string,
  scope: Record<string, unknown> = {},
  runtime: Record<string, unknown> = {},
) {
  const bindings = new Set(Object.keys(scope));
  const { source, scopeNames, errors } = compileTemplateSource(tpl, { flags: FLAGS, bindings });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  const names = [...scopeNames, ...bindings];
  // eslint-disable-next-line no-new-func
  return new Function(...names, `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => (name in runtime ? runtime[name] : exported[name])),
    ...[...bindings].map((name) => scope[name]),
  ) as (...args: unknown[]) => unknown;
}

function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

describe('Ember native runtime: a curried component per call site', () => {
  let fixture: DOMFixture;
  let savedCanHandle: typeof $_MANAGERS.component.canHandle;
  let savedHandle: typeof $_MANAGERS.component.handle;
  // every curried value the component manager was asked to create
  let created: unknown[];

  function render(tpl: unknown) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(tpl as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, instance);
    return parent;
  }

  async function set(obj: Record<string, unknown>, key: string, value: unknown) {
    obj[key] = value;
    dirtyCell(tagFor(obj, key));
    await syncDom();
  }

  function all(selector: string) {
    return Array.from(fixture.container.querySelectorAll(selector));
  }

  beforeEach(() => {
    registerItemReferenceRuntime();
    fixture = createDOMFixture();
    created = [];
    registerHostHooks({
      classifyContent: (value: unknown) =>
        isCurried(value, CURRIED_COMPONENT) ? 'component' : undefined,
    });
    savedCanHandle = $_MANAGERS.component.canHandle;
    savedHandle = $_MANAGERS.component.handle;
    $_MANAGERS.component.canHandle = (value: unknown) => isCurried(value, CURRIED_COMPONENT);
    $_MANAGERS.component.handle = ((value: unknown) => {
      created.push(value);
      const tpl = resolveCurried(value).definition;
      return function Rendered() {
        return { [COMPONENT_ID_PROPERTY]: cId(), [$template]: tpl };
      };
    }) as never;
  });

  afterEach(() => {
    $_MANAGERS.component.canHandle = savedCanHandle;
    $_MANAGERS.component.handle = savedHandle;
    (HOST_HOOKS as Record<string, unknown>).classifyContent = undefined;
    fixture.cleanup();
  });

  test('{{if cond (component X)}}: the component stays while the condition changes and stays truthy', async () => {
    const Inner = compileNative('<i>inner</i>');
    const self = { n: 1 as unknown };
    render(withSelf(compileNative('<p>{{if this.n (component Inner)}}</p>', { Inner }), self));
    const first = all('i');
    expect(first).toHaveLength(1);
    expect(created).toHaveLength(1);

    await set(self, 'n', 2);
    await set(self, 'n', 3);
    expect(all('i')).toEqual(first);
    expect(all('i')[0]).toBe(first[0]);
    expect(created).toHaveLength(1);

    // a falsy condition removes it; a truthy one renders the same curried value again
    await set(self, 'n', 0);
    expect(all('i')).toHaveLength(0);
    await set(self, 'n', 4);
    expect(all('i')).toHaveLength(1);
    expect(created).toHaveLength(2);
    expect(created[1]).toBe(created[0]);
  });

  test('control: a call without its site is a new value each time, and the component is created again', async () => {
    const Inner = compileNative('<i>inner</i>');
    const self = { n: 1 as unknown };
    const tpl = compileNative('<p>{{if this.n (component Inner)}}</p>', { Inner }, WITHOUT_SITE);
    render(withSelf(tpl, self));
    const first = all('i')[0];
    expect(created).toHaveLength(1);

    await set(self, 'n', 2);
    expect(all('i')).toHaveLength(1);
    expect(all('i')[0]).not.toBe(first);
    expect(created).toHaveLength(2);
    expect(created[1]).not.toBe(created[0]);
  });

  test('a changed definition is a new curried value: the component is replaced', async () => {
    const Inner = compileNative('<i>inner</i>');
    const Other = compileNative('<b>other</b>');
    const self = { n: 1 as unknown, which: Inner as unknown };
    render(
      withSelf(compileNative('<p>{{if this.n (component this.which)}}</p>', {}), self),
    );
    expect(all('i')).toHaveLength(1);
    expect(created).toHaveLength(1);

    await set(self, 'which', Other);
    expect(all('i')).toHaveLength(0);
    expect(all('b')).toHaveLength(1);
    expect(created).toHaveLength(2);
    expect(created[1]).not.toBe(created[0]);

    // the new definition is kept in its turn
    const other = all('b')[0];
    await set(self, 'n', 2);
    expect(all('b')[0]).toBe(other);
    expect(created).toHaveLength(2);
  });

  test('two expressions of one template are two values', async () => {
    const Inner = compileNative('<i>inner</i>');
    const self = { n: 1 as unknown };
    render(
      withSelf(
        compileNative(
          '<p>{{if this.n (component Inner)}}</p><p>{{if this.n (component Inner)}}</p>',
          { Inner },
        ),
        self,
      ),
    );
    const first = all('i');
    expect(first).toHaveLength(2);
    expect(created).toHaveLength(2);
    expect(created[1]).not.toBe(created[0]);

    await set(self, 'n', 2);
    expect(all('i')[0]).toBe(first[0]);
    expect(all('i')[1]).toBe(first[1]);
    expect(created).toHaveLength(2);
  });

  test('each row of a list has its own value, kept per row', async () => {
    const Inner = compileNative('<i>inner</i>');
    const self = { n: 1 as unknown, rows: ['a', 'b', 'c'] };
    render(
      withSelf(
        compileNative(
          '{{#each this.rows as |row|}}<p>{{row}}{{if this.n (component Inner)}}</p>{{/each}}',
          { Inner },
        ),
        self,
      ),
    );
    const first = all('i');
    expect(first).toHaveLength(3);
    expect(created).toHaveLength(3);
    expect(new Set(created).size).toBe(3);

    await set(self, 'n', 2);
    const after = all('i');
    expect(after).toHaveLength(3);
    expect(after[0]).toBe(first[0]);
    expect(after[1]).toBe(first[1]);
    expect(after[2]).toBe(first[2]);
    expect(created).toHaveLength(3);
  });
});

describe('Ember native runtime: a curried helper per call site', () => {
  const helper = function fmt() {};

  test('(helper …) is one value per site and render context while the definition is the same', () => {
    const ctx = {};
    const a = () => 'a';
    const first = $_helperHelper([() => helper, a], {}, ctx, 0);
    expect(isCurried(first, CURRIED_HELPER)).toBe(true);
    const b = () => 'b';
    // the expression evaluated again: the value it gave, with the arguments of now
    expect($_helperHelper([() => helper, b], {}, ctx, 0)).toBe(first);
    expect(getCurried(first)!.positional).toEqual([b]);
    // another expression, another render context
    expect($_helperHelper([() => helper, a], {}, ctx, 1)).not.toBe(first);
    expect($_helperHelper([() => helper, a], {}, {}, 0)).not.toBe(first);
    // another definition
    const other = function other() {};
    const second = $_helperHelper([() => other, a], {}, ctx, 0);
    expect(second).not.toBe(first);
    expect($_helperHelper([() => other, a], {}, ctx, 0)).toBe(second);
  });

  test('control: a call without its site is a new value each time', () => {
    const ctx = {};
    const first = $_helperHelper([() => helper], {}, ctx);
    expect($_helperHelper([() => helper], {}, ctx)).not.toBe(first);
  });
});
