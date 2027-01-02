/**
 * Core type definitions for the new compiler architecture.
 * All types are explicitly defined here to ensure type safety throughout.
 */

// Type-only import: used for the public `CompileOptions.transforms` hook so
// callers can supply standard `@glimmer/syntax` AST plugins/visitors. This is
// erased at build time and adds no runtime dependency.
import type { ASTPluginBuilder, NodeVisitor } from '@glimmer/syntax';
import type { JSExpression } from './builder/types';

// ============================================================================
// Source Range & Mapping Types
// ============================================================================

/**
 * Represents a range in the source code.
 */
export interface SourceRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Represents a range in the generated code.
 */
export interface GeneratedRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Types of AST nodes that can be mapped.
 */
export type MappingSource =
  | 'Template'
  | 'ElementNode'
  | 'TextNode'
  | 'MustacheStatement'
  | 'BlockStatement'
  | 'PathExpression'
  | 'StringLiteral'
  | 'NumberLiteral'
  | 'BooleanLiteral'
  | 'NullLiteral'
  | 'UndefinedLiteral'
  | 'SubExpression'
  | 'Hash'
  | 'HashPair'
  | 'AttrNode'
  | 'ConcatStatement'
  | 'ComponentNode'
  | 'ControlNode'
  | 'SlotNode'
  | 'Synthetic';

/**
 * A node in the mapping tree representing source-to-generated mappings.
 */
export interface MappingTreeNode {
  readonly sourceRange: SourceRange;
  readonly generatedRange: GeneratedRange;
  readonly sourceNode: MappingSource;
  readonly children: MappingTreeNode[];
  /** Identifier name for source map `names` array (enables debugger hover resolution) */
  readonly name?: string;
}

// ============================================================================
// Compiler Flags
// ============================================================================

/**
 * Immutable compiler configuration flags.
 */
export interface CompilerFlags {
  readonly IS_GLIMMER_COMPAT_MODE: boolean;
  readonly WITH_HELPER_MANAGER: boolean;
  readonly WITH_MODIFIER_MANAGER: boolean;
  /** Enable eval support - passes context to $_maybeHelper for $_eval access. Default: false */
  readonly WITH_EVAL_SUPPORT: boolean;
  /** Enable type-directed optimization. Requires typeHints in CompileOptions. Default: false */
  readonly WITH_TYPE_OPTIMIZATION: boolean;
  /** Ember integration mode — bare names compile to this.name instead of $_maybeHelper. Default: false */
  readonly WITH_EMBER_INTEGRATION?: boolean;
  /**
   * Force the SYNC list primitives for every `{{#each}}`: the control-flow
   * serializer emits `$_eachSync`/`$_eachSyncRecycled` in place of
   * `$_each`/`$_eachRecycled`, exactly as if every block carried `sync=true`.
   * See the matching flag in plugins/flags.ts. Default: false.
   */
  readonly FORCE_SYNC_LIST?: boolean;
  /**
   * Ember-dialect quoted-attribute concat. When true, interpolated quoted
   * attribute values emit `$_qStr([...])` (Ember string-coercion semantics)
   * instead of `[...].join("")`. Default: false.
   */
  readonly EMBER_ATTR_CONCAT?: boolean;
  /**
   * Ember-dialect `{{#in-element}}` insertBefore semantics. When true the
   * control-flow serializer reads the `insertBefore=` hash and emits the render
   * mode as a 4th `$_inElement(target, roots, ctx, MODE)` argument (CLEAR by
   * default, APPEND for `insertBefore=null`, dev-assert for a non-null literal).
   * Off (default) emits the historic 3-arg call. The block's body is then also
   * placed as the first elements of a template are (the namespace of its
   * elements is the destination's). See plugins/flags.ts.
   */
  readonly EMBER_IN_ELEMENT?: boolean;
  /**
   * Trusted-HTML (triple-mustache) support. When true, a CONTENT-position
   * trusting mustache (`{{{expr}}}`) emits `$_html(() => expr, this)` (the
   * runtime raw-HTML node helper). Off (default) keeps gxt's historic behaviour
   * (a trusting mustache is treated like an escaped `{{expr}}`). Host opt-in
   * (the Ember bridge). See plugins/flags.ts.
   */
  readonly EMBER_TRUSTED_HTML?: boolean;
  /**
   * Ember NATIVE layer dialect. When true, block-param member taps emit the
   * non-defining `$__tag(obj, 'k')` instead of `$__cellFor(obj, 'k')` (the
   * template-function `$_tpl` brand is applied by the module assembler,
   * plugins/test.ts). Off (default) keeps compat/standalone output
   * byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_NATIVE?: boolean;
  /**
   * Ember `{{outlet}}` keyword (G3). When true, `{{outlet}}` — unless `outlet`
   * is a genuine binding (block param / lexical scope) — emits `$_outlet(ctx)`
   * (renders the host outlet component) instead of `$_slot("default")`. Off
   * (default) keeps compat/standalone output byte-identical. See
   * plugins/flags.ts.
   */
  readonly EMBER_OUTLET?: boolean;
  /**
   * Ember property tags (G8). When true, every member segment of a `this.*`,
   * `@arg.*`, block-param or let-binding path emits the non-defining tap
   * `$__tag(obj, "key")` (consumes the property tag via the host `getProp`
   * hook, returns the value) instead of a plain member read. Off (default)
   * keeps compat/standalone output byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_PROPERTY_TAGS?: boolean;
  /**
   * Ember template self (G6). When true, `this` path heads emit `$s` (declared
   * by the template wrapper as `const $s = $_self(this)`), separating the
   * template's self from its render node. Off (default) keeps compat/standalone
   * output byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_SELF?: boolean;
  /**
   * Ember loose-mode resolution (G11). When true, a template compiled with
   * `strictMode: false` (CompileOptions.strictMode) resolves free component /
   * component-or-helper names through the host by name: `<FooBar>` /
   * `<Foo::Bar>` / `{{#foo-bar}}` / `{{component "foo-bar"}}` emit
   * `$_c("foo-bar", …)`, a content-position `{{foo-bar …}}` emits
   * `$_looseAppend(…)`. Off (default) — or a strict template — keeps
   * compat/standalone output byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_LOOSE_COMPONENTS?: boolean;
  /**
   * Ember template text (compat). When true, a template is parsed as Glimmer
   * parses it (Handlebars standalone-line and `~` whitespace control, entities
   * decoded by the tokenizer) and every whitespace-only text node that parse
   * produced is kept, as EMBER_NATIVE does. Off (default) keeps compat and
   * standalone output byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_WHITESPACE?: boolean;
  /**
   * Ember argument labels (a debug build's opt-in). When true, an Ember
   * helper / modifier call site (`$_maybeHelper` / `$_maybeModifier`) whose
   * arguments include a path passes the source text of those paths as a
   * trailing labels argument (`{ positional: [...], named: {...} }`), so the
   * host can give each argument reference Glimmer's debug label (`this.foo`).
   * Off (default) keeps compat, native and standalone output byte-identical.
   * See plugins/flags.ts.
   */
  readonly EMBER_ARG_LABELS?: boolean;
  /**
   * Ember template order (a host opt-in). When true, a content mustache
   * followed, in the same list of content, by an item that runs code when the
   * list is built (a component, a block, `{{yield}}`, an element holding one,
   * a helper call or a modifier) emits `$_eager(() => …)`: it is read where
   * the template has it, before that item, as Glimmer evaluates a template.
   * Off (default) keeps compat, native and standalone output byte-identical.
   * See plugins/flags.ts.
   */
  readonly EMBER_TEMPLATE_ORDER?: boolean;
  /**
   * Ember `{{#each-in}}` keyword (a host opt-in; EMBER_NATIVE implies it). When
   * true, `{{#each-in obj key=K as |key value|}}` is an `each` over
   * `$__eachIn(obj, K)` keyed by the row keys of its entries. Off (default)
   * keeps compat and standalone output byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_EACH_IN?: boolean;
  /**
   * Ember keyword helpers (a host opt-in). When true, a free `mut`,
   * `readonly` or `unbound` is a call of a helper of the host (`$_mut` /
   * `$_set` / `$_mutGet` / `$_setGet`, `$_readonly`, `$_unbound`), named in
   * `CompileResult.usedKeywords`. Off (default) keeps compat, native and
   * standalone output byte-identical. See plugins/flags.ts.
   */
  readonly EMBER_KEYWORDS?: boolean;
}

/**
 * Diagnostic formatting options.
 */
export interface DiagnosticsOptions {
  /** Number of context lines to include around diagnostics. Default: 1 */
  readonly contextLines?: number;
  /** Optional filename to include in diagnostics */
  readonly filename?: string;
  /** Base offset to add to all source ranges (for templates inside larger files) */
  readonly baseOffset?: number;
}

/**
 * Default compiler flags.
 */
export const DEFAULT_FLAGS: CompilerFlags = Object.freeze({
  IS_GLIMMER_COMPAT_MODE: true,
  WITH_HELPER_MANAGER: false, // Must match runtime default (plugins/flags.ts)
  WITH_MODIFIER_MANAGER: false, // Must match runtime default (plugins/flags.ts)
  WITH_EVAL_SUPPORT: false, // Enable only when template uses eval option (reduces bundle size)
  WITH_TYPE_OPTIMIZATION: false,
  FORCE_SYNC_LIST: false, // Emit sync list primitives for every {{#each}} (host opt-in)
  EMBER_ATTR_CONCAT: false, // $_qStr ember-dialect quoted-attr concat (host opt-in)
  EMBER_IN_ELEMENT: false, // $_inElement insertBefore mode arg (host opt-in)
  EMBER_TRUSTED_HTML: false, // $_html trusted-HTML node helper for {{{...}}} (host opt-in)
  EMBER_NATIVE: false, // Ember native layer: $__tag taps + $_tpl brand (host opt-in)
  EMBER_OUTLET: false, // {{outlet}} -> $_outlet(ctx) host outlet component (host opt-in)
  EMBER_PROPERTY_TAGS: false, // $__tag(obj, "k") member taps on this/@arg/block-param paths (host opt-in)
  EMBER_SELF: false, // `this` path heads read `$s = $_self(this)` (host opt-in)
  EMBER_LOOSE_COMPONENTS: false, // loose templates resolve free names by name (host opt-in)
  EMBER_WHITESPACE: false, // Glimmer's parse and whitespace text nodes (host opt-in)
  EMBER_ARG_LABELS: false, // source paths of helper / modifier arguments (host opt-in, debug)
  EMBER_TEMPLATE_ORDER: false, // $_eager(() => …) content read in template order (host opt-in)
  EMBER_EACH_IN: false, // {{#each-in}} -> each over $__eachIn(obj, key) (host opt-in)
  EMBER_KEYWORDS: false, // free mut / readonly / unbound -> the host's keyword helpers (host opt-in)
});

/**
 * Creates compiler flags with optional overrides.
 */
export function createFlags(overrides: Partial<CompilerFlags> = {}): CompilerFlags {
  return Object.freeze({
    ...DEFAULT_FLAGS,
    ...overrides,
  });
}

// ============================================================================
// Binding Types
// ============================================================================

/**
 * Types of bindings that can exist in a scope.
 */
export type BindingKind =
  | 'component'    // Imported/local component
  | 'helper'       // Helper function
  | 'modifier'     // Modifier function
  | 'block-param'  // Block parameter (e.g., |item| in {{#each}})
  | 'let-binding'  // Let block binding
  | 'arg'          // Component argument (@arg)
  | 'this';        // this context

/**
 * Information about a binding in a scope.
 */
/** See `BindingInfo.letSource`. */
export interface LetWriteSource {
  /** The let's built expression of the object written to. */
  readonly parent: JSExpression;
  readonly key: string;
  /** The getter of `parent` the let declares, once an argument uses it. */
  parentVar: string | null;
}

export interface BindingInfo {
  readonly kind: BindingKind;
  readonly name: string;
  readonly originalName?: string;  // For renamed bindings
  readonly sourceRange?: SourceRange;
  /**
   * True for the `{{#each}}` index block param (the 2nd param). Unlike the
   * item param (a raw value), the index is a reactive Cell read via `.value`,
   * so the Ember-dialect row-item cell tap must NOT `cellFor`-tap it.
   */
  readonly isEachIndex?: boolean;
  /**
   * True for block params of a recycled `{{#each ... key="@recycle"}}`. Those
   * params bind to a per-row STATE object whose props are forwarding accessors
   * over a re-pointable holder; a `cellFor` tap would clobber that reference-
   * swap channel, so recycled-row params are excluded from the row-item tap.
   */
  readonly recycledRow?: boolean;
  /**
   * True for a block param read through a reference: the item of a positional
   * `{{#each}}` row or the key or value of an `{{#each-in}}` row, read through
   * the row's item reference (serializers/control.ts `itemReferenceReads`),
   * and under the Ember dialect a slot's block param, read through `$__bpv`
   * (serializers/element.ts buildSlots). Its value can change while the block
   * stays, so a construct that would read it once — a component invocation
   * `<Item />` — reads it through a getter instead.
   */
  readonly itemReference?: boolean;
  /**
   * Ember compat: where a write of a `{{#let}}` binding of a path goes, found
   * at the let — in its scope, where the path's names mean what they mean
   * there: the object (`parent`, the let's built expression of it) and the
   * property. A component argument that is the binding writes there
   * (serializers/value.ts `withArgSource`), through a getter of `parent` the
   * let declares (`parentVar`) when an argument uses it.
   */
  readonly letSource?: LetWriteSource;
  /**
   * The JS identifier a `{{#let}}` binding is DECLARED and REFERENCED under,
   * when it differs from its (reserved-word-escaped) template name. Set only
   * when the binding's name occurs in one of the let's own value expressions
   * (`{{#let (hash a=1) as |hash|}}`, `{{#let b a as |a b|}}`): Glimmer
   * evaluates let values in the OUTER scope, but a JS `let` is in scope for its
   * whole block, so keeping the name would make the value read the binding
   * itself (infinite recursion / TDZ). See serializers/control.ts buildLet.
   */
  readonly emitName?: string;
}

// ============================================================================
// Serialized Value Types (Replaces $: magic strings)
// ============================================================================

/**
 * Base interface for all serialized values.
 */
interface SerializedValueBase {
  readonly sourceRange?: SourceRange;
}

/**
 * A literal value (string, number, boolean, null, undefined).
 */
export interface LiteralValue extends SerializedValueBase {
  readonly kind: 'literal';
  readonly value: string | number | boolean | null | undefined;
}

/**
 * A path expression (e.g., this.foo.bar, @arg).
 */
interface PathValueBase extends SerializedValueBase {
  readonly kind: 'path';
  readonly expression: string;
  readonly isArg: boolean;
}

export type PathValue =
  | (PathValueBase & {
      readonly parts: readonly PathPart[];
      readonly rootRange?: SourceRange;
    })
  | (PathValueBase & {
      readonly parts?: undefined;
      readonly rootRange?: undefined;
    });

export interface PathPart {
  readonly name: string;
  readonly range?: SourceRange;
}

/**
 * A spread expression (e.g., ...attributes).
 */
export interface SpreadValue extends SerializedValueBase {
  readonly kind: 'spread';
  readonly expression: string;
}

/**
 * Raw JavaScript code (already serialized).
 */
export interface RawValue extends SerializedValueBase {
  readonly kind: 'raw';
  readonly code: string;
}

/**
 * A helper/subexpression call.
 */
export interface HelperValue extends SerializedValueBase {
  readonly kind: 'helper';
  readonly name: string;
  readonly positional: SerializedValue[];
  readonly named: Map<string, SerializedValue>;
  /** Source range of the helper path expression (for source map name resolution) */
  readonly pathRange?: SourceRange;
  /**
   * Ember compat: the call is a mustache in content position (`{{helper arg}}`,
   * `{{(helper arg)}}`), whose result is content as it is (see `contentCall`).
   */
  readonly content?: boolean;
}

/**
 * A getter wrapper (() => value) for lazy evaluation.
 * Used for reactive values that need to be re-evaluated.
 */
export interface GetterValue extends SerializedValueBase {
  readonly kind: 'getter';
  readonly value: SerializedValue;
}

/**
 * A concatenation of parts: [part1, part2, ...].join('')
 * Used for attribute interpolation like class="foo {{bar}} baz".
 */
export interface ConcatValue extends SerializedValueBase {
  readonly kind: 'concat';
  readonly parts: SerializedValue[];
}

/**
 * Union of all serialized value types.
 */
export type SerializedValue =
  | LiteralValue
  | PathValue
  | SpreadValue
  | RawValue
  | HelperValue
  | GetterValue
  | ConcatValue;

// ============================================================================
// HBS Node Types (Internal Representation)
// ============================================================================

/**
 * A runtime symbol reference for dynamic tags (namespace providers, dynamic components).
 * Replaces the `$:` magic prefix with a proper type.
 */
export interface RuntimeTag {
  readonly type: 'runtime';
  readonly symbol: string;
}

/**
 * Tag can be either:
 * - A static string (HTML element names like 'div', component names like 'MyComponent')
 * - A RuntimeTag (for namespace providers like $_SVGProvider, dynamic components)
 *
 * Use `isRuntimeTag()` to check the variant and `getTagName()` to get the string representation.
 */
export type HBSTag = string | RuntimeTag;

/**
 * Attribute tuple: [key, value, sourceRange?]
 */
export type AttributeTuple = readonly [string, SerializedValue, SourceRange?, SourceRange?];

/**
 * Event tuple: [eventName, handler, sourceRange?]
 */
export type EventTuple = readonly [string, SerializedValue, SourceRange?];

/**
 * Property tuple: [propName, value, sourceRange?]
 */
export type PropertyTuple = readonly [string, SerializedValue, SourceRange?];

/**
 * Represents an element or component node.
 */
export interface HBSNode {
  /** Type discriminator for reliable type guards */
  readonly _nodeType: 'element';
  readonly tag: HBSTag;
  readonly attributes: readonly AttributeTuple[];
  readonly properties: readonly PropertyTuple[];
  readonly events: readonly EventTuple[];
  readonly children: readonly HBSChild[];
  readonly blockParams: readonly string[];
  /** Source ranges for element block params (if available) */
  readonly blockParamRanges?: ReadonlyArray<SourceRange>;
  readonly selfClosing: boolean;
  readonly hasStableChild: boolean;
  readonly sourceRange?: SourceRange;
  /** Source range of just the tag name (for component source mapping) */
  readonly tagRange?: SourceRange;
  /**
   * Ember loose mode (G11, EMBER_LOOSE_COMPONENTS): `tag` is a component NAME
   * the host resolves at runtime (`$_c("foo-bar", …)` →
   * `$_MANAGERS.component`), not a lexical binding or an HTML element.
   */
  readonly byName?: boolean;
  /**
   * Glimmer compat mode: a curly component block (`{{#foo-bar}}…{{/foo-bar}}`,
   * tag `FooBar`), a component invoked by its registry name
   * (`$_c('FooBar', …)`) with its block as a slot, wherever it is in the
   * template.
   */
  readonly compatComponent?: boolean;
  /**
   * `{{component this.x}}` lowered to a dynamic component element (`tag`
   * `this.x`): not an angle-bracket invocation, so `$_dc` gets no tag-path
   * debug label (its node is named by the definition).
   */
  readonly componentKeyword?: boolean;
  /**
   * Glimmer compat mode: a lowercase dashed source tag (`<x-foo>`), a custom
   * element, never a component invocation (see `visitElement`).
   */
  readonly customElement?: boolean;
}

/**
 * Control flow expression types.
 */
export type ControlType = 'if' | 'each' | 'yield' | 'in-element' | 'let';

/**
 * A single binding in a let block: name, value expression, and whether
 * the value is a compile-time primitive (no getter wrapper needed).
 */
export interface LetBinding {
  readonly name: string;
  readonly value: SerializedValue;
  readonly isPrimitive: boolean;
}

/**
 * Ember-dialect `{{#in-element}}` render mode, derived from the `insertBefore=`
 * hash under the EMBER_IN_ELEMENT flag. Drives the 4th `$_inElement` argument:
 *   - `clear`  → replace the target's content (default / `insertBefore=undefined`)
 *   - `append` → append into the target (`insertBefore=null`)
 *   - `unsupported` → Ember allows only `null`; `received` carries the offending
 *      literal for the runtime dev-assertion message.
 */
export type InElementMode =
  | { readonly kind: 'clear' }
  | { readonly kind: 'append' }
  | { readonly kind: 'unsupported'; readonly received: string };

/**
 * Represents a control flow expression (if, each, yield, etc.).
 */
export interface HBSControlExpression {
  /** Type discriminator for reliable type guards */
  readonly _nodeType: 'control';
  readonly type: ControlType;
  readonly condition: SerializedValue;
  readonly children: readonly HBSChild[];
  readonly inverse: readonly HBSChild[] | null;
  readonly blockParams: readonly string[];
  /** Source ranges for block params in the opening statement (if available) */
  readonly blockParamRanges?: ReadonlyArray<SourceRange>;
  readonly key: string | null;
  readonly isSync: boolean;
  readonly sourceRange?: SourceRange;
  /** Let block bindings (only present when type === 'let') */
  readonly letBindings?: readonly LetBinding[];
  /**
   * In-element render mode (only present when type === 'in-element' and the
   * EMBER_IN_ELEMENT flag is on). Absent → emit the historic 3-arg call.
   */
  readonly inElementMode?: InElementMode;
  /**
   * `{{#each-in obj as |key value|}}` (G5, EMBER_NATIVE): an `each` over the
   * `$__eachIn(obj)` entry pairs whose row callback destructures each pair
   * into these block params (`([key, value], $index, ctx) => …`).
   */
  readonly eachInParams?: readonly string[];
  /**
   * `{{yield …}}` params as VALUES (only under the EMBER_NATIVE flag). The
   * yield serializer builds them with the JSExpression serializer and the
   * enclosing render context, so helper calls in yield params go through
   * `$_maybeHelper` (host helper manager, call-site keyed on the block ctx)
   * instead of the string serializer's direct calls. A plain string entry is
   * raw code (a visitor result that was already a string).
   */
  readonly nativeBlockParams?: ReadonlyArray<SerializedValue | string>;
}

/**
 * Union of all possible children in an HBS template.
 */
export type HBSChild =
  | string                  // Text content
  | SerializedValue         // Expression
  | HBSNode                 // Element/component
  | HBSControlExpression;   // Control flow

// ============================================================================
// Compiler Error/Warning Types
// ============================================================================

/**
 * Base interface for compiler diagnostics (errors and warnings).
 * Contains location information and optional formatting fields.
 */
export interface CompilerDiagnostic {
  readonly message: string;
  readonly sourceRange?: SourceRange;
  readonly code: string;
  /** Source line(s) containing the diagnostic */
  readonly snippet?: string;
  /** Pointer string (e.g., "    ^^^^^^") */
  readonly pointer?: string;
  /** Suggestion for fixing the issue */
  readonly hint?: string;
  /** 1-indexed line number */
  readonly line?: number;
  /** 1-indexed column number */
  readonly column?: number;
  /** Immediate character context (+-5 symbols) around the error for quick preview */
  readonly lexicalContext?: string;
  /** Filename where the error occurred */
  readonly filename?: string;
  /**
   * The original error thrown during parse/compile (e.g. the `@glimmer/syntax`
   * SyntaxError), preserved so a host can rethrow it UNCHANGED instead of
   * re-wrapping the reduced `message`. Both the compiler and the Ember host pin
   * the same `@glimmer/syntax`, so the original error's message, code-frame and
   * position match what the host would have produced itself
   * (emberjs/ember.js#21340 compile-error group). Only set for errors that
   * originate from a thrown exception; synthesized diagnostics (unknown
   * binding, W-codes) leave it undefined.
   */
  readonly originalError?: unknown;
}

/**
 * Compiler error with location information and optional formatting.
 * Errors are code prefixed with 'E' (e.g., E001).
 */
export interface CompilerError extends CompilerDiagnostic {}

/**
 * Compiler warning with location information and optional formatting.
 * Warnings are code prefixed with 'W' (e.g., W001).
 */
export interface CompilerWarning extends CompilerDiagnostic {}

// ============================================================================
// Compiler Result Types
// ============================================================================

/**
 * V3 Sourcemap format.
 */
export interface SourceMapV3 {
  version: 3;
  file?: string;
  sourceRoot?: string;
  sources: string[];
  sourcesContent?: (string | null)[];
  names: string[];
  mappings: string;
}

/**
 * Result of compiling a template.
 */
export interface CompileResult {
  readonly code: string;
  readonly mappingTree: MappingTreeNode;
  readonly errors: readonly CompilerError[];
  readonly warnings: readonly CompilerWarning[];
  readonly bindings: ReadonlySet<string>;
  /** V3 sourcemap (only present if sourcemap option is enabled) */
  readonly sourceMap?: SourceMapV3;
  /**
   * Ground truth: `true` when this template emitted a recycled entry point
   * ($_eachRecycled / $_eachSyncRecycled) for a `key="@recycle"` block. The
   * module assembler (plugins/test.ts) uses this to auto-import the recycle
   * entry points from '@lifeart/gxt/recycle' only when they are actually
   * emitted.
   */
  readonly usedRecycle: boolean;
  /**
   * Ground truth: `true` when this standalone template keys a list by
   * position (`$_itemRefKey`): the module assembler imports the item
   * reference follow runtime from '@lifeart/gxt/item-references'.
   */
  readonly usedItemRefs: boolean;
  /**
   * Ground truth: `true` when this template calls the host's `$_mount` (an
   * Ember `{{mount}}` under EMBER_NATIVE). `$_mount` is not a gxt export: the
   * module assembler imports it from the host's mount module, a runtime host
   * binds it itself.
   */
  readonly usedMount: boolean;
  /**
   * Ground truth: `true` when this template has foreign content: an element
   * of the SVG or MathML namespace (an `<svg>`, a `<math>` and what they
   * contain), or an element outside them that exists in SVG or MathML only
   * (`<circle>`, `<foreignObject>`, `<mrow>`, …), which renders as the child
   * of an SVG or MathML element outside the template. An element that is an
   * HTML element too (`<a>`, `<title>`, `<script>`, `<style>`) is none.
   * With EMBER_NATIVE the module assembler imports the SVG and MathML dom
   * api for an element outside a template, '@lifeart/gxt/foreign-dom', into
   * the modules that have such a template.
   */
  readonly usedForeignDom: boolean;
  /**
   * Ground truth: the host's keyword helpers this template calls
   * (EMBER_KEYWORDS: `$_mut`, `$_set`, `$_mutGet`, `$_setGet`, `$_readonly`,
   * `$_unbound`), in this order; empty without the flag.
   * They are no exports of gxt: the module assembler imports them from the
   * host's keyword module, a runtime host binds them itself.
   */
  readonly usedKeywords: readonly string[];
  /**
   * Ground truth: the host features this template needs when it renders, each
   * of which the gxt runtime asks its host for through a host hook:
   *   - `byName`: names resolved by the host (EMBER_LOOSE_COMPONENTS and a
   *     `strictMode: false` template: a free component, helper or modifier
   *     name, a `component` / `helper` / `modifier` keyword given a string);
   *   - `eachIn`: the entries of an `{{#each-in}}` source (`$__eachIn`,
   *     EMBER_NATIVE);
   *   - `debugger`: the `{{debugger}}` statement.
   * In this order. A host that implements one in a module of its own names
   * the module to the module assembler (`byNameRuntime`, `eachInRuntime`,
   * `debuggerRuntime`), which imports it into the modules that need it; a
   * runtime host reads `TemplateSource.hostFeatures`.
   */
  readonly usedHostFeatures: readonly HostFeature[];
  /**
   * Ground-truth preamble flags (see CompilerContext): `true` when the
   * compiled output actually references the corresponding wrapper-injected
   * local. Consumers (the runtime compiler in plugins/runtime-compiler.ts
   * and the module assembler in plugins/test.ts) inject the preamble local
   * iff its flag is set — `$a = this[$args]`, `$slots = $_GET_SLOTS(...)`,
   * `$fw = $_GET_FW(...)` — instead of substring-scanning the emitted code.
   */
  readonly usedArgsAlias: boolean;
  readonly usedSlots: boolean;
  readonly usedFw: boolean;
  /**
   * EMBER_SELF (G6): `true` when the output references the self alias `$s`, so
   * the wrapper must declare `const $s = $_self(this)`. Always `false` with the
   * flag off.
   */
  readonly usedSelf: boolean;
  /**
   * EMBER_LOOSE_COMPONENTS (G11): the free built-in helper names (`array`,
   * `fn`, `hash`, `unique-id`; sorted) a LOOSE template lowered to gxt
   * built-ins — Glimmer resolves them through the host resolver. Empty for a
   * strict template or with the flag off.
   */
  readonly looseBuiltins: readonly string[];
  /**
   * Ground-truth "the template declares block params" flag. `true` when the
   * compile registered any `as |…|` block param — a component/element block, a
   * `<:name … as |x|>` named block, or `{{#each … as |x|}}`. TEMPLATE-LEVEL
   * (one boolean for the whole compile, like `usedSlots`/`usedFw`), not
   * per-component. `{{#let … as |y|}}` local aliases are a distinct binding
   * kind and are NOT counted. Hosts (the Ember bridge) read this instead of
   * source-sniffing the compiled fn for `$_bp<n>` references (`hasBlockParamRef`
   * / `detectBlockParams`), which the ember dialect's block-params transform
   * emits as `this.$_bp0`-style member reads.
   */
  readonly usedBlockParams: boolean;

  // ==========================================================================
  // Ground-truth emission report (see plugins/compiler/emission-report.ts)
  //
  // Structured facts about what the compiler actually emitted, so hosts (the
  // Ember bridge in particular) route templates off data instead of regexing
  // `code`. All four are collected by the serializer at emission/resolution
  // time and are order-insensitive (arrays are deduped; treat as sets).
  // ==========================================================================

  /**
   * Unique runtime symbol names actually EMITTED as calls/references
   * (`$_tag`, `$_c`, `$_dc`, `$_eachSync`, `$_slot`, `$_inElement`, `$__log`,
   * `$_qStr`, …). Collected at the single identifier/runtime-ref emission
   * choke point in builder/serialize.ts (raw-embedded islands — {{log}},
   * {{unbound}}, dynamic-modifier hash — thread the same collector), so every
   * symbol in `code` is present. Excludes compiler-generated locals/keys
   * (`$fw`/`$slots`/`$a`/… — those are surfaced via usedFw/usedSlots/
   * usedArgsAlias).
   */
  readonly emittedSymbols: readonly string[];
  /**
   * The string literals passed as the first argument of emitted
   * `$_maybeHelper("name", …)` calls — the unresolved-name lookups. (Known
   * bindings pass a function reference, not a string, and are NOT listed here.)
   */
  readonly maybeHelperNames: readonly string[];
  /**
   * `true` when a string-form `$_maybeHelper(…)` emission lands as a NAMED-ARG
   * value — the `["@name", $_maybeHelper("n", [], this)]` tuple shape. The
   * serializer knows the position at build time (it constructs the tuple).
   */
  readonly maybeHelperInNamedArgPosition: boolean;
  /**
   * Which of the caller-provided `CompileOptions.bindings` the template
   * actually referenced (emitted as identifiers) — e.g. keyword-helper locals
   * `hash`/`fn`/`gxtEntriesOf` referenced as `hash(`/`fn(`/`gxtEntriesOf(`.
   * A member/bracket access to a binding (`foo.bar`) is attributed to its root
   * (`foo`). Conservative: shadowing a binding name with a block param can
   * over-report, which routes hosts to their safe legacy path.
   */
  readonly referencedBindings: readonly string[];
  /**
   * Every FREE identifier head the serializer emitted as a reference/call that
   * is NOT a `$`-namespace name (runtime symbols `$_*`/`$__*` AND compiler
   * locals `$a`/`$fw`/`$slots`/`$v`/`$n`/…), NOT a `ctx<N>` block-context
   * local, and NOT `this`/a JS keyword/literal. This catches names that were
   * never in `bindings` — the case `referencedBindings` cannot see. Example:
   * `{{yield (get this.x 'k')}}` emits a bare `get(...)` call (an unknown helper
   * lowered to a scope-variable reference), so `emittedIdentifiers` contains
   * `get` even though it is not a caller-provided binding. It lets a host
   * replace the last keyword-call regex over `code` with a set intersection:
   * `emittedIdentifiers ∩ {get, unbound, array, hash, concat, fn, mut, readonly,
   * helper, modifier}`.
   *
   * Deliberately a conservative SUPERSET: a referenced caller binding appears
   * in BOTH `referencedBindings` and here, and template block params
   * (`{{#each … as |item|}}` → `item`) appear here too — the choke point is a
   * string-level fact with no scope context, and over-reporting only routes a
   * host to its safe legacy path.
   */
  readonly emittedIdentifiers: readonly string[];
}

/**
 * Options for code formatting.
 */
export interface FormatOptions {
  /** Whether to format output with indentation. Default: false */
  readonly enabled: boolean;
  /** Indentation string (e.g., '  ' for 2 spaces). Default: '  ' */
  readonly indent: string;
  /** Newline string. Default: '\n' */
  readonly newline: string;
  /**
   * Base indentation to prepend to all output lines.
   * Useful when embedding compiled templates in indented contexts.
   * Default: '' (no base indentation)
   */
  readonly baseIndent: string;
  /**
   * Emit PURE annotations for tree-shaking.
   * Default: true when enabled is false (production), false when enabled is true (dev mode)
   */
  readonly emitPure: boolean;
}

/**
 * Default formatting options (minified).
 */
export const DEFAULT_FORMAT_OPTIONS: FormatOptions = Object.freeze({
  enabled: false,
  indent: '  ',
  newline: '\n',
  baseIndent: '',
  emitPure: true,
});

/**
 * Options for sourcemap generation.
 */
export interface SourceMapOptions {
  /** Generate sourcemap. Default: false */
  readonly enabled?: boolean;
  /** Include source content in the map. Default: true */
  readonly includeContent?: boolean;
  /** Generate inline sourcemap comment. Default: false */
  readonly inline?: boolean;
  /** Source root path */
  readonly sourceRoot?: string;
}

// ============================================================================
// Type Hint Types (for type-directed optimization)
// ============================================================================

/**
 * Reactivity classification for a template expression.
 * Used by type-directed optimization to select the code generation strategy.
 */
export type ReactivityHint = 'static' | 'reactive' | 'unknown';

/**
 * Type hint for a single property, argument, or helper return value.
 * Provided by external analysis tools (e.g., TypeScript type extraction).
 */
export interface PropertyTypeHint {
  /** General classification of the value type */
  readonly kind: 'primitive' | 'object' | 'function' | 'cell' | 'unknown';
  /** Whether the property is declared readonly */
  readonly isReadonly?: boolean;
  /** Whether the property has the @tracked decorator */
  readonly isTracked?: boolean;
  /** For literal types, the compile-time known value */
  readonly literalValue?: string | number | boolean;
}

/**
 * Type hints for template expressions.
 * Passed through CompileOptions to guide optimization decisions.
 */
export interface TypeHints {
  /** Maps "this.propertyName" -> type hint */
  readonly properties?: Readonly<Record<string, PropertyTypeHint>>;
  /** Maps "argName" (without @) -> type hint */
  readonly args?: Readonly<Record<string, PropertyTypeHint>>;
  /** Maps helper name -> return type hint */
  readonly helperReturns?: Readonly<Record<string, PropertyTypeHint>>;
}

/**
 * A single AST transform that runs on the parsed `@glimmer/syntax` AST after
 * `preprocess` and before glimmer-next's own lowering/codegen.
 *
 * Two shapes are accepted — the same ones classic Ember AST plugins use:
 *
 * - A bare {@link NodeVisitor} object, e.g.
 *   `{ MustacheStatement(node) { … }, ElementNode(node) { … } }`.
 * - An {@link ASTPluginBuilder} factory `(env) => ({ name, visitor })`, where
 *   `env` exposes `{ syntax, meta }` (`env.syntax.builders` mirrors
 *   `@glimmer/syntax`'s builders).
 *
 * Transforms mutate the AST in place; their return values are ignored.
 */
export type AstTransform = NodeVisitor | ASTPluginBuilder;

/**
 * Options for the compile() function.
 */
export interface CompileOptions {
  readonly flags?: Partial<CompilerFlags>;
  readonly bindings?: ReadonlySet<string>;
  readonly filename?: string;
  /** Code formatting options. When enabled, output is pretty-printed. */
  readonly format?: Partial<FormatOptions> | boolean;
  /** Sourcemap generation options. */
  readonly sourceMap?: SourceMapOptions | boolean;
  /** Diagnostic formatting options. */
  readonly diagnostics?: DiagnosticsOptions;
  /**
   * In loose mode, this hook allows embedding environments to customize the name of an
   * angle-bracket component.
   */
  readonly customizeComponentName?: (input: string) => string;
  /** CALLBACK to determine if a variable is in the lexical scope of the template. */
  readonly lexicalScope?: (variable: string) => boolean;
  /**
   * Ember template mode. `false` = a LOOSE (resolver-mode) template: under the
   * EMBER_LOOSE_COMPONENTS flag its free component / component-or-helper names
   * are resolved by name through the host (G11). `true` / omitted = strict
   * (the historic behaviour; `<template>` tags are always strict).
   */
  readonly strictMode?: boolean;
  /** Type hints for type-directed optimization. Only used when WITH_TYPE_OPTIMIZATION is true. */
  readonly typeHints?: TypeHints;
  /**
   * Public AST-transform hook. Standard `@glimmer/syntax`-style visitors/plugins
   * (the same shape classic Ember AST plugins use) that run on the parsed AST
   * **after `preprocess`, before lowering/codegen**, applied in order via
   * `@glimmer/syntax`'s `traverse`.
   *
   * When absent or empty, compilation behaves byte-for-byte identically to
   * having no hook at all — this is an opt-in feature.
   *
   * @example
   * ```typescript
   * compile('<div>{{greeting}}</div>', {
   *   transforms: [
   *     {
   *       MustacheStatement(node) {
   *         if (node.path.type === 'PathExpression' && node.path.original === 'greeting') {
   *           node.path.original = 'salutation';
   *           node.path.parts = ['salutation'];
   *         }
   *       },
   *     },
   *   ],
   * });
   * ```
   */
  readonly transforms?: readonly AstTransform[];
}

// ============================================================================
// Namespace Types
// ============================================================================

/**
 * A feature of a template that the gxt runtime asks its host for
 * (CompileResult.usedHostFeatures).
 */
export type HostFeature = 'byName' | 'eachIn' | 'debugger';

/**
 * XML namespaces for elements.
 */
export type ElementNamespace = 'html' | 'svg' | 'mathml';

/**
 * Context for element processing.
 */
export interface ElementContext {
  /** The namespace elements are created in (the namespace provider in effect). */
  readonly namespace: ElementNamespace;
  readonly parentNamespace: ElementNamespace;
  /**
   * The enclosing element, when it is an SVG or MathML element of the same
   * template: it decides which of its children leave its namespace.
   */
  readonly foreignParent?: ForeignParent | undefined;
}

/**
 * An SVG or MathML element, as the parent of the elements in it.
 */
export interface ForeignParent {
  readonly namespace: 'svg' | 'mathml';
  /** The tag name, lowercased. */
  readonly name: string;
  /** `<annotation-xml>` with an HTML `encoding`. */
  readonly htmlEncoding: boolean;
}

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Check if a value is an HBSNode.
 * Uses the _nodeType discriminator for reliable identification.
 */
export function isHBSNode(value: unknown): value is HBSNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_nodeType' in value &&
    (value as HBSNode)._nodeType === 'element'
  );
}

/**
 * Check if a value is an HBSControlExpression.
 * Uses the _nodeType discriminator for reliable identification.
 */
export function isHBSControlExpression(value: unknown): value is HBSControlExpression {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_nodeType' in value &&
    (value as HBSControlExpression)._nodeType === 'control'
  );
}

/**
 * Check if a value is a SerializedValue.
 */
export function isSerializedValue(value: unknown): value is SerializedValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    typeof (value as SerializedValue).kind === 'string'
  );
}

/**
 * Check if a child is a text string.
 */
export function isTextChild(child: HBSChild): child is string {
  return typeof child === 'string';
}

/**
 * Check if a tag is a RuntimeTag (runtime symbol reference).
 */
export function isRuntimeTag(tag: HBSTag): tag is RuntimeTag {
  return typeof tag === 'object' && tag !== null && tag.type === 'runtime';
}

/**
 * Get the string representation of a tag for comparison/display.
 */
export function getTagName(tag: HBSTag): string {
  return isRuntimeTag(tag) ? tag.symbol : tag;
}

// ============================================================================
// Value Constructors (Factory Functions)
// ============================================================================

/**
 * Create a literal value.
 */
export function literal(
  value: string | number | boolean | null | undefined,
  sourceRange?: SourceRange
): LiteralValue {
  return { kind: 'literal', value, sourceRange };
}

/**
 * Create a path value.
 */
export function path(
  expression: string,
  isArg = false,
  sourceRange?: SourceRange,
  parts?: readonly PathPart[],
  rootRange?: SourceRange
): PathValue {
  if (parts && parts.length > 0) {
    return {
      kind: 'path',
      expression,
      isArg,
      sourceRange,
      parts,
      rootRange,
    };
  }

  return {
    kind: 'path',
    expression,
    isArg,
    sourceRange,
  };
}

/**
 * Create a spread value.
 */
export function spread(expression: string, sourceRange?: SourceRange): SpreadValue {
  return { kind: 'spread', expression, sourceRange };
}

/**
 * Create a raw code value.
 */
export function raw(code: string, sourceRange?: SourceRange): RawValue {
  return { kind: 'raw', code, sourceRange };
}

/**
 * Create a helper call value.
 */
export function helper(
  name: string,
  positional: SerializedValue[] = [],
  named: Map<string, SerializedValue> = new Map(),
  sourceRange?: SourceRange,
  pathRange?: SourceRange
): HelperValue {
  return { kind: 'helper', name, positional, named, sourceRange, pathRange };
}

/**
 * `value`, a mustache in content position, marked as one when it is a helper
 * call and the template is compiled for Ember compat: Glimmer appends what a
 * helper returns without asking what it is, so a returned component or
 * function is text, while a value the template reads (`{{this.value}}`) is
 * dynamic content. The call passes the mark to the host's helper dispatch
 * (`$_maybeHelper`'s last argument), which knows whether the callee is a
 * helper. The Ember native build's call is not marked (the mark would be in
 * every app's templates), and neither is standalone gxt's.
 */
export function contentCall(
  ctx: { flags: { WITH_EMBER_INTEGRATION?: boolean; EMBER_NATIVE?: boolean } },
  value: SerializedValue
): SerializedValue {
  return value.kind === 'helper' &&
    ctx.flags.WITH_EMBER_INTEGRATION === true &&
    ctx.flags.EMBER_NATIVE !== true
    ? { ...value, content: true }
    : value;
}

/**
 * Create a getter wrapper value (() => value).
 */
export function getter(value: SerializedValue, sourceRange?: SourceRange): GetterValue {
  return { kind: 'getter', value, sourceRange };
}

/**
 * Create a concatenation value.
 */
export function concat(parts: SerializedValue[], sourceRange?: SourceRange): ConcatValue {
  return { kind: 'concat', parts, sourceRange };
}

/**
 * Create a runtime tag (for namespace providers and dynamic components).
 * @throws Error if symbol is empty or whitespace-only
 */
export function runtimeTag(symbol: string): RuntimeTag {
  if (!symbol || !symbol.trim()) {
    throw new Error('RuntimeTag symbol cannot be empty');
  }
  return { type: 'runtime', symbol };
}
