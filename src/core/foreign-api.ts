import { NS_SVG, NS_MATHML, NS_XMLNS, NS_XLINK } from '@/core/namespaces';
import type { DOMApi } from './dom-api';

/**
 * The dom api of foreign content: the elements of one namespace other than
 * HTML's, SVG (`NS_SVG`) or MathML (`NS_MATHML`). One class for both: what
 * differs is the namespace of the elements and of a prefixed attribute, and
 * the `class` of an SVG element.
 */
export class ForeignBrowserDOMApi implements DOMApi {
  declare doc: Document;
  declare ns: string;
  constructor(document: Document, namespace: string) {
    this.doc = document;
    this.ns = namespace;
  }
  isNode(node: Node): node is Node {
    return 'nodeType' in node;
  }
  destroy(node: Node): void {
    // Skip if node is undefined (isConnected check handled by caller)
    if (!node) return;
    // @ts-expect-error remove() exists on Element/CharacterData, not on Node
    node.remove();
  }
  clearChildren(element: Node): void {
    // @ts-expect-error innerHTML is not on Node type but works on Element
    element.innerHTML = '';
  }
  parent(node: Node) {
    return node.parentNode;
  }
  comment(text = '') {
    return this.doc.createComment(text);
  }
  fragment() {
    return this.doc.createDocumentFragment();
  }
  // @ts-expect-error events are not attached through this api
  addEventListener(_: Node, __: string, ___: EventListener) {}
  toString() {
    return this.ns === NS_SVG ? 'svg:dom-api' : 'mathml:dom-api';
  }
  text(text: string) {
    return this.doc.createTextNode(text);
  }
  textContent(node: Node, text: string) {
    node.textContent = text;
  }
  element(tagName: string): Element {
    return this.doc.createElementNS(this.ns, tagName);
  }
  attr(element: Element, name: string, value: string) {
    if (name.includes(':')) {
      // An SVG element's `xmlns:*` and `xlink:*` attributes have namespaces
      // of their own.
      element.setAttributeNS(
        this.ns !== NS_SVG
          ? this.ns
          : name.startsWith('xmlns')
            ? NS_XMLNS
            : name.startsWith('xlink')
              ? NS_XLINK
              : NS_SVG,
        name,
        value,
      );
    } else {
      element.setAttribute(name, value);
    }
  }
  prop(element: Element, name: string, value: string) {
    // The `className` of an SVG element is not a string: its class is an
    // attribute.
    element.setAttribute(this.ns === NS_SVG && name === 'className' ? 'class' : name, value);
  }
  insert(parent: Element, child: Element, anchor?: Node | null) {
    parent.insertBefore(child, anchor || null);
  }
}

// The SVG and MathML elements whose content the HTML parser creates by the
// HTML rules (the parser lowercases tag names: `<foreignobject>` is one too).
// https://html.spec.whatwg.org/multipage/parsing.html#html-integration-point
const SVG_HTML_CONTENT = /^(foreignobject|desc|title)$/;
// https://html.spec.whatwg.org/multipage/parsing.html#mathml-text-integration-point
const MATHML_HTML_CONTENT = /^(mi|mo|mn|ms|mtext)$/;
const HTML_ENCODING = /^(text\/html|application\/xhtml\+xml)$/i;

/**
 * The dom api for what renders as a child of `parent` when that is foreign
 * content, as the HTML parser decides the namespace of an element's children:
 * SVG in an `<svg>`, MathML in a `<math>`. `undefined` for a parent whose
 * children are HTML: an HTML element, an HTML integration point
 * (`<foreignObject>`, `<mi>`, …).
 * https://html.spec.whatwg.org/multipage/parsing.html#tree-construction-dispatcher
 *
 * `current` is returned when it is that api already.
 */
export function foreignDomApiFor(
  parent: Node,
  document: Document,
  current?: unknown,
): ForeignBrowserDOMApi | undefined {
  const { namespaceURI, localName } = parent as Element;
  const name = localName ? localName.toLowerCase() : '';
  const foreign =
    namespaceURI === NS_SVG
      ? !SVG_HTML_CONTENT.test(name)
      : namespaceURI === NS_MATHML &&
        !MATHML_HTML_CONTENT.test(name) &&
        !(
          name === 'annotation-xml' &&
          HTML_ENCODING.test((parent as Element).getAttribute('encoding') || '')
        );
  if (!foreign) return undefined;
  return current instanceof ForeignBrowserDOMApi && current.ns === namespaceURI
    ? current
    : new ForeignBrowserDOMApi(document, namespaceURI!);
}
