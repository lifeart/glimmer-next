/**
 * The block of a dynamic component.
 *
 * `<this.Current>…</this.Current>` compiles to `$_dc(() => this.Current, …)`:
 * the invocation renders the component its value holds, with the block the
 * template passes. When the value changes to another definition, everything
 * the outgoing definition rendered is destroyed with it:
 *
 *   - the component, and the components of the block;
 *   - the control flow at the top of the block: the rows of a list and, in the
 *     Ember dialect, the branch of an `{{#if}}`. Such control flow takes the
 *     active render scope as its tree parent, which is the scope of the
 *     definition in place (under the Ember native runtime, the slot that
 *     definition renders the block in), not the scope the invocation is
 *     written in;
 *   - the modifiers of the block's elements.
 *
 * Nothing of it follows a value it read: a later change renders in the block
 * of the definition in place only. The same holds for what the definition
 * renders itself, a list of its own template included.
 *
 * Each test runs standalone, under the Ember compat runtime constants and
 * under the Ember native runtime (constants and dynamic-content binding).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from './__test-utils__/list-harness';
import { Component } from './component';
import { $template, COMPONENT_ID_PROPERTY, RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { cell } from './reactive';
import { template } from '../../plugins/runtime-compiler';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { registerDestructor } from './glimmer/destroyable';
import { setNativeContentBinding } from './native-content';
import { $_MANAGERS } from './manager-integration';
import { CHILD } from './tree';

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

// In the Ember dialect a modifier reaches the element through the host's
// modifier manager; here the manager installs a marked function on the
// element and gives back its teardown, as a standalone template calls it.
const MODIFIERS = new WeakSet<object>();

for (const mode of MODES) {
  describe(`the block of a dynamic component (${mode.name})`, () => {
    let fixture: DOMFixture;
    let savedConstants: RuntimeConstants;
    let savedModifierManager: typeof $_MANAGERS.modifier;
    let made: string[];
    let destroyed: string[];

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
      savedModifierManager = { ...$_MANAGERS.modifier };
      $_MANAGERS.modifier.canHandle = (value: unknown) =>
        typeof value === 'function' && MODIFIERS.has(value);
      $_MANAGERS.modifier.handle = ((
        install: (element: HTMLElement) => () => void,
        element: HTMLElement,
      ) => install(element)) as unknown as typeof $_MANAGERS.modifier.handle;
      fixture = createDOMFixture();
      setupRuntimeTemplateGlobals();
      made = [];
      destroyed = [];
    });

    afterEach(() => {
      fixture.cleanup();
      $_MANAGERS.modifier.canHandle = savedModifierManager.canHandle;
      $_MANAGERS.modifier.handle = savedModifierManager.handle;
      if (mode.native) {
        setNativeContentBinding(null);
      }
      runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
      runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
    });

    const compile = (tpl: string, scope: Record<string, unknown> = {}) =>
      template(tpl, { flags: mode.flags, scope });

    // A class component that records its creation and its destruction under
    // `name`.
    function counted(name: string, tpl: string, scope: Record<string, unknown> = {}) {
      const render = compile(tpl, scope);
      return class Counted extends Component {
        constructor(args: any) {
          super(args);
          made.push(name);
          registerDestructor(this, () => {
            destroyed.push(name);
          });
        }
        [$template] = render;
      };
    }

    // Two components that render their block in an element of their own.
    const shells = () => ({
      First: counted('First', '<section class="shell">{{yield}}</section>'),
      Second: counted('Second', '<article class="shell">{{yield}}</article>'),
    });

    function mount(tpl: string, scope: Record<string, unknown>) {
      const parent = new Component({});
      parent[RENDERED_NODES_PROPERTY] = [];
      addToTree(fixture.root, parent);
      const Root = counted('Root', tpl, scope);
      const rendered = $_c(Root as any, $_args({}, false, $_edp as any), parent);
      renderElement(fixture.api, parent, fixture.container, rendered);
      return {
        instance: rendered as unknown as Component<any>,
        destroy: () => destroyElementSync(parent, false, fixture.api),
      };
    }

    const count = (names: string[], name: string) => names.filter((entry) => entry === name).length;
    const all = (selector: string) => fixture.container.querySelectorAll(selector);
    const one = (selector: string) => fixture.container.querySelector(selector);

    // Standalone gxt: an {{#if}} is a tree child of the component whose
    // template holds it, in every block (control-flow/if.ts); its teardown
    // follows that component. In the Ember dialect it belongs to the render
    // scope it is rendered in, here the scope of the definition in place.
    const condition = mode.ember ? '{{#if shown.value}}<Inner />{{/if}}' : '';
    const inner = mode.ember ? 1 : 0;
    const text = mode.ember ? 'irrs' : 'rrs';

    for (const [kind, open, close] of [
      ['a path', '<current.value>', '</current.value>'],
      ['a {{#let}} binding', '{{#let current.value as |Current|}}<Current>', '</Current>{{/let}}'],
    ] as const) {
      test(`${kind}: a change of the definition renders the block again and destroys the earlier render`, async () => {
        const { First, Second } = shells();
        const current = cell<unknown>(First);
        const first = { id: 1 };
        const second = { id: 2 };
        const items = cell([first, second]);
        const shown = cell(true);
        const Sibling = counted('Sibling', '<i>s</i>');
        const Row = counted('Row', '<em>r</em>');
        const Inner = counted('Inner', '<b>i</b>');
        const root = mount(
          `${open}${condition}{{#each items.value as |item|}}<Row />{{/each}}<Sibling />${close}`,
          { current, Sibling, Row, Inner, items, shown },
        );
        expect(one('section.shell')!.textContent).toBe(text);
        expect(count(made, 'First')).toBe(1);
        expect(count(made, 'Sibling')).toBe(1);
        expect(count(made, 'Row')).toBe(2);
        expect(count(made, 'Inner')).toBe(inner);
        expect(destroyed).toEqual([]);

        current.update(Second);
        await settle();

        expect(all('section')).toHaveLength(0);
        expect(one('article.shell')!.textContent).toBe(text);
        expect(fixture.container.textContent).toBe(text);
        expect(all('i')).toHaveLength(1);
        expect(all('em')).toHaveLength(2);
        expect(count(made, 'Second')).toBe(1);
        expect(count(made, 'Sibling')).toBe(2);
        expect(count(made, 'Row')).toBe(4);
        expect(count(made, 'Inner')).toBe(2 * inner);
        expect(count(destroyed, 'First')).toBe(1);
        expect(count(destroyed, 'Sibling')).toBe(1);
        expect(count(destroyed, 'Row')).toBe(2);
        expect(count(destroyed, 'Inner')).toBe(inner);

        // The destroyed render is gone: what it read no longer renders anything.
        items.update([first, second, { id: 3 }]);
        await settle();
        expect(all('em')).toHaveLength(3);
        expect(count(made, 'Row')).toBe(5);
        expect(count(destroyed, 'Row')).toBe(2);
        if (mode.ember) {
          shown.update(false);
          await settle();
          expect(count(destroyed, 'Inner')).toBe(2);
          shown.update(true);
          await settle();
          expect(count(made, 'Inner')).toBe(3);
          expect(all('b')).toHaveLength(1);
        }

        // Every swap leaves the scope of one definition under the invocation.
        const scopes = CHILD.get(root.instance[COMPONENT_ID_PROPERTY])!.size;
        current.update(First);
        await settle();
        current.update(Second);
        await settle();
        expect(CHILD.get(root.instance[COMPONENT_ID_PROPERTY])!.size).toBe(scopes);
        expect(one('article.shell')!.textContent).toBe(mode.ember ? 'irrrs' : 'rrrs');
        expect(count(made, 'Row')).toBe(11);
        expect(count(destroyed, 'Row')).toBe(8);

        root.destroy();
        expect(count(destroyed, 'First')).toBe(2);
        expect(count(destroyed, 'Second')).toBe(2);
        expect(count(destroyed, 'Sibling')).toBe(4);
        expect(count(destroyed, 'Row')).toBe(11);
        expect(count(destroyed, 'Inner')).toBe(5 * inner);
        expect([...destroyed].sort()).toEqual([...made].sort());
        expect(all('article')).toHaveLength(0);
      });
    }

    test('the modifiers of the block are torn down with the definition that is replaced', async () => {
      const { First, Second } = shells();
      const current = cell<unknown>(First);
      const installed: string[] = [];
      const removed: string[] = [];
      const track = (element: HTMLElement) => {
        const place = element.parentElement?.tagName ?? element.tagName;
        installed.push(place);
        return () => {
          removed.push(place);
        };
      };
      MODIFIERS.add(track);
      const root = mount(
        '<current.value>{{#each items as |item|}}<u {{track}}>m</u>{{/each}}<p {{track}}>k</p></current.value>',
        { current, track, items: [{ id: 1 }] },
      );
      expect(one('section.shell')!.textContent).toBe('mk');
      expect(installed).toHaveLength(2);
      expect(removed).toEqual([]);

      current.update(Second);
      await settle();

      expect(one('article.shell')!.textContent).toBe('mk');
      expect(all('section')).toHaveLength(0);
      expect(installed).toHaveLength(4);
      expect(removed).toHaveLength(2);

      root.destroy();
      expect(removed).toHaveLength(4);
    });

    test('a definition that renders a list of its own: the next definition renders whole and is destroyed whole', async () => {
      const first = { id: 1 };
      const second = { id: 2 };
      const items = cell([first, second]);
      const Row = counted('Row', '<em>r</em>');
      const Sibling = counted('Sibling', '<i>s</i>');
      const scope = { items, Row, Sibling };
      const First = counted(
        'First',
        '<section>{{#each items.value as |item|}}<Row />{{/each}}<Sibling /></section>',
        scope,
      );
      const Second = counted(
        'Second',
        '<article>{{#each items.value as |item|}}<Row />{{/each}}<Sibling /></article>',
        scope,
      );
      const current = cell<unknown>(First);
      const root = mount('<current.value />', { current });
      expect(one('section')!.textContent).toBe('rrs');

      current.update(Second);
      await settle();
      expect(all('section')).toHaveLength(0);
      expect(one('article')!.textContent).toBe('rrs');
      expect(count(destroyed, 'Row')).toBe(2);
      expect(count(destroyed, 'Sibling')).toBe(1);

      items.update([first, second, { id: 3 }]);
      await settle();
      expect(one('article')!.textContent).toBe('rrrs');
      expect(count(made, 'Row')).toBe(5);

      root.destroy();
      expect([...destroyed].sort()).toEqual([...made].sort());
      expect(all('article')).toHaveLength(0);
    });

    test('an invocation whose value never changes renders its component and its block once', async () => {
      const { First } = shells();
      const Sibling = counted('Sibling', '<i>s</i>');
      const state = cell(0);
      const holder = { First };
      const root = mount('<holder.First><Sibling />{{state.value}}</holder.First>', {
        holder,
        Sibling,
        state,
      });
      expect(one('section.shell')!.textContent).toBe('s0');

      state.update(1);
      await settle();
      expect(one('section.shell')!.textContent).toBe('s1');
      expect([...made].sort()).toEqual(['First', 'Root', 'Sibling']);
      expect(destroyed).toEqual([]);

      root.destroy();
      expect([...destroyed].sort()).toEqual(['First', 'Root', 'Sibling']);
      expect(all('section')).toHaveLength(0);
    });
  });
}
