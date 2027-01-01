/**
 * Element Node Visitor
 *
 * Handles element and component nodes in the template AST.
 */

import type { ASTv1 } from '@glimmer/syntax';
import type { CompilerContext, VisitFn } from '../context';
import type {
  HBSNode,
  ElementContext,
  ElementNamespace,
  ForeignParent,
  AttributeTuple,
  PropertyTuple,
  EventTuple,
  HBSChild,
  SerializedValue,
  SourceRange,
} from '../types';
import { literal, helper, getter, isSerializedValue, runtimeTag } from '../types';
import { getNodeRange, serializeValueToString, getAttributeNameRange, getPathExpressionString, getElementBlockParamRanges, hasRealBinding } from './utils';
import { withElementContext, addError, addWarning, isArgComponentTag } from '../context';
import { looseArgPathError, looseComponentTagName } from './loose';
import { SYMBOLS, INTERNAL_HELPERS } from '../serializers/symbols';
import { blockSlotName } from '../utils/js-utils';

/**
 * Get the visit function from context.
 * Requires ctx.visitors to be initialized via initializeVisitors().
 */
function getVisit(ctx: CompilerContext): VisitFn {
  if (ctx.visitors?.visit) {
    return ctx.visitors.visit;
  }
  throw new Error('No visit function available. Call initializeVisitors first.');
}

/**
 * Get the visitChildren function from context.
 * Requires ctx.visitors to be initialized via initializeVisitors().
 */
function getVisitChildren(ctx: CompilerContext): (ctx: CompilerContext, children: ASTv1.Statement[]) => HBSChild[] {
  if (ctx.visitors?.visitChildren) {
    return ctx.visitors.visitChildren;
  }
  throw new Error('No visitChildren function available. Call initializeVisitors first.');
}

/**
 * Attributes that should be treated as HTML attributes (not properties).
 */
const HTML_ATTRIBUTES = new Set([
  'class',
  'id',
  'href',
  'src',
  'alt',
  'title',
  'type',
  'name',
  // Note: 'value' is intentionally NOT here - it should be a property
  // for proper reactivity with input elements and user input syncing
  'placeholder',
  'for',
  'role',
  'aria-*',
  'data-*',
  // indeterminate is a property-only in DOM, but we treat it as attribute
  // so hasAttribute works in tests (it won't make checkbox indeterminate though)
  'indeterminate',
]);

/**
 * Boolean attributes that don't need a value.
 */
const BOOLEAN_ATTRIBUTES = new Set([
  'disabled',
  'checked',
  'readonly',
  'required',
  'autofocus',
  'multiple',
  'selected',
  'hidden',
  'open',
  // Form attributes
  'formnovalidate',
  'novalidate',
  // Media attributes
  'muted',
  'playsinline',
  'autoplay',
  'controls',
  'loop',
  // List attributes
  'reversed',
  // Frame attributes
  'allowfullscreen',
  // Other
  'default',
  'defer',
  'async',
  'nomodule',
  'ismap',
  'itemscope',
  'inert',
  'translate',
  'contenteditable',
  // Note: 'indeterminate' is NOT a boolean attribute - it's a DOM property only
  // and should be set via attribute for hasAttribute to work
]);

/**
 * Property name mappings (HTML attr -> DOM property).
 */
const PROPERTY_MAPPINGS: Record<string, string> = {
  class: 'className',
  for: 'htmlFor',
  readonly: 'readOnly',
  tabindex: 'tabIndex',
  colspan: 'colSpan',
  rowspan: 'rowSpan',
  maxlength: 'maxLength',
  cellpadding: 'cellPadding',
  cellspacing: 'cellSpacing',
  usemap: 'useMap',
  frameborder: 'frameBorder',
  contenteditable: 'contentEditable',
};

/**
 * Event type constants.
 */
const EVENT_TYPE = {
  ON_CREATED: '@oncreated',
  TEXT_CONTENT: '@textContent',
} as const;

/**
 * Set of HTML event names that can appear as on<event> attributes.
 * Used in compat mode to transform onclick={{expr}} → {{on "click" expr}}.
 */
const HTML_EVENT_NAMES = new Set([
  'click', 'mousedown', 'mouseup', 'mousemove', 'mouseenter', 'mouseleave',
  'keydown', 'keyup', 'keypress', 'input', 'change', 'submit',
  'focus', 'blur', 'focusin', 'focusout',
  'touchstart', 'touchend', 'touchmove',
]);

/**
 * Check if an attribute name is an HTML attribute (vs property).
 * Note: @-prefixed args are also treated as attributes for component serialization,
 * except for special event-like attributes (@oncreated, @textContent).
 */
function isAttribute(name: string): boolean {
  if (HTML_ATTRIBUTES.has(name)) return true;
  if (name.startsWith('aria-')) return true;
  if (name.startsWith('data-')) return true;
  // Special @-prefixed attributes that become events
  if (name === '@oncreated' || name === '@textContent') return false;
  if (name.startsWith('@')) return true; // Component args go in attributes
  if (name === '...attributes') return true; // Splat attributes
  return false;
}

/**
 * Check if element has a stable child (for DOM stability optimization).
 */
function hasStableChild(element: ASTv1.ElementNode): boolean {
  return element.children.some(
    (child) => child.type === 'ElementNode' || child.type === 'TextNode'
  );
}

/**
 * A custom element name as Glimmer classifies tags: lowercase first, with a
 * dash, and not a path (`x-foo`, not `X-Foo`, `x.y-z` or `@x-y`).
 */
function isCustomElementTag(name: string): boolean {
  return (
    name[0]! >= 'a' &&
    name[0]! <= 'z' &&
    name.includes('-') &&
    !name.includes('.') &&
    !name.includes(':')
  );
}

/**
 * Check if a tag name likely refers to a component (vs a standard element).
 * Standard components start with uppercase or contain dots/paths.
 */
function isComponentName(name: string): boolean {
  // Starts with uppercase (PascalCase component)
  if (name[0] >= 'A' && name[0] <= 'Z') return true;
  // Contains a dot (Path-based component)
  if (name.includes('.')) return true;
  // Starts with @ (Argument-based component)
  if (name.startsWith('@')) return true;
  // Special namespaced components (like <:named>)
  if (name.startsWith(':')) return true;
  return false;
}

/**
 * Visit an ElementNode.
 *
 * @param ctx - The compiler context
 * @param node - The ElementNode to visit
 */
export function visitElement(
  ctx: CompilerContext,
  node: ASTv1.ElementNode
): HBSNode {
  const range = getNodeRange(node);
  // A named block: `<:else>` fills the slot `<:inverse>` names.
  let actualTag = node.tag.startsWith(':') ? `:${blockSlotName(node.tag.slice(1))}` : node.tag;

  // Glimmer: a lowercase tag with a dash (`<x-foo>`) is a custom element, never
  // a component, even when a component of that name exists (its own template
  // may render `<x-foo>` as its element). Only a lexical binding of the name
  // makes it an invocation. The tags lowered below (`<LinkTo>` → `link-to`,
  // `<Foo::Bar>` → `foo--bar`) are component invocations: their source tag
  // starts with an uppercase letter.
  const customElement =
    ctx.flags.IS_GLIMMER_COMPAT_MODE === true &&
    isCustomElementTag(actualTag) &&
    !hasRealBinding(ctx, actualTag);

  // Ember loose mode (G11, EMBER_LOOSE_COMPONENTS + a `strictMode: false`
  // template): an unbound uppercase-first / `::` tag is a component the host
  // resolves BY NAME — `$_c("foo-bar", …)` with Ember's dasherized registry
  // name. Replaces the compat by-name stand-ins below (`Foo::Bar` →
  // `foo--bar`, `LinkTo` → `link-to` elements).
  const looseName = looseComponentTagName(ctx, actualTag, range);

  // In compat mode, transform Foo::Bar namespaced components to foo--bar kebab-case.
  // The Glimmer parser preserves :: in tag names, so we convert here.
  if (looseName === null && ctx.flags.IS_GLIMMER_COMPAT_MODE && actualTag.indexOf('::') !== -1) {
    actualTag = transformNamespacedTag(actualTag);
  }

  // In compat mode, transform known PascalCase built-in component names to kebab-case.
  // e.g. <LinkTo> → <link-to>, <Outlet> → <outlet>
  // Only for UNBOUND names (G2): the mapping stands in for a by-name registry
  // lookup, so it must never shadow a lexical binding. A strict-mode
  // `import { LinkTo } from '@ember/routing'` (or a block param / `scope`
  // entry named `LinkTo`) must stay `$_c(LinkTo, …)`, not `$_tag('link-to')`.
  // (`Foo::Bar` above needs no such guard: `::` names cannot be JS bindings.)
  if (looseName === null && ctx.flags.IS_GLIMMER_COMPAT_MODE && !hasRealBinding(ctx, actualTag)) {
    actualTag = transformPascalToKebab(actualTag);
    // Mutate node.tag so downstream processing (namespace checks, etc.) sees the kebab name
    (node as any).tag = actualTag;
  }

  // In compat mode, add @__hasBlock__="default" to empty component invocations.
  // <Foo></Foo> gets the marker; self-closing <Foo /> does not.
  // Not under EMBER_NATIVE: the marker is read only by the compat bridge, and
  // natively it would be an extra `this.args` key (or, on `<foo-bar></foo-bar>`,
  // a stray attribute), which Glimmer never has. A non-self-closing component
  // already gets an empty default slot from the serializer, so `has-block`
  // stays true without it.
  // Not on a custom element: there it would be set as an attribute named
  // `@__hasBlock__`, which is not a valid attribute name.
  if (
    ctx.flags.IS_GLIMMER_COMPAT_MODE &&
    !ctx.flags.EMBER_NATIVE &&
    !customElement &&
    !node.selfClosing &&
    node.children.length === 0
  ) {
    if (isComponentName(actualTag) || actualTag.includes('-')) {
      const hasMarker = node.attributes.some(a => a.name === '@__hasBlock__');
      if (!hasMarker) {
        node.attributes.push({
          type: 'AttrNode',
          name: '@__hasBlock__',
          value: {
            type: 'TextNode',
            chars: 'default',
            loc: node.loc,
          } as ASTv1.TextNode,
          loc: node.loc,
        } as ASTv1.AttrNode);
      }
    }
  }

  // Manual component name customization for traceability
  if (looseName === null && ctx.customizeComponentName && isComponentName(actualTag)) {
    actualTag = ctx.customizeComponentName(actualTag);
  }

  // A plain element gets its namespace here. A component, a named block or a
  // by-name invocation has none, and where it renders its blocks is not known:
  // their elements are placed as the first elements of a template are.
  const outerContext = ctx.elementContext;
  const place =
    looseName === null && !isComponentName(actualTag) && !ctx.scopeTracker.hasBinding(actualTag)
      ? placeElement(ctx, actualTag, node, range)
      : null;
  if (place !== null) actualTag = place.tag;
  const childContext: ElementContext =
    place !== null
      ? place.children
      : { namespace: outerContext.namespace, parentNamespace: outerContext.parentNamespace };

  // In Ember compat mode, transform onclick={{expr}} attributes to {{on "click" expr}} modifiers.
  if (ctx.flags.IS_GLIMMER_COMPAT_MODE) {
    rewriteOnEventAttributes(node);
  }

  // In Ember compat mode, mark attributes after ...attributes as local overrides.
  if (ctx.flags.IS_GLIMMER_COMPAT_MODE) {
    rewriteSplatLocalOverrides(node);
  }

  // Add block params to a fresh scope frame so nested elements with matching
  // block-param names shadow rather than clobber the outer binding.
  ctx.scopeTracker.enterScope('element-block');
  for (const param of node.blockParams) {
    warnOnReservedBinding(ctx, param);
    ctx.scopeTracker.addBinding(param, { kind: 'block-param', name: param });
  }

  // Visit children
  const children = withElementContext(ctx, childContext, () =>
    getVisitChildren(ctx)(ctx, node.children)
  );

  // Exit scope, restoring outer bindings.
  ctx.scopeTracker.exitScope();

  // Process style.* attributes
  const { styleEvents, regularAttrs } = processStyleAttributes(ctx, node);

  // Check for splat attributes (...attributes) - needed for class merging
  const hasSplatAttrs = node.attributes.some(attr => attr.name === '...attributes');
  const blockParamRanges = getElementBlockParamRanges(node);

  // Build the HBSNode
  const attributes = processAttributes(ctx, regularAttrs, hasSplatAttrs);
  const properties = processProperties(ctx, regularAttrs, hasSplatAttrs);
  const baseEvents = processEvents(ctx, node, styleEvents);

  // Optimize text children (pure function). (A by-name component keeps its
  // uppercase source tag here, which optimizeTextChild never folds.)
  const { children: optimizedChildren, additionalEvents } = optimizeTextChild(
    actualTag,
    children,
    ctx.flags.EMBER_NATIVE === true,
    isArgComponentTag(ctx, actualTag)
  );
  const events = [...baseEvents, ...additionalEvents];

  // Compute tag name source range: starts after '<', spans ORIGINAL tag name length
  // This preserves source mapping integrity even if the name is customized.
  const tagRange = range ? {
    start: range.start + 1,
    end: range.start + 1 + node.tag.length,
  } : undefined;

  // Manual component name customization for traceability
  if (looseName === null && ctx.customizeComponentName && isComponentName(actualTag)) {
    actualTag = ctx.customizeComponentName(actualTag);
  }

  const hbsNode: HBSNode = {
    _nodeType: 'element',
    tag: looseName ?? actualTag,
    ...(looseName !== null ? { byName: true } : {}),
    ...(customElement ? { customElement: true } : {}),
    selfClosing: node.selfClosing,
    blockParams: node.blockParams,
    blockParamRanges: blockParamRanges ?? undefined,
    hasStableChild: hasStableChild(node),
    attributes,
    properties,
    events,
    // Text has no namespace: only content that can create elements needs the
    // HTML provider.
    children:
      place !== null && place.htmlChildren && optimizedChildren.some((c) => typeof c !== 'string')
        ? [namespaceProvider('html', optimizedChildren)]
        : optimizedChildren,
    sourceRange: range,
    tagRange,
  };

  return place !== null && place.namespace !== outerContext.namespace
    ? namespaceProvider(place.namespace, [hbsNode], range)
    : hbsNode;
}

// ---------------------------------------------------------------------------
// Foreign content (SVG and MathML)
//
// The namespace of an element follows the HTML parser's tree construction
// dispatcher, so that a template gives an element the namespace the browser
// gives it when it parses the same markup (server-rendered HTML included).
// https://html.spec.whatwg.org/multipage/parsing.html#tree-construction-dispatcher
// ---------------------------------------------------------------------------

// https://html.spec.whatwg.org/multipage/parsing.html#html-integration-point
// (The parser lowercases tag names: `<foreignobject>` is one too.)
const SVG_INTEGRATION_POINTS = new Set(['foreignobject', 'desc', 'title']);

// https://html.spec.whatwg.org/multipage/parsing.html#mathml-text-integration-point
const MATHML_TEXT_INTEGRATION_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);

// The start tags that end foreign content in the parser: none of them can be
// a child of an SVG or MathML element.
// https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-inforeign
const BREAKOUT_TAGS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl',
  'dt', 'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i',
  'img', 'li', 'listing', 'main', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre',
  'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table',
  'tt', 'u', 'ul', 'var',
]);

// The elements that exist in SVG only and in MathML only, as a template
// spells them. Outside an `<svg>` or a `<math>` of its template such an
// element is the child of an SVG or MathML element outside the template
// (CompileResult.usedForeignDom). The elements that HTML has too are not
// here: `<a>`, `<script>`, `<style>`, `<title>`, `<font>`.
// https://svgwg.org/svg2-draft/eltindex.html
// https://www.w3.org/TR/SVG11/eltindex.html
const SVG_ONLY_TAGS = new Set([
  'altGlyph', 'altGlyphDef', 'altGlyphItem', 'animate', 'animateColor',
  'animateMotion', 'animateTransform', 'circle', 'clipPath', 'color-profile',
  'cursor', 'defs', 'desc', 'discard', 'ellipse', 'feBlend', 'feColorMatrix',
  'feComponentTransfer', 'feComposite', 'feConvolveMatrix',
  'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight', 'feDropShadow',
  'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
  'feImage', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset',
  'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile',
  'feTurbulence', 'filter', 'font-face', 'font-face-format', 'font-face-name',
  'font-face-src', 'font-face-uri', 'foreignObject', 'g', 'glyph', 'glyphRef',
  'hkern', 'image', 'line', 'linearGradient', 'marker', 'mask', 'metadata',
  'missing-glyph', 'mpath', 'path', 'pattern', 'polygon', 'polyline',
  'radialGradient', 'rect', 'set', 'stop', 'svg', 'switch', 'symbol', 'text',
  'textPath', 'tref', 'tspan', 'use', 'view', 'vkern',
]);
// https://www.w3.org/TR/mathml-core/#mathml-elements-and-attributes
// https://www.w3.org/TR/MathML3/chapter3.html
const MATHML_ONLY_TAGS = new Set([
  'annotation', 'annotation-xml', 'maction', 'maligngroup', 'malignmark',
  'math', 'menclose', 'merror', 'mfenced', 'mfrac', 'mglyph', 'mi',
  'mlabeledtr', 'mlongdiv', 'mmultiscripts', 'mn', 'mo', 'mover', 'mpadded',
  'mphantom', 'mprescripts', 'mroot', 'mrow', 'ms', 'mscarries', 'mscarry',
  'msgroup', 'msline', 'mspace', 'msqrt', 'msrow', 'mstack', 'mstyle', 'msub',
  'msubsup', 'msup', 'mtable', 'mtd', 'mtext', 'mtr', 'munder', 'munderover',
  'semantics',
]);

const NAMESPACE_PROVIDERS = {
  html: SYMBOLS.HTML_NAMESPACE,
  svg: SYMBOLS.SVG_NAMESPACE,
  mathml: SYMBOLS.MATH_NAMESPACE,
} as const;

/**
 * Whether the child element `name` (lowercased) of the SVG or MathML element
 * `parent` stays in the parent's namespace. `''` asks for the parent's other
 * content (what a mustache, a block or a component renders in it).
 */
function staysForeign(parent: ForeignParent, name: string): boolean {
  if (parent.namespace === 'svg') {
    return !SVG_INTEGRATION_POINTS.has(parent.name);
  }
  if (MATHML_TEXT_INTEGRATION_POINTS.has(parent.name)) {
    return name === 'mglyph' || name === 'malignmark';
  }
  if (parent.name === 'annotation-xml') {
    return name !== 'svg' && !parent.htmlEncoding;
  }
  return true;
}

/**
 * `<annotation-xml encoding="text/html">` (or `application/xhtml+xml`). Only
 * a static value is known here: with a dynamic one the children are MathML.
 */
function hasHtmlEncoding(node: ASTv1.ElementNode): boolean {
  const value = node.attributes.find((attr) => attr.name === 'encoding')?.value;
  if (value?.type !== 'TextNode') return false;
  const encoding = value.chars.toLowerCase();
  return encoding === 'text/html' || encoding === 'application/xhtml+xml';
}

interface ElementPlace {
  /** The tag to create: lowercased where the parser lowercases it. */
  readonly tag: string;
  readonly namespace: ElementNamespace;
  /** The context of the element's children. */
  readonly children: ElementContext;
  /** Whether the children render in the HTML namespace, unlike the element. */
  readonly htmlChildren: boolean;
}

/**
 * The namespace of the element `tag` in the current element context, and the
 * context its children are in.
 */
function placeElement(
  ctx: CompilerContext,
  tag: string,
  node: ASTv1.ElementNode,
  range?: SourceRange
): ElementPlace {
  const outer = ctx.elementContext;
  let namespace: ElementNamespace;

  if (outer.foreignParent !== undefined && staysForeign(outer.foreignParent, tag.toLowerCase())) {
    namespace = outer.foreignParent.namespace;
    if (BREAKOUT_TAGS.has(tag.toLowerCase())) {
      // Glimmer's message, which names SVG for a MathML parent too.
      addError(ctx, `Cannot create a ${tag} inside an SVG context`, 'E017', range);
    }
  } else {
    // The HTML rules. Under an SVG or MathML parent the parser lowercases the
    // tag name first.
    if (outer.foreignParent !== undefined) tag = tag.toLowerCase();
    // Any other element is in the namespace it renders in: for the first
    // elements of a template, the one the template is rendered in.
    namespace = tag === 'svg' ? 'svg' : tag === 'math' ? 'mathml' : outer.namespace;
  }

  if (namespace !== 'html' || SVG_ONLY_TAGS.has(tag) || MATHML_ONLY_TAGS.has(tag)) {
    ctx.usedForeignDom = true;
  }

  const foreignParent: ForeignParent | undefined =
    namespace === 'html'
      ? undefined
      : { namespace, name: tag.toLowerCase(), htmlEncoding: hasHtmlEncoding(node) };
  // `<foreignObject>` or `<desc>` outside an `<svg>` of this template is the
  // child of an SVG element outside it (of another template, or the element
  // the template renders into). (`<title>` is an HTML element too, whose
  // content is text.)
  const htmlChildren =
    foreignParent !== undefined
      ? !staysForeign(foreignParent, '')
      : tag === 'foreignObject' || tag === 'desc';

  return {
    tag,
    namespace,
    children: {
      namespace: htmlChildren ? 'html' : namespace,
      parentNamespace: outer.namespace,
      foreignParent,
    },
    htmlChildren,
  };
}

/**
 * The namespace provider component that renders `children` in `namespace`.
 */
function namespaceProvider(
  namespace: ElementNamespace,
  children: HBSChild[],
  range?: SourceRange
): HBSNode {
  return {
    _nodeType: 'element',
    tag: runtimeTag(NAMESPACE_PROVIDERS[namespace]),
    selfClosing: false,
    blockParams: [],
    hasStableChild: true,
    attributes: [],
    properties: [],
    events: [],
    children,
    sourceRange: range,
  };
}

/**
 * Warn on reserved binding names.
 */
function warnOnReservedBinding(ctx: CompilerContext, name: string): void {
  const reserved = ['window', 'document', 'console', 'this'];
  if (reserved.includes(name)) {
    addWarning(ctx, `"${name}" is a reserved binding name`, 'W002');
  }
}

/**
 * Process style.* attributes into events.
 */
function processStyleAttributes(
  ctx: CompilerContext,
  node: ASTv1.ElementNode
): {
  styleEvents: EventTuple[];
  regularAttrs: ASTv1.AttrNode[];
} {
  const styleAttrs = node.attributes.filter((attr) =>
    attr.name.startsWith('style.')
  );
  const regularAttrs = node.attributes.filter(
    (attr) => !attr.name.startsWith('style.')
  );

  const styleEvents: EventTuple[] = styleAttrs.map((attr) => {
    const propertyName = attr.name.split('.').pop()!;
    const value = visitAttributeValue(ctx, attr.value);
    const attrRange = getNodeRange(attr);
    const nameRange = getAttributeNameRange(attr);
    const propNameRange = nameRange
      ? {
          start: nameRange.start + attr.name.indexOf(propertyName),
          end: nameRange.start + attr.name.indexOf(propertyName) + propertyName.length,
        }
      : undefined;

    const styleHelper = helper(
      INTERNAL_HELPERS.STYLE_SETTER,
      [literal(propertyName, propNameRange), value],
      new Map(),
      attrRange
    );

    return [EVENT_TYPE.ON_CREATED, styleHelper, attrRange];
  });

  return { styleEvents, regularAttrs };
}

/**
 * Process attributes into AttributeTuples.
 * When splat attributes are present, exclude 'class' (it goes to properties for merging).
 */
function processAttributes(
  ctx: CompilerContext,
  attrs: ASTv1.AttrNode[],
  hasSplatAttrs = false
): AttributeTuple[] {
  return attrs
    .filter((attr) => {
      if (!isAttribute(attr.name) && !isStaticAttribute(ctx, attr)) return false;
      // When splat attrs present, class goes through properties for merging
      if (hasSplatAttrs && attr.name === 'class') return false;
      return true;
    })
    .map((attr) => {
      // Ember loose mode (G11): `@arg={{free}}` is Glimmer's compile-time error.
      const argError = looseArgPathError(ctx, attr);
      if (argError !== null) {
        addError(ctx, argError, 'E002', getNodeRange(attr));
      }
      const value = visitAttributeValue(ctx, attr.value);
      const nameRange = getAttributeNameRange(attr);
      return [attr.name, value, getNodeRange(attr), nameRange] as const;
    });
}

/**
 * EMBER_NATIVE: a static `style="…"` is an attribute, written verbatim like
 * every static attribute in Glimmer — never through the `style` property
 * (which re-serializes the CSS text), and never seen by the host's DEV
 * untrusted-style warning, which Glimmer gives dynamic `style` bindings only
 * (they stay properties: see visitNativeStyleValue).
 */
function isNativeStaticStyle(ctx: CompilerContext, attr: ASTv1.AttrNode): boolean {
  return !!ctx.flags.EMBER_NATIVE && attr.name === 'style' && attr.value.type === 'TextNode';
}

/**
 * Ember (compat and native): a static attribute (`form="f"`,
 * `spellcheck="false"`, `<foo-bar some-attr="1">`) is an attribute, written
 * with `setAttribute` as Glimmer writes every static attribute — never a DOM
 * property write (which throws for a getter-only property such as `form` /
 * `list`, turns `spellcheck="false"` into `true` and a custom element's
 * attribute into an expando). Dynamic values keep the property / attribute
 * split (the runtime applies Glimmer's normalizeProperty to properties).
 */
function isStaticAttribute(ctx: CompilerContext, attr: ASTv1.AttrNode): boolean {
  if (isNativeStaticStyle(ctx, attr)) return true;
  return (
    !!ctx.flags.WITH_EMBER_INTEGRATION &&
    attr.value.type === 'TextNode' &&
    !attr.name.startsWith('@') &&
    attr.name !== '...attributes' &&
    // the compiler's own marker stays where its readers look for it
    attr.name !== '__splatLocal__' &&
    !isEventAttribute(attr.name)
  );
}

/**
 * Check if an attribute should be processed as an event instead of property/attribute.
 */
function isEventAttribute(name: string): boolean {
  return name === '@oncreated' || name === '@textContent';
}

/**
 * Process properties into PropertyTuples.
 * When splat attributes are present, 'class' is added as a property with empty key for merging.
 */
function processProperties(
  ctx: CompilerContext,
  attrs: ASTv1.AttrNode[],
  hasSplatAttrs = false
): PropertyTuple[] {
  const result: PropertyTuple[] = [];

  for (const attr of attrs) {
    // When splat attrs present, class becomes a property with empty key for merging
    if (hasSplatAttrs && attr.name === 'class') {
      const value = visitAttributeValue(ctx, attr.value);
      // Empty key '' triggers class merging in the runtime
      result.push(['', value, getNodeRange(attr)] as const);
      continue;
    }

    // Skip attributes and event attributes
    if (
      isAttribute(attr.name) ||
      isEventAttribute(attr.name) ||
      isStaticAttribute(ctx, attr)
    ) {
      continue;
    }

    const value =
      ctx.flags.EMBER_NATIVE && attr.name === 'style'
        ? visitNativeStyleValue(ctx, attr.value)
        : visitAttributeValue(ctx, attr.value);

    // Handle boolean attributes
    if (
      BOOLEAN_ATTRIBUTES.has(attr.name) &&
      attr.value.type === 'TextNode' &&
      attr.value.chars === ''
    ) {
      const mappedName = PROPERTY_MAPPINGS[attr.name] || attr.name;
      result.push([mappedName, literal(true), getNodeRange(attr)] as const);
      continue;
    }

    const mappedName = PROPERTY_MAPPINGS[attr.name] || attr.name;
    result.push([mappedName, value, getNodeRange(attr)] as const);
  }

  return result;
}

/**
 * EMBER_NATIVE: the value of an element's `style` attribute, with Ember's
 * semantics for it:
 *   - `style="{{x}}"` (one mustache, quoted) is `style={{x}}` — Ember's
 *     `transform-quoted-bindings-into-just-bindings` AST plugin — so the value
 *     is bound as is (an `htmlSafe` string stays one) instead of being
 *     concatenated into a plain string;
 *   - a trusting `style={{{x}}}` (Glimmer's TrustingDynamicAttribute) is marked
 *     `$_trustAttr(x)`: Glimmer's DEV warning about binding `style` to a value
 *     that is not `htmlSafe` (DebugStyleAttributeManager, emitted by the host's
 *     `normalizeAttrValue` hook) applies to non-trusting bindings only.
 */
function visitNativeStyleValue(
  ctx: CompilerContext,
  value: ASTv1.AttrValue
): SerializedValue {
  let bound = value;
  if (
    bound.type === 'ConcatStatement' &&
    bound.parts.length === 1 &&
    bound.parts[0]!.type === 'MustacheStatement'
  ) {
    bound = bound.parts[0] as ASTv1.MustacheStatement;
  }
  const result = visitAttributeValue(ctx, bound);
  if (bound.type !== 'MustacheStatement' || bound.escaped !== false) {
    return result;
  }
  const range = getNodeRange(bound);
  return getter(helper(INTERNAL_HELPERS.TRUSTED_ATTR, [result], new Map(), range), range);
}

/**
 * Visit an attribute value.
 */
function visitAttributeValue(
  ctx: CompilerContext,
  value: ASTv1.AttrValue
): SerializedValue {
  if (value.type === 'TextNode') {
    return literal(value.chars, getNodeRange(value));
  }

  if (value.type === 'MustacheStatement') {
    // In compat mode, when (has-block) or (has-block-params) is used in attribute
    // position (e.g., name={{(has-block)}}), wrap in (if ... "true" "false") so GXT
    // produces string attribute values instead of booleans which GXT would strip.
    if (ctx.flags.IS_GLIMMER_COMPAT_MODE && value.path.type === 'SubExpression') {
      const subExpr = value.path as ASTv1.SubExpression;
      if (subExpr.path.type === 'PathExpression') {
        const subName = getPathExpressionString(subExpr.path);
        if (subName === 'has-block' || subName === 'has-block-params') {
          const subResult = getVisit(ctx)(ctx, subExpr, false);
          if (subResult !== null && isSerializedValue(subResult)) {
            const range = getNodeRange(value);
            const ifResult = helper('if', [subResult, literal('true'), literal('false')], new Map(), range);
            return getter(ifResult, range);
          }
        }
      }
    }
    // Use wrap=true to ensure helper results are wrapped in getters for reactivity
    // This is critical for dynamic values like {{if condition 'a' 'b'}} or {{fn this.handler arg}}
    // Mark that we are inside an attribute/named-arg value so the fine-grained
    // 0-arg helper getter-wrap is suppressed here (the bare $_maybeHelper form
    // must survive so the Ember-side ambiguous-named-arg-helper guard matches).
    const _prevInAttr = ctx.inAttributeValue;
    ctx.inAttributeValue = true;
    let result: ReturnType<ReturnType<typeof getVisit>>;
    try {
      result = getVisit(ctx)(ctx, value, true);
    } finally {
      ctx.inAttributeValue = _prevInAttr;
    }
    if (result !== null && isSerializedValue(result)) {
      return result;
    }
    return literal(null);
  }

  if (value.type === 'ConcatStatement') {
    const _prevInConcat = ctx.inAttributeConcat;
    ctx.inAttributeConcat = true;
    let result: ReturnType<ReturnType<typeof getVisit>>;
    try {
      result = getVisit(ctx)(ctx, value, false);
    } finally {
      ctx.inAttributeConcat = _prevInConcat;
    }
    if (result !== null && isSerializedValue(result)) {
      return result;
    }
    return literal('');
  }

  return literal(null);
}

/**
 * Process modifiers and events into EventTuples.
 */
function processEvents(
  ctx: CompilerContext,
  node: ASTv1.ElementNode,
  styleEvents: EventTuple[]
): EventTuple[] {
  const events: EventTuple[] = [...styleEvents];

  // Process @oncreated and @textContent attributes as events
  for (const attr of node.attributes) {
    if (attr.name === '@oncreated' || attr.name === '@textContent') {
      const attrRange = getNodeRange(attr);
      const value = visitAttributeValue(ctx, attr.value);

    if (attr.name === '@oncreated') {
      // @oncreated={{handler}} becomes a modifier-like event
      const handlerValue = value && isSerializedValue(value) ? value : literal(null);
      const onCreatedHelper = helper(
        INTERNAL_HELPERS.ON_CREATED_HANDLER,
        [handlerValue],
        new Map(),
        attrRange
      );
      events.push([EVENT_TYPE.ON_CREATED, onCreatedHelper, attrRange]);
    } else {
      // @textContent={{value}} sets text content
      events.push([EVENT_TYPE.TEXT_CONTENT, value, attrRange]);
    }
    }
  }

  for (const mod of node.modifiers) {
    // In compat mode, transform {{(modifier "name" args...) extraArgs...}} in
    // element modifier position by unwrapping the SubExpression:
    // {{(modifier "name" curriedArgs...) extraArgs...}} → {{name curriedArgs... extraArgs...}}
    if (ctx.flags.IS_GLIMMER_COMPAT_MODE && mod.path.type === 'SubExpression') {
      const subExpr = mod.path as ASTv1.SubExpression;
      if (subExpr.path.type === 'PathExpression' && getPathExpressionString(subExpr.path) === 'modifier') {
        const firstName = subExpr.params[0];
        if (firstName && firstName.type === 'StringLiteral') {
          const modRange = getNodeRange(mod);
          const modPathRange = getNodeRange(subExpr.path);
          const realModName = firstName.value;
          // Collect curried args (from SubExpression, after the name) + extra args (from modifier statement)
          const positionalValues: SerializedValue[] = [];
          for (const p of subExpr.params.slice(1)) {
            const result = getVisit(ctx)(ctx, p, false);
            positionalValues.push(result && isSerializedValue(result) ? result : literal(null));
          }
          for (const p of mod.params) {
            const result = getVisit(ctx)(ctx, p, false);
            positionalValues.push(result && isSerializedValue(result) ? result : literal(null));
          }
          const namedMap = new Map<string, SerializedValue>();
          for (const pair of subExpr.hash.pairs) {
            const value = getVisit(ctx)(ctx, pair.value, false);
            if (value && isSerializedValue(value)) namedMap.set(pair.key, value);
          }
          for (const pair of mod.hash.pairs) {
            const value = getVisit(ctx)(ctx, pair.value, false);
            if (value && isSerializedValue(value)) namedMap.set(pair.key, value);
          }
          const modValue = helper(realModName, positionalValues, namedMap, modRange, modPathRange);
          events.push([EVENT_TYPE.ON_CREATED, modValue, modRange]);
          continue;
        }
      }
    }

    // Dynamic modifier via SubExpression in element-modifier position.
    // E.g. `<button {{ (if cond (modifier on "click" cb)) }}>...`
    // The SubExpression evaluates to a "curried modifier" reference at render
    // time, which must be installed via $_maybeModifier. We compile the
    // SubExpression as a value and emit an EVENT tuple whose helper carries
    // the compiled expression as positional[0] under the special name
    // `$__dynamic_modifier`. The element serializer (buildEvents) recognizes
    // this name and emits `($n) => $_maybeModifier(expr, $n, [extra], hash)`.
    if (mod.path.type === 'SubExpression') {
      // Skip the existing `(modifier "name" ...)` literal-name shortcut above;
      // that branch already `continue`d when matched. Anything left here is a
      // dynamic SubExpression in modifier position.
      const modRange = getNodeRange(mod);
      const subValue = getVisit(ctx)(ctx, mod.path, false);
      const subSerialized: SerializedValue =
        subValue && isSerializedValue(subValue) ? subValue : literal(null);
      // Trailing positional/named args become invocation args for the curried
      // modifier (merged with curried args by createEmberModifierHelper).
      const extraPositional: SerializedValue[] = mod.params.map((p) => {
        const result = getVisit(ctx)(ctx, p, false);
        return result && isSerializedValue(result) ? result : literal(null);
      });
      const namedMap = new Map<string, SerializedValue>();
      for (const pair of mod.hash.pairs) {
        const value = getVisit(ctx)(ctx, pair.value, false);
        if (value && isSerializedValue(value)) namedMap.set(pair.key, value);
      }
      // positional[0] = the dynamic modifier expression
      // positional[1..] = extra invocation args
      const dynModValue = helper(
        INTERNAL_HELPERS.DYNAMIC_MODIFIER,
        [subSerialized, ...extraPositional],
        namedMap,
        modRange,
      );
      events.push([EVENT_TYPE.ON_CREATED, dynModValue, modRange]);
      continue;
    }

    if (mod.path.type !== 'PathExpression') continue;

    const modRange = getNodeRange(mod);
    const modPathRange = getNodeRange(mod.path);
    const modName = getPathExpressionString(mod.path);

    // Native-on fast path only when `on` is the keyword (not a scope shadow).
    // If a scope binding named `on` exists (e.g. via setModifierManager + strict-mode
    // scope: () => ({ on })), the user's modifier must take effect — fall through to
    // the generic custom-modifier path which respects scope bindings.
    const isShadowedOn = modName === 'on' && ctx.scopeTracker.hasBinding('on');
    // Ember native layer: an unbound `{{on}}` is Ember's built-in `on`
    // modifier (strict-mode auto-import parity) — it takes the generic modifier
    // path below and is emitted as `$_maybeModifier("on", …)`, which the host
    // modifier manager resolves (Glimmer `on` semantics: listener re-added only
    // when its inputs change, once/passive/capture, argument asserts).
    if (modName === 'on' && !isShadowedOn && !ctx.flags.EMBER_NATIVE) {
      // Native event handler
      const eventName = mod.params[0];
      if (eventName?.type === 'StringLiteral') {
        const handler = mod.params[1];
        const handlerResult = handler ? getVisit(ctx)(ctx, handler, false) : null;

        const positionalValues: SerializedValue[] = [];
        if (handlerResult && isSerializedValue(handlerResult)) {
          positionalValues.push(handlerResult);
        } else if (typeof handlerResult === 'string') {
          positionalValues.push(literal(handlerResult));
        } else {
          positionalValues.push(literal(null));
        }

        for (const tailParam of mod.params.slice(2)) {
          const result = getVisit(ctx)(ctx, tailParam, false);
          if (result && isSerializedValue(result)) {
            positionalValues.push(result);
          } else if (typeof result === 'string') {
            positionalValues.push(literal(result));
          } else {
            positionalValues.push(literal(null));
          }
        }

        events.push([
          eventName.value,
          helper(INTERNAL_HELPERS.ON_HANDLER, positionalValues, new Map(), modRange),
          modRange,
        ]);
      }
    } else {
      // Custom modifier - preserve positional param source ranges
      // by using structured helper() value instead of raw string.
      // The element serializer (buildEvents) wraps this in ($n) => mod($n, ...args)
      const positionalValues: SerializedValue[] = mod.params.map((p) => {
        const result = getVisit(ctx)(ctx, p, false);
        if (result && isSerializedValue(result)) return result;
        return literal(null);
      });
      const namedMap = new Map<string, SerializedValue>();
      for (const pair of mod.hash.pairs) {
        const value = getVisit(ctx)(ctx, pair.value, false);
        if (value && isSerializedValue(value)) {
          namedMap.set(pair.key, value);
        }
      }
      const modValue = helper(modName, positionalValues, namedMap, modRange, modPathRange);
      events.push([EVENT_TYPE.ON_CREATED, modValue, modRange]);
    }
  }

  return events;
}

/**
 * Result of text child optimization.
 */
interface TextChildOptimization {
  children: HBSChild[];
  additionalEvents: EventTuple[];
}

/**
 * Optimize single text child into textContent event.
 * Returns both the optimized children array and any additional events to add.
 * This is a pure function - it does not mutate any inputs.
 */
function optimizeTextChild(
  tag: string,
  children: HBSChild[],
  emberNative = false,
  argComponent = false
): TextChildOptimization {
  const noChange = { children, additionalEvents: [] };

  // Ember: a lowercase PATH tag (`<card.title>Hello</card.title>`, native) or
  // an `@`-headed tag (`<@comp>text</@comp>`, native and compat) is a dynamic
  // component — its text child is the component's default block, not a
  // `textContent` binding (which would land in the forwarded attributes and
  // drop the block).
  if (argComponent || (emberNative && tag.includes('.'))) return noChange;

  if (children.length !== 1) return noChange;

  const child = children[0];
  if (typeof child !== 'string' && !isSerializedValue(child)) return noChange;

  // Ember native layer (G15): a dynamic `{{value}}` child is Glimmer dynamic
  // CONTENT — it may be (or later become) a SafeString (trusted HTML), a DOM
  // node or a component, which a `textContent` binding would stringify. Only
  // static text folds.
  if (emberNative && typeof child !== 'string') return noChange;

  // A trusting mustache (`{{{expr}}}` → `helper(TRUSTED_HTML, …)`, lowered to
  // `$_html(…)`) is a NODE-producing helper — it returns a live DOM range, not a
  // string — so it must stay a child in the children array. Folding it into a
  // `@textContent` binding would stringify the carrier (`[object Object]`).
  // The same holds for the Ember `{{outlet}}` marker (`$_outlet(…)`, G3): it
  // renders a component.
  if (
    isSerializedValue(child) &&
    child.kind === 'helper' &&
    (child.name === INTERNAL_HELPERS.TRUSTED_HTML ||
      child.name === INTERNAL_HELPERS.OUTLET ||
      child.name === INTERNAL_HELPERS.MOUNT ||
      child.name === INTERNAL_HELPERS.LOOSE_APPEND)
  ) {
    return noChange;
  }

  // Don't optimize for special tags or slots
  if (tag.startsWith(':') || tag.toLowerCase() !== tag) return noChange;

  // Don't optimize if child contains special symbols
  const childStr = typeof child === 'string' ? child : serializeValueToString(child);
  if (childStr.includes('SLOT') || childStr.includes('...')) return noChange;

  // Return empty children and textContent event
  const textValue = typeof child === 'string' ? literal(child) : child;
  return {
    children: [],
    additionalEvents: [[EVENT_TYPE.TEXT_CONTENT, textValue]],
  };
}

// --- Compat mode: onclick={{expr}} → {{on "click" expr}} ---

/**
 * Rewrite on<event> HTML attributes to {{on "event" expr}} modifiers on the AST.
 *
 * The Glimmer parser produces AttrNode for `onclick={{this.handler}}`.
 * We convert matching attrs to ElementModifierStatements so the existing
 * modifier processing in processEvents() handles them as proper event bindings.
 *
 * Only active in IS_GLIMMER_COMPAT_MODE.
 */
function rewriteOnEventAttributes(node: ASTv1.ElementNode): void {
  const attrsToRemove: number[] = [];

  for (let i = 0; i < node.attributes.length; i++) {
    const attr = node.attributes[i]!;
    const name = attr.name.toLowerCase();

    // Match on<eventname> pattern
    if (!name.startsWith('on') || name.length <= 2) continue;
    const eventName = name.slice(2);
    if (!HTML_EVENT_NAMES.has(eventName)) continue;

    // The value must be a MustacheStatement (e.g., onclick={{this.handler}})
    if (attr.value.type !== 'MustacheStatement') continue;

    // Build an {{on "eventName" expr}} modifier
    const mustache = attr.value as ASTv1.MustacheStatement;
    // When the value mustache carries params or hash (e.g.
    // onclick={{fn this.x row}}), the handler expression is a helper
    // invocation. Carrying only `mustache.path` discards the args and
    // resolves `fn`/etc. to a bare path → "this.fn is not a function".
    // Wrap the whole invocation as a SubExpression so we emit the
    // proven-correct {{on "click" (fn this.x row)}} form. Zero-arg
    // (onclick={{this.create}}) keeps the bare path.
    const handlerHasArgs =
      mustache.params.length > 0 || mustache.hash.pairs.length > 0;
    const handlerExpr: ASTv1.Expression = handlerHasArgs
      ? ({
          type: 'SubExpression',
          path: mustache.path,
          params: mustache.params,
          hash: mustache.hash,
          loc: mustache.loc,
        } as ASTv1.SubExpression)
      : (mustache.path as ASTv1.Expression);
    const onModifier: ASTv1.ElementModifierStatement = {
      type: 'ElementModifierStatement',
      path: {
        type: 'PathExpression',
        original: 'on',
        parts: ['on'],
        head: { type: 'VarHead', name: 'on', original: 'on', loc: attr.loc } as any,
        tail: [],
        this: false,
        data: false,
        loc: attr.loc,
      } as ASTv1.PathExpression,
      params: [
        {
          type: 'StringLiteral',
          value: eventName,
          original: eventName,
          loc: attr.loc,
        } as ASTv1.StringLiteral,
        handlerExpr,
      ],
      hash: {
        type: 'Hash',
        pairs: [],
        loc: attr.loc,
      } as ASTv1.Hash,
      loc: attr.loc,
    };

    node.modifiers.push(onModifier);
    attrsToRemove.push(i);
  }

  // Remove converted attributes (reverse order to preserve indices)
  for (let i = attrsToRemove.length - 1; i >= 0; i--) {
    node.attributes.splice(attrsToRemove[i]!, 1);
  }
}

// --- Compat mode: ...attributes local override tracking ---

/**
 * Mark attributes that appear AFTER `...attributes` as local overrides.
 *
 * In Ember, attrs after `...attributes` override forwarded attrs; attrs before
 * are overridden by forwarded values. GXT always gives forwarded attrs priority,
 * so we add a `__splatLocal__` marker attribute listing the attribute names that
 * should override forwarded values. The runtime reads this marker to apply
 * correct precedence.
 *
 * Only active in IS_GLIMMER_COMPAT_MODE.
 */
function rewriteSplatLocalOverrides(node: ASTv1.ElementNode): void {
  // Find the index of ...attributes in the attribute list
  let splatIndex = -1;
  for (let i = 0; i < node.attributes.length; i++) {
    if (node.attributes[i]!.name === '...attributes') {
      splatIndex = i;
      break;
    }
  }

  if (splatIndex === -1) return;

  // Collect attribute names that come AFTER ...attributes
  const localOverrideNames: string[] = [];
  let hasClassAfterSplat = false;

  for (let i = splatIndex + 1; i < node.attributes.length; i++) {
    const attr = node.attributes[i]!;
    const name = attr.name;
    // Skip @-prefixed args and already-existing markers
    if (name.startsWith('@') || name === '__splatLocal__') continue;
    if (name === 'class') {
      hasClassAfterSplat = true;
    } else {
      localOverrideNames.push(name);
    }
  }

  if (localOverrideNames.length === 0 && !hasClassAfterSplat) return;

  // Build marker value: non-class attrs + optional __class__ marker
  const markerParts = [...localOverrideNames];
  if (hasClassAfterSplat) markerParts.push('__class__');

  // Check if __splatLocal__ already exists
  const hasMarker = node.attributes.some(a => a.name === '__splatLocal__');
  if (hasMarker) return;

  // Add __splatLocal__ marker attribute
  node.attributes.push({
    type: 'AttrNode',
    name: '__splatLocal__',
    value: {
      type: 'TextNode',
      chars: markerParts.join(','),
      loc: node.loc,
    } as ASTv1.TextNode,
    loc: node.loc,
  } as ASTv1.AttrNode);
}

// --- Compat mode: PascalCase → kebab-case for known built-in components ---

/**
 * Known PascalCase component names that should be converted to kebab-case.
 */
const PASCAL_TO_KEBAB_MAP: Record<string, string> = {
  LinkTo: 'link-to',
  Outlet: 'outlet',
};

/**
 * Transform known PascalCase built-in component names to kebab-case.
 * e.g. "LinkTo" → "link-to", "Outlet" → "outlet"
 * Unknown PascalCase names are left unchanged.
 */
function transformPascalToKebab(tag: string): string {
  return PASCAL_TO_KEBAB_MAP[tag] ?? tag;
}

/**
 * Transform Foo::Bar namespaced component tags to foo--bar kebab-case.
 * Each PascalCase segment is converted to kebab-case, then joined with '--'.
 */
function transformNamespacedTag(tag: string): string {
  const segments = tag.split('::');
  return segments.map(toKebabCase).join('--');
}

/**
 * Convert a PascalCase string to kebab-case.
 * e.g. "FooBar" → "foo-bar", "HTMLElement" → "html-element"
 */
function toKebabCase(segment: string): string {
  let result = '';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    const upper = ch >= 'A' && ch <= 'Z';
    if (upper) {
      // Insert hyphen before uppercase letter unless at start
      // or previous char is also uppercase and next is uppercase (acronym interior)
      if (i > 0) {
        const prevUpper = segment[i - 1]! >= 'A' && segment[i - 1]! <= 'Z';
        const nextUpper = i + 1 < segment.length && segment[i + 1]! >= 'A' && segment[i + 1]! <= 'Z';
        if (!prevUpper || !nextUpper) {
          result += '-';
        }
      }
      result += ch.toLowerCase();
    } else {
      result += ch;
    }
  }
  return result;
}
