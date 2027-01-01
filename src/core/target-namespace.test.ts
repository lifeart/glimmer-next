/**
 * The namespace of the elements at the top of a template is the one of the
 * element they are inserted into, when that element is outside the template:
 * the target of `renderComponent`, and under the Ember native runtime the
 * destination of an `{{#in-element}}`.
 *
 * A template names the namespace of its elements from its own tags (`<svg>`,
 * `<math>`, `<foreignObject>` render a namespace provider), so its first
 * elements are created by the dom api in effect where it renders. `domApiFor`
 * picks that api for a parent element, as the HTML parser decides the
 * namespace of its children: SVG in an `<svg>`, MathML in a `<math>`, HTML in
 * an HTML element and in an HTML integration point.
 *
 * Under the Ember native runtime `domApiFor` answers with the SVG or MathML
 * api when the foreign dom api is registered (`@lifeart/gxt/foreign-dom`,
 * which the runtime compiler these tests compile with imports). The last
 * block is a build where no module registered it.
 *
 * Templates are compiled with the native flags and bound to the main entry,
 * with the native dynamic-content binding registered, as in
 * in-element-render-node.test.ts.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as main from './index';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from './shared';
import { $SELF } from './self';
import { cId } from './tree';
import { $_c, $_args, $_edp, Root, bindNativeContent } from './dom';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { tagFor, dirtyCell } from './tags';
import { syncDom } from './runtime';
import { setNativeContentBinding } from './native-content';
import { domApiFor, registerForeignDomApi } from './provider';
import { foreignDomApiFor } from './foreign-api';
import { HTMLBrowserDOMApi } from './dom-api';
import { NS_HTML, NS_MATHML, NS_SVG } from './namespaces';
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

const NAMES: Record<string, string> = {
  [NS_HTML]: 'html',
  [NS_SVG]: 'svg',
  [NS_MATHML]: 'mathml',
};

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

function compileNative(tpl: string, scope: Record<string, unknown> = {}) {
  const bindings = new Set(Object.keys(scope));
  const { source, scopeNames, errors } = compileTemplateSource(tpl, { flags: FLAGS, bindings });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  const names = [...scopeNames, ...bindings];
  // eslint-disable-next-line no-new-func
  return new Function(...names, `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => exported[name]),
    ...[...bindings].map((name) => scope[name]),
  ) as (...args: unknown[]) => unknown;
}

// A component that renders `tpl` with `self` as its `this`.
function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

// `localName namespace` of every element in `root`, in document order.
function namespaces(root: Element): string[] {
  return Array.from(root.querySelectorAll('*')).map(
    (element) => `${element.localName.toLowerCase()} ${NAMES[element.namespaceURI ?? '']}`,
  );
}

describe('the namespace of the element a template renders into', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;

  // A new element of `namespace` in the document.
  function element(namespace: string, name: string, parent: Node = fixture.container): Element {
    return parent.appendChild(fixture.document.createElementNS(namespace, name)) as Element;
  }

  // Render `tpl` as a root of its own into `target`, with the default dom api.
  function renderRoot(tpl: unknown, target: Element): Root {
    const root = new Root(fixture.document);
    main.renderComponent(tpl as never, {
      owner: root as never,
      element: target as never,
      nextSibling: null,
    });
    return root;
  }

  // Render `tpl` in the fixture's root (the HTML dom api) into its container.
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

  beforeEach(() => {
    savedConstants = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    fixture = createDOMFixture();
    setNativeContentBinding(bindNativeContent);
  });

  afterEach(() => {
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  describe('domApiFor', () => {
    const kind = (parent: Node) => String(domApiFor(parent, fixture.document));

    test('an HTML element and a fragment give the HTML api, the default one of the document', () => {
      expect(kind(element(NS_HTML, 'div'))).toBe('html:dom-api');
      expect(kind(fixture.document.createDocumentFragment())).toBe('html:dom-api');
      expect(domApiFor(element(NS_HTML, 'div'), fixture.document)).toBe(
        domApiFor(element(NS_HTML, 'p'), fixture.document),
      );
    });

    test('an SVG element gives the SVG api, an HTML integration point the HTML api', () => {
      expect(kind(element(NS_SVG, 'svg'))).toBe('svg:dom-api');
      expect(kind(element(NS_SVG, 'g'))).toBe('svg:dom-api');
      expect(kind(element(NS_SVG, 'foreignObject'))).toBe('html:dom-api');
      expect(kind(element(NS_SVG, 'desc'))).toBe('html:dom-api');
      expect(kind(element(NS_SVG, 'title'))).toBe('html:dom-api');
    });

    test('a MathML element gives the MathML api, a text integration point the HTML api', () => {
      expect(kind(element(NS_MATHML, 'math'))).toBe('mathml:dom-api');
      expect(kind(element(NS_MATHML, 'mrow'))).toBe('mathml:dom-api');
      for (const name of ['mi', 'mo', 'mn', 'ms', 'mtext']) {
        expect(kind(element(NS_MATHML, name))).toBe('html:dom-api');
      }
    });

    test('<annotation-xml> gives the HTML api with an HTML encoding only', () => {
      const annotation = element(NS_MATHML, 'annotation-xml');
      expect(kind(annotation)).toBe('mathml:dom-api');
      annotation.setAttribute('encoding', 'Text/HTML');
      expect(kind(annotation)).toBe('html:dom-api');
      annotation.setAttribute('encoding', 'application/xhtml+xml');
      expect(kind(annotation)).toBe('html:dom-api');
      annotation.setAttribute('encoding', 'application/mathml+xml');
      expect(kind(annotation)).toBe('mathml:dom-api');
    });

    test('the current api is kept when it is the one of the parent', () => {
      const html = new HTMLBrowserDOMApi(fixture.document);
      expect(domApiFor(element(NS_HTML, 'div'), fixture.document, html)).toBe(html);
      expect(domApiFor(element(NS_SVG, 'foreignObject'), fixture.document, html)).toBe(html);
      const svg = domApiFor(element(NS_SVG, 'svg'), fixture.document, html);
      expect(String(svg)).toBe('svg:dom-api');
      expect(domApiFor(element(NS_SVG, 'g'), fixture.document, svg)).toBe(svg);
      expect(String(domApiFor(element(NS_HTML, 'div'), fixture.document, svg))).toBe(
        'html:dom-api',
      );
    });
  });

  describe('renderComponent', () => {
    test('a root in an <svg> creates SVG elements, also after an update', async () => {
      const state = { show: false };
      const svg = element(NS_SVG, 'svg');
      renderRoot(
        withSelf(compileNative('<g><circle /></g>{{#if this.show}}<rect />{{/if}}'), state),
        svg,
      );
      expect(namespaces(svg)).toEqual(['g svg', 'circle svg']);

      await set(state, 'show', true);
      expect(namespaces(svg)).toEqual(['g svg', 'circle svg', 'rect svg']);
    });

    test('a <foreignObject> at the top of a root in an <svg> is SVG and its content HTML', async () => {
      const state = { show: false };
      const svg = element(NS_SVG, 'svg');
      renderRoot(
        withSelf(
          compileNative('<foreignObject><div>{{#if this.show}}<p></p>{{/if}}</div></foreignObject>'),
          state,
        ),
        svg,
      );
      expect(namespaces(svg)).toEqual(['foreignobject svg', 'div html']);

      await set(state, 'show', true);
      expect(namespaces(svg)).toEqual(['foreignobject svg', 'div html', 'p html']);
    });

    test('a root in a <foreignObject> creates HTML elements', () => {
      const foreignObject = element(NS_SVG, 'foreignObject', element(NS_SVG, 'svg'));
      renderRoot(compileNative('<div><p></p></div>'), foreignObject);
      expect(namespaces(foreignObject)).toEqual(['div html', 'p html']);
    });

    test('a root in a <math> creates MathML elements, also after an update', async () => {
      const state = { show: false };
      const math = element(NS_MATHML, 'math');
      renderRoot(
        withSelf(compileNative('<mrow><mi>x</mi></mrow>{{#if this.show}}<mn>2</mn>{{/if}}'), state),
        math,
      );
      expect(namespaces(math)).toEqual(['mrow mathml', 'mi mathml']);

      await set(state, 'show', true);
      expect(namespaces(math)).toEqual(['mrow mathml', 'mi mathml', 'mn mathml']);
    });

    test('a root in an HTML element keeps its namespace when a root in an <svg> is rendered after it', async () => {
      const state = { show: false };
      const div = element(NS_HTML, 'div');
      const svg = element(NS_SVG, 'svg');
      renderRoot(withSelf(compileNative('<p></p>{{#if this.show}}<i></i>{{/if}}'), state), div);
      renderRoot(withSelf(compileNative('<g></g>{{#if this.show}}<rect />{{/if}}'), state), svg);
      expect(namespaces(div)).toEqual(['p html']);
      expect(namespaces(svg)).toEqual(['g svg']);

      await set(state, 'show', true);
      expect(namespaces(div)).toEqual(['p html', 'i html']);
      expect(namespaces(svg)).toEqual(['g svg', 'rect svg']);
    });
  });

  describe('{{#in-element}} (Ember native runtime)', () => {
    test('into an SVG element it creates SVG elements, also after an update', async () => {
      const state = { show: false };
      const svg = element(NS_SVG, 'svg', fixture.document.body);
      const parent = render(
        withSelf(
          compileNative(
            '<p></p>{{#in-element svg}}<g><circle /></g>{{#if this.show}}<rect />{{/if}}{{/in-element}}{{#if this.show}}<i></i>{{/if}}',
            { svg },
          ),
          state,
        ),
      );
      expect(namespaces(svg)).toEqual(['g svg', 'circle svg']);
      expect(namespaces(fixture.container)).toEqual(['p html']);

      await set(state, 'show', true);
      expect(namespaces(svg)).toEqual(['g svg', 'circle svg', 'rect svg']);
      expect(namespaces(fixture.container)).toEqual(['p html', 'i html']);

      destroyElementSync(parent, false, fixture.api);
      expect(svg.childNodes).toHaveLength(0);
    });

    test('into a MathML element it creates MathML elements', () => {
      const math = element(NS_MATHML, 'math', fixture.document.body);
      render(compileNative('{{#in-element math}}<mrow><mi>x</mi></mrow>{{/in-element}}', { math }));
      expect(namespaces(math)).toEqual(['mrow mathml', 'mi mathml']);
    });

    test('into a <foreignObject> it creates HTML elements', () => {
      const foreignObject = element(
        NS_SVG,
        'foreignObject',
        element(NS_SVG, 'svg', fixture.document.body),
      );
      render(
        compileNative('{{#in-element foreignObject}}<section><p></p></section>{{/in-element}}', {
          foreignObject,
        }),
      );
      expect(namespaces(foreignObject)).toEqual(['section html', 'p html']);
    });

    test('inside an <svg> into an HTML element it creates HTML elements, also after an update', async () => {
      const state = { show: false };
      const dest = element(NS_HTML, 'section', fixture.document.body);
      render(
        withSelf(
          compileNative(
            '<svg><g></g>{{#in-element dest}}<a></a>{{#if this.show}}<article></article>{{/if}}{{/in-element}}{{#if this.show}}<rect />{{/if}}</svg>',
            { dest },
          ),
          state,
        ),
      );
      expect(namespaces(dest)).toEqual(['a html']);
      expect(namespaces(fixture.container)).toEqual(['svg svg', 'g svg']);

      await set(state, 'show', true);
      expect(namespaces(dest)).toEqual(['a html', 'article html']);
      expect(namespaces(fixture.container)).toEqual(['svg svg', 'g svg', 'rect svg']);
    });

    test('it takes the namespace of the destination it moves to', async () => {
      const svg = element(NS_SVG, 'svg', fixture.document.body);
      const dest = element(NS_HTML, 'section', fixture.document.body);
      const state: Record<string, unknown> = { destination: svg };
      render(
        withSelf(compileNative('{{#in-element this.destination}}<a></a>{{/in-element}}'), state),
      );
      expect(namespaces(svg)).toEqual(['a svg']);

      await set(state, 'destination', dest);
      expect(namespaces(svg)).toEqual([]);
      expect(namespaces(dest)).toEqual(['a html']);

      await set(state, 'destination', svg);
      expect(namespaces(dest)).toEqual([]);
      expect(namespaces(svg)).toEqual(['a svg']);
    });
  });

  // A build whose templates have no SVG or MathML element imports no
  // `@lifeart/gxt/foreign-dom`: what it renders into an SVG or MathML element
  // is created by the HTML api.
  describe('without the foreign dom api (Ember native runtime)', () => {
    beforeEach(() => {
      registerForeignDomApi(undefined);
    });

    afterEach(() => {
      registerForeignDomApi(foreignDomApiFor);
    });

    test('domApiFor gives the HTML api for an SVG and a MathML element', () => {
      const html = domApiFor(element(NS_HTML, 'div'), fixture.document);
      expect(String(html)).toBe('html:dom-api');
      expect(domApiFor(element(NS_SVG, 'svg'), fixture.document)).toBe(html);
      expect(domApiFor(element(NS_SVG, 'g'), fixture.document)).toBe(html);
      expect(domApiFor(element(NS_MATHML, 'math'), fixture.document)).toBe(html);
      expect(domApiFor(element(NS_MATHML, 'mrow'), fixture.document)).toBe(html);
    });

    test('a root in an <svg> creates HTML elements', async () => {
      const state = { show: false };
      const svg = element(NS_SVG, 'svg');
      renderRoot(
        withSelf(compileNative('<a></a><title></title>{{#if this.show}}<b></b>{{/if}}'), state),
        svg,
      );
      expect(namespaces(svg)).toEqual(['a html', 'title html']);

      await set(state, 'show', true);
      expect(namespaces(svg)).toEqual(['a html', 'title html', 'b html']);
    });

    test('an {{#in-element}} into an SVG or a MathML element creates HTML elements', () => {
      const svg = element(NS_SVG, 'svg', fixture.document.body);
      const math = element(NS_MATHML, 'math', fixture.document.body);
      render(
        compileNative(
          '{{#in-element svg}}<a></a>{{/in-element}}{{#in-element math}}<a></a>{{/in-element}}',
          { svg, math },
        ),
      );
      expect(namespaces(svg)).toEqual(['a html']);
      expect(namespaces(math)).toEqual(['a html']);
    });

    test('an <svg> of a template still creates SVG elements', () => {
      render(compileNative('<svg><g></g></svg><p></p>'));
      expect(namespaces(fixture.container)).toEqual(['svg svg', 'g svg', 'p html']);
    });

    test('registered again, a root in an <svg> creates SVG elements', () => {
      registerForeignDomApi(foreignDomApiFor);
      const svg = element(NS_SVG, 'svg');
      renderRoot(compileNative('<a></a><title></title>'), svg);
      expect(namespaces(svg)).toEqual(['a svg', 'title svg']);
    });
  });
});
