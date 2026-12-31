import { $_GET_ARGS, Root } from '@/core/dom';
import { hbs } from '@/core/template';
import { getContext, provideContext, RENDERING_CONTEXT, ROOT_CONTEXT, API_FACTORY_CONTEXT } from './context';
import { SVGBrowserDOMApi } from './svg-api';
import { HTMLBrowserDOMApi } from './dom-api';
import { MathMLBrowserDOMApi } from './math-api';
import { NS_SVG, NS_MATHML } from './namespaces';
import type { ApiFactoryWrapper } from './ssr/rehydration';
import type { DOMApi } from './types';

// The default dom api of a document. The roots of one document share it, so a
// page with several roots keeps the fast path of `initDOM`, which needs every
// live render context to have the same api (context.ts).
const DEFAULT_DOM_API = new WeakMap<Document, HTMLBrowserDOMApi>();

export function defaultDomApi(document: Document): HTMLBrowserDOMApi {
  let api = DEFAULT_DOM_API.get(document);
  if (api === undefined) {
    api = new HTMLBrowserDOMApi(document);
    DEFAULT_DOM_API.set(document, api);
  }
  return api;
}

// The SVG and MathML elements whose content the HTML parser creates by the
// HTML rules (the parser lowercases tag names: `<foreignobject>` is one too).
// https://html.spec.whatwg.org/multipage/parsing.html#html-integration-point
const SVG_HTML_CONTENT = /^(foreignobject|desc|title)$/;
// https://html.spec.whatwg.org/multipage/parsing.html#mathml-text-integration-point
const MATHML_HTML_CONTENT = /^(mi|mo|mn|ms|mtext)$/;
const HTML_ENCODING = /^(text\/html|application\/xhtml\+xml)$/i;

/**
 * The dom api for what renders as a child of `parent`, an element outside the
 * template: the target of a root, the destination of an `{{#in-element}}`.
 * A template names the namespace of its elements from its own tags (the
 * namespace providers below), so its first elements take the one of the
 * element they are inserted into, as the HTML parser decides it: SVG in an
 * `<svg>`, MathML in a `<math>`, HTML in an HTML element and in an HTML
 * integration point (`<foreignObject>`, `<mi>`, …).
 * https://html.spec.whatwg.org/multipage/parsing.html#tree-construction-dispatcher
 *
 * `current` is returned when it is that api already; the HTML api is the
 * document's default one otherwise.
 */
export function domApiFor(parent: Node, document: Document, current?: unknown): DOMApi {
  const { namespaceURI, localName } = parent as Element;
  const name = localName ? localName.toLowerCase() : '';
  let api: unknown;
  if (namespaceURI === NS_SVG) {
    if (!SVG_HTML_CONTENT.test(name)) {
      api = current instanceof SVGBrowserDOMApi ? current : new SVGBrowserDOMApi(document);
    }
  } else if (
    namespaceURI === NS_MATHML &&
    !MATHML_HTML_CONTENT.test(name) &&
    !(
      name === 'annotation-xml' &&
      HTML_ENCODING.test((parent as Element).getAttribute('encoding') || '')
    )
  ) {
    api = current instanceof MathMLBrowserDOMApi ? current : new MathMLBrowserDOMApi(document);
  }
  return (api ??
    (current instanceof HTMLBrowserDOMApi ? current : defaultDomApi(document))) as DOMApi;
}

export function SVGProvider() {
  // @ts-expect-error typings error
  $_GET_ARGS(this, arguments);
  // @ts-expect-error typings error
  const root = getContext<Root>(this, ROOT_CONTEXT)!;
  // @ts-expect-error typings error
  // API_FACTORY_CONTEXT is optional - only provided during SSR rehydration
  const factoryWrapper = getContext<ApiFactoryWrapper>(this, API_FACTORY_CONTEXT, false);
  const api = factoryWrapper?.factory(NS_SVG) ?? new SVGBrowserDOMApi(root.document);
  // @ts-expect-error typings error
  provideContext(this, RENDERING_CONTEXT, api);
  return hbs`{{yield}}`;
}

export function HTMLProvider() {
  // @ts-expect-error typings error
  $_GET_ARGS(this, arguments);
  // @ts-expect-error typings error
  const root = getContext<Root>(this, ROOT_CONTEXT)!;
  // @ts-expect-error typings error
  // API_FACTORY_CONTEXT is optional - only provided during SSR rehydration
  const factoryWrapper = getContext<ApiFactoryWrapper>(this, API_FACTORY_CONTEXT, false);
  const api = factoryWrapper?.factory() ?? new HTMLBrowserDOMApi(root.document);
  // @ts-expect-error typings error
  provideContext(this, RENDERING_CONTEXT, api);
  return hbs`{{yield}}`;
}

export function MathMLProvider() {
  // @ts-expect-error typings error
  $_GET_ARGS(this, arguments);
  // @ts-expect-error typings error
  const root = getContext<Root>(this, ROOT_CONTEXT)!;
  // @ts-expect-error typings error
  // API_FACTORY_CONTEXT is optional - only provided during SSR rehydration
  const factoryWrapper = getContext<ApiFactoryWrapper>(this, API_FACTORY_CONTEXT, false);
  const api = factoryWrapper?.factory(NS_MATHML) ?? new MathMLBrowserDOMApi(root.document);
  // @ts-expect-error typings error
  provideContext(this, RENDERING_CONTEXT, api);
  return hbs`{{yield}}`;
}
