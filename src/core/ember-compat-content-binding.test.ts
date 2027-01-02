/**
 * Ember compat (WITH_EMBER_INTEGRATION without EMBER_NATIVE): a content
 * mustache gxt renders itself (the top level of a template or of a block)
 * reaches a dynamic-content binding the host registers (`contentBinding`).
 *
 * Glimmer renders a content-position `{{value}}` as what its value is (text, a
 * SafeString's HTML, a DOM node, a fragment's nodes) and re-decides on every
 * change. gxt's render-core consults a dynamic-content binding for every
 * reactive content value, but only the EMBER_NATIVE runtime could register
 * one, so in the compat build a content mustache outside an element stayed a
 * text binding: a SafeString rendered as escaped text, a value that started as
 * an object threw. A compat host now registers the binding with
 * `registerHostHooks({ contentBinding })` — gxt's own `bindNativeContent`, or
 * its own — without becoming the native runtime (`isNativeRuntime()` stays
 * false, so the native-only semantics keyed on it do not apply).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
// The compat test runtime (and with it the main entry) first: vite-node
// populates `export *` namespaces in import order (see
// plugins/__tests__/template-source.test.ts).
import { COMPAT_FLAGS, compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { compileTemplateSource } from '../../plugins/runtime-compiler';
import { $template, COMPONENT_ID_PROPERTY, RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { Component } from './component';
import { registerDestructorBatch } from './glimmer/destroyable';
import { destroyElementSync } from './destroy';
import { $_blk } from './static-block';
import { cId } from './tree';
import { cell } from './reactive';
import { syncDom } from './runtime';
import { isTagLike } from './shared';
import { bindNativeContent, $CONTENT_UNIT_SYMBOL } from './dom';
import { $_MANAGERS } from './manager-integration';
import { HOST_HOOKS, registerHostHooks } from './host-hooks';
import { isNativeRuntime, type NativeContentBinding } from './native-content';

class SafeString {
  constructor(readonly html: string) {}
  toHTML() {
    return this.html;
  }
  toString() {
    return this.html;
  }
}

// The HTML of the nodes of `parent` without comments (gxt marks blocks with
// comments), text escaped.
function htmlOf(parent: Node): string {
  let html = '';
  parent.childNodes.forEach((node) => {
    if (node.nodeType === 3) {
      html += (node.nodeValue ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    } else if (node.nodeType === 1) {
      const element = node as Element;
      const tag = element.localName;
      html += `<${tag}>${htmlOf(element)}</${tag}>`;
    }
  });
  return html;
}

function clearHooks() {
  delete (HOST_HOOKS as Record<string, unknown>).contentBinding;
  delete (HOST_HOOKS as Record<string, unknown>).classifyContent;
}

// What the Ember compat host registers: gxt's dynamic-content binding, with
// SafeStrings classified as trusted HTML.
function registerCompatContent() {
  registerHostHooks({
    contentBinding: bindNativeContent,
    classifyContent: (value) => (value instanceof SafeString ? 'html' : undefined),
  });
}

describe('Ember compat: a host content binding renders content outside an element', () => {
  const compat = useEmberCompatRuntime();
  beforeEach(clearHooks);
  afterEach(clearHooks);

  function html() {
    return htmlOf(compat.fixture.container);
  }

  function em(text: string) {
    const element = compat.fixture.document.createElement('em');
    element.textContent = text;
    return element;
  }

  function fragmentOf(...nodes: Node[]) {
    const fragment = compat.fixture.document.createDocumentFragment();
    for (const node of nodes) fragment.appendChild(node);
    return fragment;
  }

  async function assertContentKinds(state: ReturnType<typeof cell<unknown>>) {
    expect(html()).toBe('plain &lt;b&gt;text&lt;/b&gt;');

    state.update(new SafeString('<b>bold</b>'));
    await syncDom();
    expect(html()).toBe('<b>bold</b>');

    const node = em('node');
    state.update(node);
    await syncDom();
    expect(html()).toBe('<em>node</em>');
    expect(node.isConnected).toBe(true);

    state.update(fragmentOf(em('one'), em('two')));
    await syncDom();
    expect(html()).toBe('<em>one</em><em>two</em>');
    expect(node.isConnected).toBe(false);

    state.update('back to <i>text</i>');
    await syncDom();
    expect(html()).toBe('back to &lt;i&gt;text&lt;/i&gt;');

    state.update(null);
    await syncDom();
    expect(html()).toBe('');
  }

  test('at the top level of a template', async () => {
    registerCompatContent();
    const state = cell<unknown>('plain <b>text</b>');
    compat.render(compileCompat('{{state.value}}', { state }));
    await assertContentKinds(state);
  });

  test('at the top level of an {{#if}} block', async () => {
    registerCompatContent();
    const state = cell<unknown>('plain <b>text</b>');
    const show = cell(true);
    compat.render(compileCompat('{{#if show.value}}{{state.value}}{{/if}}', { state, show }));
    await assertContentKinds(state);
  });

  test('a yielded block param at the top level of the block', async () => {
    registerCompatContent();
    const state = cell<unknown>('plain <b>text</b>');
    const inner = compileCompat('{{yield @value}}');
    const Yield = function Yield() {
      return { [COMPONENT_ID_PROPERTY]: cId(), [$template]: inner };
    };
    compat.render(
      compileCompat('<Yield @value={{state.value}} as |value|>{{value}}</Yield>', { state, Yield }),
    );
    await assertContentKinds(state);
  });

  test('a value that starts as trusted HTML or a node is bound too', async () => {
    registerCompatContent();
    const state = cell<unknown>(new SafeString('<b>first</b>'));
    const node = em('const');
    compat.render(compileCompat('{{state.value}}|{{node}}', { state, node }));
    expect(html()).toBe('<b>first</b>|<em>const</em>');
    state.update('text');
    await syncDom();
    expect(html()).toBe('text|<em>const</em>');
  });

  test('a content unit is marked; the render node of an invocation is not', () => {
    // What the host component manager renders, as a content value and invoked.
    const Content = { kind: 'a content value' };
    const Invoked = { kind: 'an invoked component' };
    const contexts = new Map<unknown, Array<Record<symbol, unknown>>>([
      [Content, []],
      [Invoked, []],
    ]);
    const saved = { ...$_MANAGERS.component };
    $_MANAGERS.component.canHandle = (value: unknown) => contexts.has(value);
    $_MANAGERS.component.handle = ((value: unknown, _args: unknown, _fw: unknown, ctx: never) => {
      contexts.get(value)!.push(ctx);
      return em('rendered');
    }) as unknown as typeof $_MANAGERS.component.handle;
    registerHostHooks({
      contentBinding: bindNativeContent,
      classifyContent: (value) => (value === Content ? 'component' : undefined),
    });
    try {
      const inner = compileCompat('{{yield}}');
      const Yield = function Yield() {
        return { [COMPONENT_ID_PROPERTY]: cId(), [$template]: inner };
      };
      const state = cell<unknown>(Content);
      compat.render(
        compileCompat('{{state.value}}|<Invoked />|<Yield><Invoked /></Yield>', {
          state,
          Invoked,
          Yield,
        }),
      );
      expect(html()).toBe('<em>rendered</em>|<em>rendered</em>|<em>rendered</em>');
      expect(contexts.get(Content)!.map((ctx) => ctx[$CONTENT_UNIT_SYMBOL])).toEqual([true]);
      // One of these is a slot's node, which has the shape of a content unit.
      expect(contexts.get(Invoked)!.map((ctx) => ctx[$CONTENT_UNIT_SYMBOL])).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      $_MANAGERS.component.canHandle = saved.canHandle;
      $_MANAGERS.component.handle = saved.handle;
    }
  });

  // A list row that is one element is built from a static block: the
  // element's markup, cloned, with the row's values set in its slots
  // (`StaticBlock.create`, which a list calls with the row's render context).
  // The sole `{{value}}` of an element is a text slot. While its value is text
  // it is a text binding on the element; the first value that is no text
  // hands it over to the host's content binding.
  describe('the text slot of a static block row', () => {
    const ROW = '{{#each rows.value as |row|}}<em>{{row.v.value}}</em>{{/each}}';
    // How often the host's content binding was created and unbound.
    let bound: number;
    let unbound: number;

    function registerCountingContent() {
      registerHostHooks({
        contentBinding: (api, treeParent, owner, textNode, f) => {
          bound++;
          const unbind = bindNativeContent(api, treeParent, owner, textNode, f);
          return () => {
            unbound++;
            unbind();
          };
        },
        classifyContent: (value) =>
          value instanceof SafeString
            ? 'html'
            : typeof value === 'function' && (value as { isHelper?: boolean }).isHelper
              ? 'helper'
              : undefined,
      });
    }

    beforeEach(() => {
      bound = 0;
      unbound = 0;
    });

    // A row of `ROW` with `value` in its text slot, as a list builds it and
    // inserts it: its element, and the teardown of the row's render context.
    function row(value: () => unknown, ctx: boolean = true) {
      const block = $_blk('<em></em>', [{ p: [], k: 'text' }]);
      const destructors: Array<() => void> = [];
      const context = new Component({});
      context[RENDERED_NODES_PROPERTY] = [];
      addToTree(compat.fixture.root, context);
      const element = (
        ctx
          ? block.create(compat.fixture.api, [value], destructors, context)
          : block.create(compat.fixture.api, [value], destructors)
      ) as Element;
      registerDestructorBatch(context, destructors);
      compat.fixture.container.appendChild(element);
      return {
        element,
        destroy: () => destroyElementSync(context, false, compat.fixture.api),
      };
    }

    // The one text node `textContent` made, and nothing else.
    function isPlainText(element: Element, text: string) {
      expect(element.childNodes.length).toBe(1);
      expect(element.firstChild!.nodeType).toBe(3);
      expect(element.textContent).toBe(text);
    }

    test('a compat build emits the row as a static block with a text slot', () => {
      const { source, errors } = compileTemplateSource(ROW, {
        flags: { ...COMPAT_FLAGS, FORCE_SYNC_LIST: true },
        bindings: new Set(['rows']),
      });
      expect(errors).toHaveLength(0);
      expect(source).toContain('$_blk("<em></em>", [{ p: [], k: "text" }])');
    });

    test('text stays a text binding on the element: no node of its own, no content binding', async () => {
      registerCountingContent();
      const value = cell<unknown>('one');
      const { element } = row(() => value.value);
      isPlainText(element, 'one');

      for (const next of ['two', 3, true, '<b>not html</b>']) {
        value.update(next);
        await syncDom();
        isPlainText(element, String(next));
      }
      value.update(null);
      await syncDom();
      expect(element.textContent).toBe('');
      value.update('back');
      await syncDom();
      isPlainText(element, 'back');
      expect(bound).toBe(0);
    });

    test('text, then trusted HTML, a node and a helper, then text: the slot is handed over once', async () => {
      registerCountingContent();
      const value = cell<unknown>('text');
      const { element } = row(() => value.value);
      isPlainText(element, 'text');
      expect(bound).toBe(0);

      value.update(new SafeString('<b>bold</b>'));
      await syncDom();
      expect(htmlOf(element)).toBe('<b>bold</b>');
      expect(bound).toBe(1);

      const node = em('node');
      value.update(node);
      await syncDom();
      expect(htmlOf(element)).toBe('<em>node</em>');
      expect(element.firstElementChild).toBe(node);

      value.update(Object.assign(() => 'from helper', { isHelper: true }));
      await syncDom();
      expect(htmlOf(element)).toBe('from helper');
      expect(node.isConnected).toBe(false);

      value.update('text again');
      await syncDom();
      expect(htmlOf(element)).toBe('text again');

      value.update(new SafeString('<u>html again</u>'));
      await syncDom();
      expect(htmlOf(element)).toBe('<u>html again</u>');
      expect(bound).toBe(1);
    });

    test('a first value that is no text is handed over at once, and read once', () => {
      registerCountingContent();
      const value = cell<unknown>(new SafeString('<b>bold</b>'));
      let reads = 0;
      const { element } = row(() => {
        reads++;
        return value.value;
      });
      expect(htmlOf(element)).toBe('<b>bold</b>');
      expect(bound).toBe(1);
      expect(reads).toBe(1);
    });

    test('a constant: trusted HTML is rendered, text is the element\'s text, a list is its text', () => {
      registerCountingContent();
      const html = new SafeString('<b>bold</b>');
      expect(htmlOf(row(() => html).element)).toBe('<b>bold</b>');
      expect(bound).toBe(1);
      isPlainText(row(() => 'text').element, 'text');
      const list = ['a', 'b'];
      expect(row(() => list).element.textContent).toBe('a,b');
      expect(bound).toBe(1);
    });

    test('the handed-over binding is unbound with the row', async () => {
      registerCountingContent();
      const value = cell<unknown>('text');
      const { element, destroy } = row(() => value.value);
      value.update(new SafeString('<b>bold</b>'));
      await syncDom();
      expect(htmlOf(element)).toBe('<b>bold</b>');
      expect([bound, unbound]).toEqual([1, 0]);

      destroy();
      expect([bound, unbound]).toEqual([1, 1]);
      value.update('after');
      await syncDom();
      expect(htmlOf(element)).not.toContain('after');
    });

    test('control: without the row\'s context trusted HTML is its text', () => {
      registerCountingContent();
      const html = cell<unknown>(new SafeString('<b>bold</b>'));
      expect(htmlOf(row(() => html.value, false).element)).toBe('&lt;b&gt;bold&lt;/b&gt;');
      expect(bound).toBe(0);
    });

    test('without a host content binding text is the element\'s text, as before', async () => {
      const value = cell<unknown>('text');
      const { element } = row(() => value.value);
      isPlainText(element, 'text');
      value.update('more <b>text</b>');
      await syncDom();
      isPlainText(element, 'more <b>text</b>');
    });
  });

  test('the binding gets the content formula and applies the value read on creation', async () => {
    const calls: string[] = [];
    const seen: unknown[] = [];
    const recording: NativeContentBinding = (api, treeParent, owner, textNode, f) => {
      seen.push(f);
      return bindNativeContent(api, treeParent, owner, textNode, f);
    };
    registerHostHooks({ contentBinding: recording });
    const state = cell('a');
    const hello = (value: string) => {
      calls.push(value);
      return `[${value}]`;
    };
    compat.render(compileCompat('{{(hello state.value)}}', { hello, state }));
    expect(seen).toHaveLength(1);
    expect(isTagLike(seen[0])).toBe(true);
    expect(html()).toBe('[a]');
    expect(calls).toEqual(['a']);
    state.update('b');
    await syncDom();
    expect(html()).toBe('[b]');
    expect(calls).toEqual(['a', 'b']);
  });

  test('a host content binding does not make the runtime the native one', () => {
    registerCompatContent();
    expect(isNativeRuntime()).toBe(false);
  });

  test('without a host binding a content mustache stays a text binding', async () => {
    const state = cell<unknown>('plain');
    compat.render(compileCompat('{{state.value}}', { state }));
    state.update(new SafeString('<b>bold</b>'));
    await syncDom();
    expect(html()).toBe('&lt;b&gt;bold&lt;/b&gt;');
  });
});

describe('standalone gxt: the host content binding is not consulted', () => {
  const runtime = globalThis as unknown as { WITH_EMBER_INTEGRATION: boolean };
  const compat = useEmberCompatRuntime();
  // After the compat runtime's own `beforeEach` (registered first), which
  // restores the constant after the test.
  beforeEach(() => {
    clearHooks();
    runtime.WITH_EMBER_INTEGRATION = false;
  });
  afterEach(clearHooks);

  test('a registered contentBinding is ignored', async () => {
    let called = false;
    registerHostHooks({
      contentBinding: (api, treeParent, owner, textNode, f) => {
        called = true;
        return bindNativeContent(api, treeParent, owner, textNode, f);
      },
    });
    const state = cell<unknown>('plain');
    compat.render(compileCompat('{{state.value}}', { state }));
    state.update(new SafeString('<b>bold</b>'));
    await syncDom();
    expect(called).toBe(false);
    expect(compat.fixture.container.textContent).toBe('<b>bold</b>');
  });
});
