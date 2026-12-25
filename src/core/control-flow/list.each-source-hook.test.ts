/**
 * The `consumeEachSource` host hook (EMBER_NATIVE builds): how a host
 * subscribes an `{{#each}}` to its source.
 *
 * gxt subscribes a list to the `[]` property tag of its source and to what
 * reading the source's `length` / `size` consumes. A host collection that
 * invalidates through a tag of its own (an Ember ArrayProxy: its `[]` tag
 * follows `content` / `arrangedContent`, the proxy's plain `[]` tag never
 * does) is not covered by either read, whichever way the collection reached
 * the `{{#each}}`. The hook is called with the source inside the list's
 * tracking frame, so what it consumes re-syncs the rows.
 *
 * The host here is a fake: `HostList` is a collection whose changes are
 * announced by dirtying a cell only the host knows about.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as main from '../index';
import { Component } from '../component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from '../shared';
import { $SELF } from '../self';
import { cId } from '../tree';
import { $_c, $_args, $_edp, bindNativeContent } from '../dom';
import { createDOMFixture, type DOMFixture } from '../__test-utils__';
import { renderElement } from '../render-core';
import { cell, formula, setIsRendering, type Cell } from '../reactive';
import { tagFor, dirtyCell } from '../tags';
import { syncDom } from '../runtime';
import { setNativeContentBinding } from '../native-content';
import { HOST_HOOKS } from '../host-hooks';
import { compileTemplateSource } from '../../../plugins/runtime-compiler';
import { consumeIterationTags } from './list';

const NATIVE_FLAGS = {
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
  const { source, scopeNames, errors } = compileTemplateSource(tpl, { flags: NATIVE_FLAGS });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  // eslint-disable-next-line no-new-func
  return new Function(...scopeNames, `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => exported[name]),
  ) as unknown;
}

/** A definition rendering `tpl` on a fresh node whose self is `self` (the Ember host's shape). */
function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

// The fake host's collection: iterable, not an Array. Its items change in
// place; the host announces a change by dirtying the collection's host tag.
const HOST_TAGS = new WeakMap<object, Cell<unknown>>();

class HostList {
  constructor(public items: string[]) {
    HOST_TAGS.set(this, cell<unknown>(0, 'host list tag'));
  }
  *[Symbol.iterator]() {
    yield* this.items;
  }
  replace(items: string[]) {
    this.items = items;
    dirtyCell(HOST_TAGS.get(this)!);
  }
}

// The fake host's `consumeEachSource`: consume the collection's host tag.
function consumeHostTag(source: object) {
  const tag = HOST_TAGS.get(source);
  if (tag !== undefined) void tag.value;
}

function setHook(hook: ((source: object) => void) | null) {
  if (hook === null) delete (HOST_HOOKS as Record<string, unknown>).consumeEachSource;
  else HOST_HOOKS.consumeEachSource = hook;
}

describe('consumeEachSource host hook', () => {
  let fixture: DOMFixture;
  let saved: RuntimeConstants;

  beforeEach(() => {
    saved = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.EMBER_NATIVE = true;
    runtime.WITH_EMBER_INTEGRATION = true;
    fixture = createDOMFixture();
    setNativeContentBinding(bindNativeContent);
  });

  afterEach(() => {
    setHook(null);
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = saved.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = saved.WITH_EMBER_INTEGRATION;
  });

  function render(tpl: unknown) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(tpl as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, instance);
  }

  const texts = () =>
    Array.from(fixture.container.querySelectorAll('li')).map((li) => li.textContent);

  const FLAT = '<ul>{{#each this.list as |item|}}<li>{{item}}</li>{{/each}}</ul>';
  // the inner source is a block param: no property read produces it
  const NESTED =
    '<ul>{{#each this.lists as |list|}}{{#each list as |item|}}<li>{{item}}</li>{{/each}}{{/each}}</ul>';

  describe('rendered', () => {
    test('a list follows what the hook consumed for its source', async () => {
      setHook(consumeHostTag);
      const list = new HostList(['caterpillar']);
      render(withSelf(compileNative(FLAT), { list }));
      expect(texts()).toEqual(['caterpillar']);

      list.replace(['lady', 'bird']);
      await syncDom();
      expect(texts()).toEqual(['lady', 'bird']);

      list.replace([]);
      await syncDom();
      expect(texts()).toEqual([]);

      list.replace(['moth']);
      await syncDom();
      expect(texts()).toEqual(['moth']);
    });

    test('a nested list whose source is a block param follows it too', async () => {
      setHook(consumeHostTag);
      const inner = new HostList(['caterpillar']);
      const other = new HostList(['bird']);
      render(withSelf(compileNative(NESTED), { lists: [inner, other] }));
      expect(texts()).toEqual(['caterpillar', 'bird']);

      inner.replace(['lady']);
      await syncDom();
      expect(texts()).toEqual(['lady', 'bird']);

      other.replace(['bird', 'song']);
      await syncDom();
      expect(texts()).toEqual(['lady', 'bird', 'song']);
    });

    test('without the hook the list follows only its own `[]` tag', async () => {
      const list = new HostList(['caterpillar']);
      render(withSelf(compileNative(FLAT), { list }));
      expect(texts()).toEqual(['caterpillar']);

      // the host tag is nothing the list read
      list.replace(['lady', 'bird']);
      await syncDom();
      expect(texts()).toEqual(['caterpillar']);

      // gxt's own subscription is as it was
      dirtyCell(tagFor(list, '[]'));
      await syncDom();
      expect(texts()).toEqual(['lady', 'bird']);
    });

    test('a hook that consumes nothing leaves the list on its own `[]` tag', async () => {
      const seen: object[] = [];
      setHook((source) => void seen.push(source));
      const list = new HostList(['caterpillar']);
      render(withSelf(compileNative(FLAT), { list }));
      expect(texts()).toEqual(['caterpillar']);
      const reads = seen.length;
      expect(reads).toBeGreaterThan(0);

      list.replace(['lady']);
      await syncDom();
      expect(texts()).toEqual(['caterpillar']);
      expect(seen.length).toBe(reads);

      dirtyCell(tagFor(list, '[]'));
      await syncDom();
      expect(texts()).toEqual(['lady']);
      // called with the source each time the list reads it
      expect(seen.length).toBeGreaterThan(reads);
      expect(seen.every((source) => source === list)).toBe(true);
    });
  });

  describe('in the list tag frame (consumeIterationTags)', () => {
    function subscribed(read: () => unknown) {
      const f = formula(read, 'probe');
      setIsRendering(true);
      try {
        void f.value;
      } finally {
        setIsRendering(false);
      }
      const cells = new Set(f.relatedCells ?? []);
      f.destroy();
      return cells;
    }

    test('the hook runs inside the frame: what it consumes is subscribed, next to the `[]` tag', () => {
      setHook(consumeHostTag);
      const list = new HostList(['a']);
      const cells = subscribed(() => {
        consumeIterationTags(list);
        return list;
      });
      expect(cells.has(HOST_TAGS.get(list)!)).toBe(true);
      expect(cells.has(tagFor(list, '[]'))).toBe(true);
      expect(cells.size).toBe(2);
    });

    test('without the hook only the `[]` tag is subscribed', () => {
      const list = new HostList(['a']);
      const cells = subscribed(() => {
        consumeIterationTags(list);
        return list;
      });
      expect(cells.has(HOST_TAGS.get(list)!)).toBe(false);
      expect(cells.size).toBe(1);
    });

    test('the hook sees object sources only', () => {
      const hook = vi.fn();
      setHook(hook);
      const array = [1, 2];
      for (const source of [null, undefined, 'str', 0, false, array]) consumeIterationTags(source);
      expect(hook.mock.calls).toEqual([[array]]);
    });
  });
});
