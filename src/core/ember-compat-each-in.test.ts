/**
 * Ember compat (WITH_EMBER_INTEGRATION without EMBER_NATIVE): `{{#each-in}}`
 * under the EMBER_EACH_IN compile flag, which the compat build sets for the
 * `<template>`s the gxt plugin compiles at build time.
 *
 * The block iterates the entries of an object (`$__eachIn`: the host's
 * `eachInEntries` when one is registered, else the object's own enumerable
 * properties), renders its `{{else}}` block when there are none, and keys its
 * rows as Glimmer keys an each-in: a kept row keeps its nodes and shows its
 * entry's key and value now.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
// The compat test runtime (and with it the main entry) first: vite-node
// populates `export *` namespaces in import order (see
// plugins/__tests__/template-source.test.ts).
import { compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { cell } from './reactive';
import { syncDom } from './runtime';
import { HOST_HOOKS, registerHostHooks } from './host-hooks';

const EACH_IN = { EMBER_EACH_IN: true, FORCE_SYNC_LIST: true };

function clearHooks() {
  delete (HOST_HOOKS as Record<string, unknown>).eachInEntries;
}

describe('Ember compat: {{#each-in}} (EMBER_EACH_IN)', () => {
  const compat = useEmberCompatRuntime();
  beforeEach(clearHooks);
  afterEach(clearHooks);

  const text = () => compat.fixture.container.textContent;
  const items = () => Array.from(compat.fixture.container.querySelectorAll('li'));

  test('renders the entries of an object, and its else block when there are none', async () => {
    const state = cell<unknown>({ foo: 'FOO', bar: 'BAR' });
    compat.render(
      compileCompat(
        '{{#each-in state.value as |key value|}}[{{key}}:{{value}}]{{else}}empty{{/each-in}}',
        { state },
        EACH_IN,
      ),
    );
    expect(text()).toBe('[foo:FOO][bar:BAR]');

    state.update({ bar: 'BAR', baz: 'BAZ' });
    await syncDom();
    expect(text()).toBe('[bar:BAR][baz:BAZ]');

    state.update({});
    await syncDom();
    expect(text()).toBe('empty');

    state.update(null);
    await syncDom();
    expect(text()).toBe('empty');

    state.update({ one: 1 });
    await syncDom();
    expect(text()).toBe('[one:1]');
  });

  test('key="@key" keeps the row of a key and shows its value now', async () => {
    const state = cell<unknown>({ a: 1, b: 2 });
    compat.render(
      compileCompat(
        '<ul>{{#each-in state.value key="@key" as |key value|}}<li>{{key}}={{value}}</li>{{/each-in}}</ul>',
        { state },
        EACH_IN,
      ),
    );
    const before = items();
    expect(before.map((item) => item.textContent)).toEqual(['a=1', 'b=2']);

    state.update({ a: 3, c: 4 });
    await syncDom();
    const after = items();
    expect(after.map((item) => item.textContent)).toEqual(['a=3', 'c=4']);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });

  test('the entries come from the host eachInEntries hook', () => {
    registerHostHooks({
      eachInEntries: (source: object) =>
        source instanceof Map ? Array.from(source.entries()) : Object.entries(source),
    });
    const map = new Map<unknown, unknown>([
      ['one', 1],
      ['two', 2],
    ]);
    compat.render(
      compileCompat('{{#each-in map as |key value|}}[{{key}}:{{value}}]{{/each-in}}', { map }, EACH_IN),
    );
    expect(text()).toBe('[one:1][two:2]');
  });

  test('an each-in in the row of an each-in', () => {
    const outer = { a: { x: 1 }, b: { y: 2 } };
    compat.render(
      compileCompat(
        '{{#each-in outer as |name inner|}}{{name}}({{#each-in inner as |key value|}}{{key}}{{value}}{{/each-in}}){{/each-in}}',
        { outer },
        EACH_IN,
      ),
    );
    expect(text()).toBe('a(x1)b(y2)');
  });
});
