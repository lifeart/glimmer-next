import { $_GET_ARGS, Root } from '@/core/dom';
import { hbs } from '@/core/template';
import { getContext, provideContext, RENDERING_CONTEXT, ROOT_CONTEXT, API_FACTORY_CONTEXT } from './context';
import { ForeignBrowserDOMApi, foreignDomApiFor } from './foreign-api';
import { HTMLBrowserDOMApi } from './dom-api';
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

/**
 * What answers with the dom api of foreign content for a parent element
 * (`foreignDomApiFor`, foreign-api.ts).
 */
export type ForeignDomApiFor = (
  parent: Node,
  document: Document,
  current?: unknown,
) => object | undefined;

// The Ember native runtime's `foreignDomApiFor`: there since a module that
// needs it was evaluated (`@lifeart/gxt/foreign-dom`), so a build with no such
// module does not carry the SVG and MathML dom api.
let registeredForeignDomApi: ForeignDomApiFor | undefined;

/**
 * Makes `domApiFor` of the Ember native runtime answer with the SVG or MathML
 * dom api for a parent of that namespace. `@lifeart/gxt/foreign-dom` calls it
 * with `foreignDomApiFor` when it is evaluated.
 */
export function registerForeignDomApi(api: ForeignDomApiFor | undefined): void {
  registeredForeignDomApi = api;
}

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
 * Under the Ember native runtime a parent is foreign content only when the
 * foreign dom api was registered (`registerForeignDomApi`): a compiled module
 * imports `@lifeart/gxt/foreign-dom` when one of its templates has an SVG or
 * MathML element, and the runtime compiler imports it. In a build where no
 * module did, every parent gives the HTML api, also an `<svg>` or a `<math>`.
 *
 * `current` is returned when it is that api already; the HTML api is the
 * document's default one otherwise.
 */
export function domApiFor(parent: Node, document: Document, current?: unknown): DOMApi {
  const foreignFor = EMBER_NATIVE ? registeredForeignDomApi : foreignDomApiFor;
  const foreign = foreignFor === undefined ? undefined : foreignFor(parent, document, current);
  const api: unknown =
    foreign !== undefined
      ? foreign
      : current instanceof HTMLBrowserDOMApi
        ? current
        : defaultDomApi(document);
  return api as DOMApi;
}

export function SVGProvider() {
  // @ts-expect-error typings error
  $_GET_ARGS(this, arguments);
  // @ts-expect-error typings error
  const root = getContext<Root>(this, ROOT_CONTEXT)!;
  // @ts-expect-error typings error
  // API_FACTORY_CONTEXT is optional - only provided during SSR rehydration
  const factoryWrapper = getContext<ApiFactoryWrapper>(this, API_FACTORY_CONTEXT, false);
  const api = factoryWrapper?.factory(NS_SVG) ?? new ForeignBrowserDOMApi(root.document, NS_SVG);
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
  const api = factoryWrapper?.factory(NS_MATHML) ?? new ForeignBrowserDOMApi(root.document, NS_MATHML);
  // @ts-expect-error typings error
  provideContext(this, RENDERING_CONTEXT, api);
  return hbs`{{yield}}`;
}
