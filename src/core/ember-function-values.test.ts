/**
 * A function as the value of an attribute or a property under the Ember
 * dialect (EMBER_NATIVE or WITH_EMBER_INTEGRATION).
 *
 * Glimmer never calls the value of an attribute: a property is assigned the
 * function (the DOM makes the string of a `title`; an `onclick` keeps its
 * handler), and an attribute the element has no property for leaves a function
 * out (`normalizeValue`). gxt's standalone binding reads a function as a
 * getter and calls what it returns until it is not one.
 *
 * Under the Ember dialect the binding calls the getter it was handed once
 * (`bindingValue`, reactive.ts): a cell that returns is read, a function that
 * returns is the value and reaches the host's `normalizeAttrValue` hook. The
 * getter is told from a value by its position: `$attr` / `$prop` get the
 * getter the compiler built around the expression, and every expression of
 * the dialect evaluates to the value (an argument through the args object, a
 * block param through `$__bpv`, a `{{#let}}` binding called where it is read,
 * a helper call its result).
 *
 * Templates are compiled with the native and the compat flags and bound to
 * the main entry; the runtime reads the build constants as globals, turned on
 * per test.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as main from './index';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from './shared';
import { $SELF } from './self';
import { cId } from './tree';
import { $_c, $_args, $_edp, $attr, $prop, bindNativeContent } from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { renderElement } from './render-core';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { cell } from './reactive';
import { setNativeContentBinding } from './native-content';
import { registerHostHooks, HOST_HOOKS } from './host-hooks';
import { compileTemplateSource } from '../../plugins/runtime-compiler';

const NATIVE_FLAGS = {
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  FORCE_SYNC_LIST: true,
  EMBER_IN_ELEMENT: true,
  EMBER_ATTR_CONCAT: true,
  EMBER_NATIVE: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
};

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

function compileNative(tpl: string, scope: Record<string, unknown> = {}) {
  const { source, scopeNames, errors } = compileTemplateSource(tpl, {
    flags: NATIVE_FLAGS as never,
    bindings: new Set(Object.keys(scope)),
  });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  // eslint-disable-next-line no-new-func
  return new Function(...scopeNames, ...Object.keys(scope), `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => exported[name]),
    ...Object.values(scope),
  ) as (...args: unknown[]) => unknown;
}

function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

// What Ember's `normalizeAttrValue` hooks do with a value that is not text. A
// property takes the value as it is. An attribute that Glimmer sets through a
// property of the element (`title`) is assigned to that property and is what
// the property reflects; any other attribute is Glimmer's normalizeValue,
// which leaves a function out.
function glimmerAttributeValue(name: string, value: unknown, element: unknown, isProp: boolean) {
  if (isProp) return value;
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (name in (element as object)) {
    (element as Record<string, unknown>)[name] = value;
    return (element as Element).getAttribute(name) ?? undefined;
  }
  if (
    value === false ||
    typeof value === 'function' ||
    typeof (value as { toString?: unknown }).toString !== 'function'
  ) {
    return undefined;
  }
  return value === true ? '' : String(value);
}

describe('a function as the value of an attribute or a property (Ember dialect)', () => {
  let fixture: DOMFixture;
  let saved: RuntimeConstants;
  let writes: Array<[string, unknown, boolean]>;

  beforeEach(() => {
    saved = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.EMBER_NATIVE = true;
    runtime.WITH_EMBER_INTEGRATION = true;
    fixture = createDOMFixture();
    setNativeContentBinding(bindNativeContent);
    writes = [];
    registerHostHooks({
      normalizeAttrValue(name, value, element, isProp) {
        writes.push([name, value, isProp]);
        return glimmerAttributeValue(name, value, element, isProp);
      },
    });
  });

  afterEach(() => {
    (HOST_HOOKS as Record<string, unknown>).normalizeAttrValue = undefined;
    registerHostHooks({});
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

  async function set(obj: object, key: string, value: unknown) {
    (obj as Record<string, unknown>)[key] = value;
    dirtyCell(tagFor(obj, key));
    await syncDom();
  }

  const TEMPLATE = '<p title={{this.v}} data-v={{this.v}} data-text="{{this.v}}!"></p>';

  test('a class is not constructed: the host gets it, for a property and for an attribute', async () => {
    class Klass {}
    const self = { v: Klass as unknown };
    render(withSelf(compileNative(TEMPLATE), self));
    const p = fixture.container.querySelector('p')!;
    expect(writes).toContainEqual(['title', Klass, false]);
    expect(writes).toContainEqual(['data-v', Klass, false]);
    expect(p.title).toBe(String(Klass));
    expect(p.hasAttribute('data-v')).toBe(false);
    expect(p.getAttribute('data-text')).toBe(`${String(Klass)}!`);

    await set(self, 'v', 'text');
    expect(p.title).toBe('text');
    expect(p.getAttribute('data-v')).toBe('text');
    expect(p.getAttribute('data-text')).toBe('text!');

    await set(self, 'v', Klass);
    expect(p.title).toBe(String(Klass));
    expect(p.hasAttribute('data-v')).toBe(false);
  });

  test('an arrow function, a function and a bound method are not called', async () => {
    let calls = 0;
    const arrow = () => {
      calls++;
      return 'called';
    };
    const plain = function plain() {
      calls++;
      return 'called';
    };
    const owner = {
      method() {
        calls++;
        return 'called';
      },
    };
    const bound = owner.method.bind(owner);
    const self = { v: arrow as unknown };
    render(withSelf(compileNative(TEMPLATE), self));
    const p = fixture.container.querySelector('p')!;
    expect(p.title).toBe(String(arrow));
    expect(p.hasAttribute('data-v')).toBe(false);

    for (const fn of [plain, bound, owner.method]) {
      await set(self, 'v', fn);
      expect(p.title).toBe(String(fn));
      expect(p.hasAttribute('data-v')).toBe(false);
      expect(p.getAttribute('data-text')).toBe(`${String(fn)}!`);
    }
    expect(calls).toBe(0);
  });

  test('an event property keeps the function as its handler', () => {
    let calls = 0;
    const handler = () => {
      calls++;
    };
    const element = fixture.document.createElement('button') as unknown as HTMLElement;
    $prop(fixture.api, element, 'onclick', () => handler, []);
    expect(calls).toBe(0);
    expect((element as unknown as { onclick: unknown }).onclick).toBe(handler);
  });

  test('a function a helper returns is the value', () => {
    let calls = 0;
    const result = () => {
      calls++;
      return 'called';
    };
    const pick = (value: unknown) => value;
    render(
      withSelf(compileNative('<p title={{pick this.v}} data-v={{pick this.v}}></p>', { pick }), {
        v: result,
      }),
    );
    const p = fixture.container.querySelector('p')!;
    expect(p.title).toBe(String(result));
    expect(p.hasAttribute('data-v')).toBe(false);
    expect(calls).toBe(0);
  });

  test('an argument, a block param and a {{#let}} binding that hold a function', () => {
    let calls = 0;
    const fn = () => {
      calls++;
      return 'called';
    };
    const Inner = compileNative('<i title={{@v}} data-v={{@v}}></i>{{yield @v}}');
    render(
      withSelf(
        compileNative(
          '<Inner @v={{this.v}} as |given|><b title={{given}} data-v={{given}}></b></Inner>{{#let this.v as |held|}}<u title={{held}} data-v={{held}}></u>{{/let}}',
          { Inner },
        ),
        { v: fn },
      ),
    );
    for (const tag of ['i', 'b', 'u']) {
      const element = fixture.container.querySelector(tag)! as HTMLElement;
      expect(element.title).toBe(String(fn));
      expect(element.hasAttribute('data-v')).toBe(false);
    }
    expect(calls).toBe(0);
  });

  test('a class attribute whose value is a function is left out; with other classes it is its string', () => {
    let calls = 0;
    const fn = () => {
      calls++;
      return 'called';
    };
    render(
      withSelf(compileNative('<p class={{this.v}}></p><b class="a {{this.v}}"></b>'), { v: fn }),
    );
    expect(fixture.container.querySelector('p')!.hasAttribute('class')).toBe(false);
    expect(fixture.container.querySelector('b')!.getAttribute('class')).toBe(`a ${String(fn)}`);
    expect(calls).toBe(0);
  });

  test('the getter is called once, and a cell it returns is read', async () => {
    const element = fixture.document.createElement('p') as unknown as HTMLElement;
    let reads = 0;
    $attr(
      fixture.api,
      element,
      'data-a',
      () => {
        reads++;
        return 'value';
      },
      [],
    );
    expect(element.getAttribute('data-a')).toBe('value');
    expect(reads).toBe(1);

    const held = cell('one');
    const destructors: Array<() => void> = [];
    $attr(fixture.api, element, 'data-b', () => held, destructors);
    expect(element.getAttribute('data-b')).toBe('one');
    held.update('two');
    await syncDom();
    expect(element.getAttribute('data-b')).toBe('two');

    // a cell that holds a function: the function is the value
    let calls = 0;
    const fn = () => {
      calls++;
      return 'called';
    };
    $prop(fixture.api, element, 'title', () => cell(fn), []);
    expect(element.title).toBe(String(fn));
    expect(calls).toBe(0);
    destructors.forEach((destroy) => destroy());
  });

  test('a getter that returns a getter: the returned function is the value', () => {
    const element = fixture.document.createElement('p') as unknown as HTMLElement;
    let calls = 0;
    const inner = () => {
      calls++;
      return 'inner';
    };
    $attr(fixture.api, element, 'data-a', () => inner, []);
    $prop(fixture.api, element, 'title', () => inner, []);
    expect(calls).toBe(0);
    expect(element.hasAttribute('data-a')).toBe(false);
    expect(element.title).toBe(String(inner));
  });

  test('standalone: a function value is read as a getter, as deep as it goes', () => {
    runtime.EMBER_NATIVE = false;
    runtime.WITH_EMBER_INTEGRATION = false;
    const element = fixture.document.createElement('p') as unknown as HTMLElement;
    let calls = 0;
    const inner = () => {
      calls++;
      return 'inner';
    };
    $attr(fixture.api, element, 'data-a', () => inner, []);
    $prop(fixture.api, element, 'title', () => () => inner, []);
    expect(element.getAttribute('data-a')).toBe('inner');
    expect(element.title).toBe('inner');
    expect(calls).toBeGreaterThan(0);
  });
});
