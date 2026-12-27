/**
 * The block of a dynamic element.
 *
 * `{{#let (element tag) as |Tag|}}<Tag>{{yield}}</Tag>{{/let}}` compiles to a
 * wrapper component whose element gets the block as a thunk child,
 * `$_tag(tag, fw, this, [() => $_slot('default', …, this)])`. The thunk is a
 * renderable: it is evaluated in a formula, which tracks what the block reads
 * while it renders (a value a component of the block reads while it is
 * constructed; under the Ember native runtime, every binding of the block).
 *
 *   - The block is rendered once. A change of a value it read updates the
 *     bindings that read it and renders nothing a second time.
 *   - A change of the tag name renders the element and its block again and
 *     destroys the earlier render: its components, its modifiers, its DOM.
 *   - The element keeps the invocation's attributes and modifiers
 *     (`...attributes`), also after a change of the tag name.
 *
 * Each test runs standalone, under the Ember compat runtime constants and
 * under the Ember native runtime (constants and dynamic-content binding).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from './__test-utils__/list-harness';
import { Component } from './component';
import { $template, RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { cell, relatedTags } from './reactive';
import { template } from '../../plugins/runtime-compiler';
import { resolveRenderable } from './root';
import { syncDom } from './runtime';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { registerDestructor } from './glimmer/destroyable';
import { setNativeContentBinding } from './native-content';
import { $_MANAGERS } from './manager-integration';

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
  describe(`the block of a dynamic element (${mode.name})`, () => {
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
    // `name`; `onCreate` runs in its constructor.
    function counted(
      name: string,
      tpl: string,
      scope: Record<string, unknown> = {},
      onCreate: () => void = () => {},
    ) {
      const render = compile(tpl, scope);
      return class Counted extends Component {
        constructor(args: any) {
          super(args);
          made.push(name);
          onCreate();
          registerDestructor(this, () => {
            destroyed.push(name);
          });
        }
        [$template] = render;
      };
    }

    // The wrapper an addon writes: the block in an element named by `tag`
    // (a template expression), with the invocation's attributes.
    const wrapper = (tag: string, scope: Record<string, unknown> = {}) =>
      compile(
        `{{#let (element ${tag}) as |Tag|}}<Tag class="wrapper" ...attributes>{{yield}}</Tag>{{/let}}`,
        scope,
      );

    function mount(tpl: string, scope: Record<string, unknown>) {
      const parent = new Component({});
      parent[RENDERED_NODES_PROPERTY] = [];
      addToTree(fixture.root, parent);
      const Root = counted('Root', tpl, scope);
      const rendered = $_c(Root as any, $_args({}, false, $_edp as any), parent);
      renderElement(fixture.api, parent, fixture.container, rendered);
      return {
        destroy: () => destroyElementSync(parent, false, fixture.api),
      };
    }

    const count = (names: string[], name: string) =>
      names.filter((entry) => entry === name).length;
    const all = (selector: string) => fixture.container.querySelectorAll(selector);
    const one = (selector: string) => fixture.container.querySelector(selector);

    for (const [kind, tagExpression] of [
      ['a literal tag name', '"section"'],
      ['a bound tag name', 'tag.value'],
    ] as const) {
      test(`${kind}: a value a component of the block read in its constructor changes`, async () => {
        const tag = cell('section');
        const state = cell(0);
        const Wrapper = wrapper(tagExpression, { tag });
        const Sibling = counted('Sibling', '<i>s</i>');
        const Reader = counted('Reader', '<b>r</b>', {}, () => {
          // Read while the component is constructed.
          void state.value;
        });
        const root = mount('<Wrapper><Sibling /><Reader /></Wrapper>', {
          Wrapper,
          Sibling,
          Reader,
        });
        const element = one('section.wrapper');
        expect(element).not.toBeNull();
        expect(element!.textContent).toBe('sr');
        expect(made).toEqual(['Root', 'Sibling', 'Reader']);

        state.update(1);
        await settle();
        state.update(2);
        await settle();

        expect(made).toEqual(['Root', 'Sibling', 'Reader']);
        expect(destroyed).toEqual([]);
        expect(one('section.wrapper')).toBe(element);
        expect(element!.textContent).toBe('sr');
        expect(all('i')).toHaveLength(1);

        root.destroy();
        expect([...destroyed].sort()).toEqual(['Reader', 'Root', 'Sibling']);
        expect(all('section')).toHaveLength(0);
      });

      test(`${kind}: the condition of an {{#if}} in the block changes`, async () => {
        const tag = cell('section');
        const shown = cell(false);
        const Wrapper = wrapper(tagExpression, { tag });
        const Sibling = counted('Sibling', '<i>s</i>');
        const Inner = counted('Inner', '<b>yes</b>');
        const root = mount(
          '<Wrapper><Sibling />{{#if shown.value}}<Inner />{{else}}<u>no</u>{{/if}}</Wrapper>',
          { Wrapper, Sibling, Inner, shown },
        );
        const element = one('section.wrapper');
        expect(element!.textContent).toBe('sno');

        shown.update(true);
        await settle();
        expect(element!.textContent).toBe('syes');
        expect(made).toEqual(['Root', 'Sibling', 'Inner']);

        shown.update(false);
        await settle();
        expect(element!.textContent).toBe('sno');
        expect(destroyed).toEqual(['Inner']);

        shown.update(true);
        await settle();
        expect(element!.textContent).toBe('syes');
        expect(made).toEqual(['Root', 'Sibling', 'Inner', 'Inner']);
        expect(one('section.wrapper')).toBe(element);
        expect(all('i')).toHaveLength(1);

        root.destroy();
        expect(count(destroyed, 'Sibling')).toBe(1);
        expect(count(destroyed, 'Inner')).toBe(2);
      });
    }

    test('a change of the tag name renders the block again and destroys the earlier render', async () => {
      const tag = cell('section');
      const first = { id: 1 };
      const second = { id: 2 };
      const items = cell([first, second]);
      const shown = cell(true);
      const Wrapper = wrapper('tag.value', { tag });
      const Sibling = counted('Sibling', '<i>s</i>');
      const Row = counted('Row', '<em>r</em>');
      const Inner = counted('Inner', '<b>i</b>');
      // Standalone gxt: an {{#if}} is a tree child of the component whose
      // template holds it, in every block (control-flow/if.ts); its teardown
      // follows that component. In the Ember dialect it belongs to the render
      // scope it is rendered in, here the element's.
      const condition = mode.ember ? '{{#if shown.value}}<Inner />{{/if}}' : '';
      const root = mount(
        `<Wrapper><Sibling />${condition}{{#each items.value as |item|}}<Row />{{/each}}</Wrapper>`,
        { Wrapper, Sibling, Row, Inner, items, shown },
      );
      const inner = mode.ember ? 1 : 0;
      const text = mode.ember ? 'sirr' : 'srr';
      expect(one('section.wrapper')!.textContent).toBe(text);
      expect(count(made, 'Sibling')).toBe(1);
      expect(count(made, 'Row')).toBe(2);
      expect(count(made, 'Inner')).toBe(inner);

      tag.update('article');
      await settle();

      expect(all('section')).toHaveLength(0);
      expect(one('article.wrapper')!.textContent).toBe(text);
      expect(all('i')).toHaveLength(1);
      expect(all('em')).toHaveLength(2);
      expect(count(made, 'Sibling')).toBe(2);
      expect(count(made, 'Row')).toBe(4);
      expect(count(made, 'Inner')).toBe(2 * inner);
      expect(count(destroyed, 'Sibling')).toBe(1);
      expect(count(destroyed, 'Row')).toBe(2);
      expect(count(destroyed, 'Inner')).toBe(inner);

      // The destroyed render is gone: what it read no longer renders anything.
      items.update([first, second, { id: 3 }]);
      await settle();
      expect(all('em')).toHaveLength(3);
      expect(count(made, 'Row')).toBe(5);
      if (mode.ember) {
        shown.update(false);
        await settle();
        shown.update(true);
        await settle();
        expect(count(made, 'Inner')).toBe(3);
        expect(count(destroyed, 'Inner')).toBe(2);
        expect(all('b')).toHaveLength(1);
      }

      root.destroy();
      expect(count(destroyed, 'Sibling')).toBe(2);
      expect(count(destroyed, 'Row')).toBe(5);
      expect(count(destroyed, 'Inner')).toBe(3 * inner);
      expect(all('article')).toHaveLength(0);
    });

    test('a tag binding that is evaluated again and gives the same name keeps the element and its block', async () => {
      const tag = cell('section');
      const revision = cell(0);
      const names = {
        get current() {
          void revision.value;
          return tag.value;
        },
      };
      const Wrapper = wrapper('names.current', { names });
      const Sibling = counted('Sibling', '<i>s</i>');
      mount('<Wrapper><Sibling /></Wrapper>', { Wrapper, Sibling });
      const element = one('section.wrapper');

      revision.update(1);
      await settle();

      expect(one('section.wrapper')).toBe(element);
      expect(made).toEqual(['Root', 'Sibling']);
      expect(destroyed).toEqual([]);
    });

    test('the empty tag name renders the block alone, and a change to and from it destroys the earlier render', async () => {
      const tag = cell('');
      const Wrapper = wrapper('tag.value', { tag });
      const Sibling = counted('Sibling', '<i>s</i>');
      mount('<p><Wrapper><Sibling /></Wrapper></p>', { Wrapper, Sibling });
      expect(all('p > i')).toHaveLength(1);
      expect(one('p')!.children).toHaveLength(1);
      expect(one('p')!.textContent).toBe('s');

      tag.update('section');
      await settle();
      expect(all('p > section.wrapper > i')).toHaveLength(1);
      expect(one('p')!.children).toHaveLength(1);
      expect(one('p')!.textContent).toBe('s');
      expect(count(made, 'Sibling')).toBe(2);
      expect(count(destroyed, 'Sibling')).toBe(1);

      tag.update('');
      await settle();
      expect(all('section')).toHaveLength(0);
      expect(all('p > i')).toHaveLength(1);
      expect(one('p')!.children).toHaveLength(1);
      expect(one('p')!.textContent).toBe('s');
      expect(count(made, 'Sibling')).toBe(3);
      expect(count(destroyed, 'Sibling')).toBe(2);
    });

    test('nested dynamic elements', async () => {
      const outerTag = cell('section');
      const innerTag = cell('div');
      const state = cell(0);
      const Outer = wrapper('outerTag.value', { outerTag });
      const Inner = wrapper('innerTag.value', { innerTag });
      const Sibling = counted('Sibling', '<i>s</i>');
      const Reader = counted('Reader', '<b>r</b>', {}, () => {
        void state.value;
      });
      const root = mount('<Outer><Sibling /><Inner><Reader /></Inner></Outer>', {
        Outer,
        Inner,
        Sibling,
        Reader,
      });
      expect(one('section.wrapper > div.wrapper')!.textContent).toBe('r');
      expect(made).toEqual(['Root', 'Sibling', 'Reader']);

      // A value read in the inner block.
      state.update(1);
      await settle();
      expect(made).toEqual(['Root', 'Sibling', 'Reader']);
      expect(destroyed).toEqual([]);

      // The inner tag name: the inner block only.
      innerTag.update('span');
      await settle();
      expect(one('section.wrapper > span.wrapper')!.textContent).toBe('r');
      expect(all('div')).toHaveLength(0);
      expect(made).toEqual(['Root', 'Sibling', 'Reader', 'Reader']);
      expect(destroyed).toEqual(['Reader']);

      // The outer tag name: both blocks.
      outerTag.update('article');
      await settle();
      expect(one('article.wrapper > span.wrapper')!.textContent).toBe('r');
      expect(all('section')).toHaveLength(0);
      expect(all('i')).toHaveLength(1);
      expect(all('b')).toHaveLength(1);
      expect(count(made, 'Sibling')).toBe(2);
      expect(count(made, 'Reader')).toBe(3);
      expect(count(destroyed, 'Sibling')).toBe(1);
      expect(count(destroyed, 'Reader')).toBe(2);

      // The inner element of the new outer render follows its tag name.
      innerTag.update('div');
      await settle();
      expect(one('article.wrapper > div.wrapper')!.textContent).toBe('r');
      expect(all('span')).toHaveLength(0);
      expect(count(made, 'Reader')).toBe(4);
      expect(count(destroyed, 'Reader')).toBe(3);

      root.destroy();
      expect(count(destroyed, 'Sibling')).toBe(2);
      expect(count(destroyed, 'Reader')).toBe(4);
    });

    test('the element has the attributes and the modifiers of the invocation, also after a change of the tag name', async () => {
      const tag = cell('section');
      const state = cell('a');
      const installed: string[] = [];
      const removed: string[] = [];
      const track = (element: HTMLElement) => {
        installed.push(element.tagName);
        return () => {
          removed.push(element.tagName);
        };
      };
      MODIFIERS.add(track);
      const Wrapper = wrapper('tag.value', { tag });
      const Sibling = counted('Sibling', '<i>s</i>');
      const root = mount(
        '<Wrapper class="extra" data-state={{state.value}} {{track}}><Sibling /></Wrapper>',
        { Wrapper, Sibling, state, track },
      );
      const section = one('section')!;
      expect(section.classList.contains('wrapper')).toBe(true);
      expect(section.classList.contains('extra')).toBe(true);
      expect(section.getAttribute('data-state')).toBe('a');
      expect(installed).toEqual(['SECTION']);

      // A bound attribute follows its value on the same element.
      state.update('b');
      await settle();
      expect(one('section')).toBe(section);
      expect(section.getAttribute('data-state')).toBe('b');
      expect(installed).toEqual(['SECTION']);
      expect(removed).toEqual([]);
      expect(made).toEqual(['Root', 'Sibling']);

      tag.update('article');
      await settle();
      const article = one('article')!;
      expect(all('section')).toHaveLength(0);
      expect(article.classList.contains('wrapper')).toBe(true);
      expect(article.classList.contains('extra')).toBe(true);
      expect(article.getAttribute('data-state')).toBe('b');
      expect(installed).toEqual(['SECTION', 'ARTICLE']);
      expect(removed).toEqual(['SECTION']);

      state.update('c');
      await settle();
      expect(article.getAttribute('data-state')).toBe('c');
      expect(installed).toEqual(['SECTION', 'ARTICLE']);

      root.destroy();
      expect(removed).toEqual(['SECTION', 'ARTICLE']);
    });

    test('a change to an invalid tag name leaves the element and its block as they are', async () => {
      const tag = cell<unknown>('section');
      const Wrapper = wrapper('tag.value', { tag });
      const Sibling = counted('Sibling', '<i>s</i>');
      const root = mount('<Wrapper><Sibling /></Wrapper>', { Wrapper, Sibling });
      const element = one('section.wrapper');

      // The build for the new name throws (the binding's update reports it).
      tag.update(null);
      await settle();

      expect(one('section.wrapper')).toBe(element);
      expect(all('i')).toHaveLength(1);
      expect(made).toEqual(['Root', 'Sibling']);
      expect(destroyed).toEqual([]);

      root.destroy();
      expect([...destroyed].sort()).toEqual(['Root', 'Sibling']);
    });
  });
}

describe('a renderable that gives a render-tree node', () => {
  test('is evaluated once: no formula stays subscribed to what it read', async () => {
    const state = cell(0);
    const node = { [RENDERED_NODES_PROPERTY]: [] };
    let calls = 0;
    const value = resolveRenderable(() => {
      calls++;
      void state.value;
      return node;
    });
    expect(value).toBe(node);
    expect(calls).toBe(1);
    expect(relatedTags.get(state.id)).toBeUndefined();

    state.update(1);
    await syncDom();
    expect(calls).toBe(1);
  });
});
