/**
 * Ember (compat and native): a bound property whose value is null or
 * undefined follows Glimmer's DefaultDynamicProperty.
 *
 * Glimmer does not write a property whose first value is null or undefined,
 * and on an update to null or undefined it assigns the value and then removes
 * the attribute of that name. gxt wrote `''` for null, which leaves the
 * attribute the property reflects: `<form action={{this.url}}>` kept
 * `action=""` after `url` became null, and `undefined` was assigned as it is
 * (`action="undefined"`).
 *
 * The properties with their own rules keep them: a bound `style` is the style
 * attribute, the `value` of an `<input>` / `<textarea>` is a string compared
 * with the element's current value, and an `<option>`'s `selected` is a plain
 * boolean write. Standalone gxt is unchanged.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { Window } from 'happy-dom';
// First: it loads the runtime through its entry, which the compiled templates
// take their symbols from.
import { compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { HTMLBrowserDOMApi } from './dom-api';
import { $prop } from './dom';
import { cell, flushCellOpcodes, setIsRendering } from './reactive';
import { syncDom } from './runtime';
import { registerHostHooks, HOST_HOOKS } from './host-hooks';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

// Run the cell's opcodes now (the property binding's update).
function drain(c: unknown) {
  setIsRendering(true);
  try {
    flushCellOpcodes(c as Parameters<typeof flushCellOpcodes>[0]);
  } finally {
    setIsRendering(false);
  }
}

// Give `element` a property `name` that reflects the attribute of that name,
// as `form.action` does in a browser, and return the values assigned to it.
function reflect(element: HTMLElement, name: string): unknown[] {
  const writes: unknown[] = [];
  Object.defineProperty(element, name, {
    configurable: true,
    get: () => element.getAttribute(name) ?? '',
    set: (value: unknown) => {
      writes.push(value);
      element.setAttribute(name, String(value));
    },
  });
  return writes;
}

// The names `element.removeAttribute` is called with.
function removals(element: HTMLElement): string[] {
  const removed: string[] = [];
  const removeAttribute = element.removeAttribute.bind(element);
  element.removeAttribute = (name: string) => {
    removed.push(name);
    removeAttribute(name);
  };
  return removed;
}

// What the Ember hosts return for a URL property: `false` is no value.
function falseIsNull() {
  registerHostHooks({
    normalizeAttrValue: (_name, value, _element, isProp) => {
      if (value !== false) return value;
      return isProp ? null : undefined;
    },
  });
}

function useRuntimeConstants(constants: RuntimeConstants) {
  let saved: RuntimeConstants;
  let savedHook: typeof HOST_HOOKS.normalizeAttrValue;
  let window: Window;
  const dom = {} as { api: HTMLBrowserDOMApi };
  beforeEach(() => {
    saved = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    savedHook = HOST_HOOKS.normalizeAttrValue;
    runtime.EMBER_NATIVE = constants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = constants.WITH_EMBER_INTEGRATION;
    window = new Window();
    dom.api = new HTMLBrowserDOMApi(window.document as unknown as Document);
  });
  afterEach(() => {
    registerHostHooks({ normalizeAttrValue: savedHook });
    runtime.EMBER_NATIVE = saved.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = saved.WITH_EMBER_INTEGRATION;
    window.close();
  });
  return dom;
}

for (const [build, constants] of [
  ['compat', { EMBER_NATIVE: false, WITH_EMBER_INTEGRATION: true }],
  ['native', { EMBER_NATIVE: true, WITH_EMBER_INTEGRATION: true }],
] as const) {
  describe(`Ember ${build}: a property bound to null or undefined`, () => {
    const dom = useRuntimeConstants(constants);

    for (const first of [null, undefined]) {
      test(`a first value of ${first} is not written`, () => {
        const form = dom.api.element('form') as HTMLElement;
        const writes = reflect(form, 'action');
        $prop(dom.api, form, 'action', cell<unknown>(first), []);
        expect(writes).toEqual([]);
        expect(form.hasAttribute('action')).toBe(false);
      });
    }

    test('an update to null or undefined assigns it and removes the attribute', () => {
      const url = cell<unknown>('/a');
      const form = dom.api.element('form') as HTMLElement;
      const writes = reflect(form, 'action');
      $prop(dom.api, form, 'action', url, []);
      expect(writes).toEqual(['/a']);
      expect(form.getAttribute('action')).toBe('/a');

      url.update(null);
      drain(url);
      expect(writes).toEqual(['/a', null]);
      expect(form.hasAttribute('action')).toBe(false);

      url.update('/b');
      drain(url);
      expect(form.getAttribute('action')).toBe('/b');

      url.update(undefined);
      drain(url);
      expect(writes).toEqual(['/a', null, '/b', undefined]);
      expect(form.hasAttribute('action')).toBe(false);
    });

    test('a value after a first value that was not written is written', () => {
      const url = cell<unknown>(null);
      const form = dom.api.element('form') as HTMLElement;
      const writes = reflect(form, 'action');
      $prop(dom.api, form, 'action', url, []);
      url.update('/a');
      drain(url);
      expect(writes).toEqual(['/a']);
      expect(form.getAttribute('action')).toBe('/a');
    });

    test('a value that did not change is not written again', () => {
      const url = cell<unknown>('/a');
      const form = dom.api.element('form') as HTMLElement;
      const writes = reflect(form, 'action');
      $prop(dom.api, form, 'action', url, []);
      url.update('/a');
      drain(url);
      expect(writes).toEqual(['/a']);
      url.update(null);
      drain(url);
      url.update(null);
      drain(url);
      expect(writes).toEqual(['/a', null]);
    });

    test('a constant null or undefined is not written', () => {
      for (const value of [null, undefined]) {
        const form = dom.api.element('form') as HTMLElement;
        const writes = reflect(form, 'action');
        $prop(dom.api, form, 'action', value, []);
        expect(writes).toEqual([]);
        expect(form.hasAttribute('action')).toBe(false);
      }
    });

    test('the value of an <input> / <textarea> stays a string', () => {
      for (const tag of ['input', 'textarea'] as const) {
        const value = cell<unknown>(null);
        const element = dom.api.element(tag) as HTMLInputElement;
        const removed = removals(element);
        $prop(dom.api, element, 'value', value, []);
        expect(element.value).toBe('');
        value.update('x');
        drain(value);
        expect(element.value).toBe('x');
        value.update(null);
        drain(value);
        expect(element.value).toBe('');
        expect(removed).toEqual([]);
      }
    });

    test("an <option>'s selected stays a plain write", () => {
      const selected = cell<unknown>(true);
      const option = dom.api.element('option') as HTMLElement;
      const writes = reflect(option, 'selected');
      const removed = removals(option);
      $prop(dom.api, option, 'selected', selected, []);
      expect(writes).toEqual([true]);
      selected.update(null);
      drain(selected);
      expect(writes).toHaveLength(2);
      expect(Boolean(writes[1])).toBe(false);
      expect(removed).toEqual([]);
    });
  });
}

describe('Ember compat: what the host makes null is no value', () => {
  const dom = useRuntimeConstants({ EMBER_NATIVE: false, WITH_EMBER_INTEGRATION: true });

  test('a property the host normalizes to null is removed and not written first', () => {
    falseIsNull();
    const url = cell<unknown>(false);
    const form = dom.api.element('form') as HTMLElement;
    const writes = reflect(form, 'action');
    $prop(dom.api, form, 'action', url, []);
    expect(writes).toEqual([]);
    expect(form.hasAttribute('action')).toBe(false);

    url.update('/a');
    drain(url);
    expect(form.getAttribute('action')).toBe('/a');

    url.update(false);
    drain(url);
    expect(writes).toEqual(['/a', null]);
    expect(form.hasAttribute('action')).toBe(false);
  });

  test('a constant the host normalizes to null is not written', () => {
    falseIsNull();
    const form = dom.api.element('form') as HTMLElement;
    const writes = reflect(form, 'action');
    $prop(dom.api, form, 'action', false, []);
    expect(writes).toEqual([]);
    expect(form.hasAttribute('action')).toBe(false);
  });
});

describe('Ember compat: a template property bound to null or undefined', () => {
  const compat = useEmberCompatRuntime();
  let savedHook: typeof HOST_HOOKS.normalizeAttrValue;
  const q = (selector: string) => compat.fixture.container.querySelector(selector)!;
  beforeEach(() => {
    savedHook = HOST_HOOKS.normalizeAttrValue;
  });
  afterEach(() => {
    registerHostHooks({ normalizeAttrValue: savedHook });
  });

  test('a first null leaves no attribute; an update to null or undefined removes it', async () => {
    const lang = cell<string | null | undefined>(null);
    compat.render(compileCompat('<div lang={{this.lang.value}}></div>'), { lang });
    const div = q('div');
    expect(div.hasAttribute('lang')).toBe(false);

    lang.update('en');
    await syncDom();
    expect(div.getAttribute('lang')).toBe('en');

    lang.update(null);
    await syncDom();
    expect(div.hasAttribute('lang')).toBe(false);

    lang.update('fr');
    await syncDom();
    expect(div.getAttribute('lang')).toBe('fr');

    lang.update(undefined);
    await syncDom();
    expect(div.hasAttribute('lang')).toBe(false);
    expect(q('div')).toBe(div);
  });

  test('<form action> the host makes null: no attribute, then the URL, then none', async () => {
    falseIsNull();
    const url = cell<string | false>(false);
    compat.render(compileCompat('<form action={{this.url.value}}></form>'), { url });
    const form = q('form');
    expect(form.hasAttribute('action')).toBe(false);

    url.update('/a');
    await syncDom();
    expect(form.getAttribute('action')).toBe('/a');

    url.update(false);
    await syncDom();
    expect(form.hasAttribute('action')).toBe(false);
    expect(q('form')).toBe(form);
  });
});

describe('standalone gxt: a property bound to null is written as an empty string', () => {
  const dom = useRuntimeConstants({ EMBER_NATIVE: false, WITH_EMBER_INTEGRATION: false });

  test('a first null and an update to null write ""', () => {
    const first = cell<unknown>(null);
    const form = dom.api.element('form') as HTMLElement;
    const writes = reflect(form, 'action');
    $prop(dom.api, form, 'action', first, []);
    expect(writes).toEqual(['']);

    const url = cell<unknown>('/a');
    const other = dom.api.element('form') as HTMLElement;
    const otherWrites = reflect(other, 'action');
    const removed = removals(other);
    $prop(dom.api, other, 'action', url, []);
    url.update(null);
    drain(url);
    expect(otherWrites).toEqual(['/a', '']);
    expect(other.getAttribute('action')).toBe('');
    expect(removed).toEqual([]);
  });
});
