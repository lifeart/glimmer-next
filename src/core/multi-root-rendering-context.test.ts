/**
 * The dom api of a render context on a page with several roots.
 *
 * `initDOM` has a fast path: one dom api for every render context. It is right
 * only while every live context has that api, so it is on while every live
 * root provides the same one (the roots of a document share the default api)
 * and no other context provides one (a namespace provider, a nested renderer).
 * Otherwise each context resolves its own: an element created in an `<svg>` of
 * one root is an SVG element whichever root rendered last.
 *
 * Templates are compiled with the native flags and bound to the main entry,
 * as in in-element-render-node.test.ts.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as main from './index';
import { COMPONENT_ID_PROPERTY, $template } from './shared';
import { $SELF } from './self';
import { cId } from './tree';
import { Root, bindNativeContent } from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { destroyElementSync } from './destroy';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { setNativeContentBinding } from './native-content';
import {
  cleanupFastContext,
  initDOM,
  provideContext,
  snapshotRenderingContext,
  RENDERING_CONTEXT,
} from './context';
import { SVGBrowserDOMApi } from './svg-api';
import { NS_HTML, NS_SVG } from './namespaces';
import { compileTemplateSource } from '../../plugins/runtime-compiler';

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

// A component that renders `tpl` with `self` as its `this`.
function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

describe('the dom api of a render context with several roots', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;

  // A new HTML element in the document.
  function target(): HTMLElement {
    return fixture.container.appendChild(fixture.document.createElement('div'));
  }

  // Render `tpl` as a root of its own into `element`.
  function renderRoot(tpl: unknown, element: Element, root = new Root(fixture.document)): Root {
    main.renderComponent(tpl as never, {
      owner: root as never,
      element: element as never,
      nextSibling: null,
    });
    return root;
  }

  function destroyRoot(root: Root) {
    destroyElementSync(root as never, false, initDOM(root));
  }

  async function set(obj: Record<string, unknown>, key: string, value: unknown) {
    obj[key] = value;
    dirtyCell(tagFor(obj, key));
    await syncDom();
  }

  const fast = () => snapshotRenderingContext().fast;

  beforeEach(() => {
    savedConstants = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    fixture = createDOMFixture();
    // The fixture's own root is not one of the roots of these tests.
    cleanupFastContext();
    setNativeContentBinding(bindNativeContent);
  });

  afterEach(() => {
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  test('an <svg> of one root keeps its namespace when another root is rendered after it', async () => {
    const state = { show: false };
    const first = target();
    const second = target();
    renderRoot(
      withSelf(compileNative('<svg>{{#if this.show}}<circle />{{/if}}</svg>'), state),
      first,
    );
    renderRoot(withSelf(compileNative('<p></p>{{#if this.show}}<i></i>{{/if}}'), state), second);

    await set(state, 'show', true);
    expect(first.querySelector('circle')!.namespaceURI).toBe(NS_SVG);
    expect(second.querySelector('i')!.namespaceURI).toBe(NS_HTML);
  });

  test('the roots of a document share the default dom api, and the fast path stays on', () => {
    const first = renderRoot(compileNative('<p></p>'), target());
    expect(fast()).toBe(initDOM(first));

    const second = renderRoot(compileNative('<p></p>'), target());
    expect(initDOM(second)).toBe(initDOM(first));
    expect(fast()).toBe(initDOM(first));

    destroyRoot(second);
    expect(fast()).toBe(initDOM(first));
  });

  test('the fast path is off while a namespace provider is rendered, and on again after', async () => {
    const state = { show: true };
    const root = renderRoot(
      withSelf(compileNative('<p></p>{{#if this.show}}<svg><g></g></svg>{{/if}}'), state),
      target(),
    );
    expect(fast()).toBe(null);

    await set(state, 'show', false);
    expect(fast()).toBe(initDOM(root));

    await set(state, 'show', true);
    expect(fast()).toBe(null);
    expect(fixture.container.querySelector('g')!.namespaceURI).toBe(NS_SVG);
  });

  test('roots with different dom apis: each context resolves its own, also after an update', async () => {
    const state = { show: false };
    const html = target();
    const svg = fixture.container.appendChild(
      fixture.document.createElementNS(NS_SVG, 'svg'),
    ) as unknown as Element;
    const htmlRoot = renderRoot(
      withSelf(compileNative('<p></p>{{#if this.show}}<i></i>{{/if}}'), state),
      html,
    );
    expect(fast()).toBe(initDOM(htmlRoot));

    // A root that is given a dom api of its own keeps it.
    const svgRoot = new Root(fixture.document);
    const svgApi = new SVGBrowserDOMApi(fixture.document);
    provideContext(svgRoot, RENDERING_CONTEXT, svgApi);
    renderRoot(withSelf(compileNative('<g></g>{{#if this.show}}<rect />{{/if}}'), state), svg, svgRoot);
    expect(initDOM(svgRoot)).toBe(svgApi);
    expect(fast()).toBe(null);
    expect(svg.querySelector('g')!.namespaceURI).toBe(NS_SVG);

    await set(state, 'show', true);
    expect(html.querySelector('i')!.namespaceURI).toBe(NS_HTML);
    expect(svg.querySelector('rect')!.namespaceURI).toBe(NS_SVG);

    // With the other root gone, every live context has one api again.
    destroyRoot(svgRoot);
    expect(fast()).toBe(initDOM(htmlRoot));
  });

  test('cleanupFastContext forgets the live roots: the next root starts the fast path anew', () => {
    const first = renderRoot(compileNative('<p></p>'), target());
    cleanupFastContext();
    expect(fast()).toBe(null);

    const second = renderRoot(compileNative('<p></p>'), target());
    expect(fast()).toBe(initDOM(second));
    // The forgotten root's teardown does not touch the new record.
    destroyRoot(first);
    expect(fast()).toBe(initDOM(second));
  });
});
