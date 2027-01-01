/**
 * CompilerContext - The central context object for compilation.
 *
 * All compiler functions receive this context as their first parameter,
 * eliminating the need for global state.
 */

import type { ASTv1 } from '@glimmer/syntax';
import type {
  CompilerFlags,
  CompilerError,
  CompilerWarning,
  SourceRange,
  ElementContext,
  CompileOptions,
  FormatOptions,
  SerializedValue,
  HBSChild,
  HBSNode,
  HBSControlExpression,
  TypeHints,
} from './types';
import { createFlags, DEFAULT_FLAGS, DEFAULT_FORMAT_OPTIONS } from './types';
import { ScopeTracker, createScopeTracker } from './tracking/scope-tracker';
import { CodeEmitter, createCodeEmitter } from './tracking/code-emitter';
import { enrichError, enrichWarning } from './errors';
import { PURE_FUNCTIONS } from './serializers/symbols';
import { createEmissionReport, type EmissionReport } from './emission-report';

// ============================================================================
// Visitor Registry Types
// ============================================================================

/**
 * Result of visiting a node.
 * Can be:
 * - SerializedValue: For expressions and values
 * - HBSNode: For elements and components
 * - HBSControlExpression: For control flow
 * - string: For text content
 * - null: For filtered/invalid nodes
 */
export type VisitResult = SerializedValue | HBSNode | HBSControlExpression | string | null;

/**
 * Visitor function type for visiting AST nodes.
 */
export type VisitFn = (
  ctx: CompilerContext,
  node: ASTv1.Node,
  wrap?: boolean
) => VisitResult;

/**
 * Visitor function type for visiting children.
 */
export type VisitChildrenFn = (
  ctx: CompilerContext,
  children: ASTv1.Statement[]
) => HBSChild[];

/**
 * Serialize child function type (for let blocks).
 */
export type SerializeChildFn = (
  ctx: CompilerContext,
  child: HBSChild,
  ctxName: string
) => string | null;

/**
 * Registry for visitor functions.
 * This allows visitors to call each other without circular import dependencies.
 */
export interface VisitorRegistry {
  /** Visit an AST node and return the appropriate value */
  visit: VisitFn;
  /** Visit children nodes and return HBSChild array */
  visitChildren: VisitChildrenFn;
  /** Serialize a child for let blocks (set from compile.ts) */
  serializeChild: SerializeChildFn | null;
}

/**
 * Formatter utility for generating indented code.
 */
export class Formatter {
  private indentLevel = 0;

  constructor(readonly options: FormatOptions) {}

  /** Get current indentation string */
  get indent(): string {
    if (!this.options.enabled) return '';
    return this.options.indent.repeat(this.indentLevel);
  }

  /** Get newline string (empty if formatting disabled) */
  get newline(): string {
    if (!this.options.enabled) return '';
    return this.options.newline;
  }

  /** Get space (for separating elements) */
  get space(): string {
    if (!this.options.enabled) return ' ';
    return ' ';
  }

  /** Increase indentation level */
  push(): void {
    this.indentLevel++;
  }

  /** Decrease indentation level */
  pop(): void {
    if (this.indentLevel > 0) {
      this.indentLevel--;
    }
  }

  /** Execute function with increased indentation */
  withIndent<T>(fn: () => T): T {
    this.push();
    try {
      return fn();
    } finally {
      this.pop();
    }
  }

  /** Format an array with proper indentation */
  array(items: string[], inline = false): string {
    if (items.length === 0) return '[]';

    if (!this.options.enabled || inline) {
      return `[${items.join(', ')}]`;
    }

    // Format with newlines when formatting is enabled
    this.push();
    const content = items
      .map(item => `${this.indent}${item}`)
      .join(`,${this.newline}`);
    this.pop();

    return `[${this.newline}${content}${this.newline}${this.indent}]`;
  }

  /** Format an object with proper indentation */
  object(pairs: [string, string][], inline = false): string {
    if (pairs.length === 0) return '{}';

    if (!this.options.enabled || inline) {
      const content = pairs.map(([k, v]) => `${k}: ${v}`).join(', ');
      return `{ ${content} }`;
    }

    this.push();
    const content = pairs
      .map(([k, v]) => `${this.indent}${k}: ${v}`)
      .join(`,${this.newline}`);
    this.pop();

    return `{${this.newline}${content}${this.newline}${this.indent}}`;
  }

  /** Format a function call with proper indentation */
  call(name: string, args: string[], multiline = false): string {
    // Add PURE annotation for known side-effect-free functions (enables tree-shaking)
    // Skip in dev mode when emitPure is false
    const prefix = this.options.emitPure && PURE_FUNCTIONS.has(name) ? '/*#__PURE__*/' : '';

    if (!this.options.enabled || !multiline || args.length <= 2) {
      return `${prefix}${name}(${args.join(', ')})`;
    }

    this.push();
    const content = args
      .map(arg => `${this.indent}${arg}`)
      .join(`,${this.newline}`);
    this.pop();

    return `${prefix}${name}(${this.newline}${content}${this.newline}${this.indent})`;
  }
}

/**
 * The compiler context holds all state needed during compilation.
 * It is passed explicitly to all compiler functions.
 */
export interface CompilerContext {
  /** Compiler configuration flags */
  readonly flags: CompilerFlags;

  /** Scope and binding tracker */
  readonly scopeTracker: ScopeTracker;

  /** Code emitter with source mapping */
  readonly emitter: CodeEmitter;

  /** Collected errors */
  readonly errors: CompilerError[];

  /** Collected warnings */
  readonly warnings: CompilerWarning[];

  /** Original source code */
  readonly source: string;

  /**
   * Ember loose-mode resolution (G11): `true` when the template is LOOSE
   * (`CompileOptions.strictMode === false`) AND the host opted in with the
   * EMBER_LOOSE_COMPONENTS flag. Free component / component-or-helper names
   * are then resolved by name through the host.
   */
  readonly looseMode: boolean;

  /**
   * Ember strict-mode resolution (EMBER_LOOSE_COMPONENTS flag AND a template
   * compiled with an explicit `strictMode: true` — Ember's runtime
   * `template()`, `precompileTemplate(…, { strictMode: true })`): a free helper
   * name that would be resolved BY NAME through the host is Glimmer's
   * compile-time error instead ("… but that value was not in scope: name").
   */
  readonly strictMode: boolean;

  /** Optional filename for error messages */
  readonly filename?: string;

  /** Current element namespace context */
  elementContext: ElementContext;

  /** Counter for generating unique context names */
  contextCounter: number;

  /** Counter for generating unique let block variable names */
  letBlockCounter: number;

  /**
   * Ember compat: the counter of the getters a `{{#let}}` declares for where a
   * write of a binding goes (`$__letSrcN`, serializers/value.ts argSourceOf).
   */
  letSourceCounter: number;

  /** Counter for unbound helper cache IDs (IS_GLIMMER_COMPAT_MODE) */
  unboundCounter: number;

  /**
   * Per-template call-site index for `{{unique-id}}` / `(unique-id)`
   * (IS_GLIMMER_COMPAT_MODE). Each source call-site is emitted as
   * `$_uid(this, N)`; the runtime keys ids on (ctx, N), so a per-compilation
   * index (reset to 0 each template) is sufficient — the WeakMap ctx key keeps
   * distinct templates/instances from colliding even at the same index.
   */
  uniqueIdCounter: number;

  /**
   * Per-template helper call-site index (EMBER_NATIVE, G4): every
   * `$_maybeHelper(ref, args, named, ctx, site)` gets its own `site`; the host
   * keys per-call-site helper state on (ctx, site) — reset per compilation for
   * the same reason as `uniqueIdCounter`.
   */
  helperSiteCounter: number;

  /**
   * Ground-truth flag: set to `true` by the {{#each}} serializer
   * (serializers/control.ts `buildEach`) the moment it emits a recycled
   * entry point ($_eachRecycled / $_eachSyncRecycled) for a
   * `key="@recycle"` block. Surfaced on CompileResult so the module
   * assembler (plugins/test.ts) auto-imports the recycle entry points from
   * '@lifeart/gxt/recycle' ONLY when the compiler actually emitted them —
   * replacing the old source-string regex heuristic in babel.ts.
   */
  usedRecycle: boolean;

  /**
   * Ground truth: set by the `{{#each}}` serializer when a standalone template
   * keys a list by position (`$_itemRefKey`), so the module assembler imports
   * the item reference follow runtime from '@lifeart/gxt/item-references'.
   */
  usedItemRefs: boolean;

  /**
   * Ground truth: set by the value serializer when the template calls the
   * host's `$_mount` (an Ember `{{mount}}` under EMBER_NATIVE), so the module
   * assembler imports it from the host's mount module.
   */
  usedMount: boolean;

  /**
   * Ground truth: set by the element visitor when the template has an element
   * of the SVG or MathML namespace, or an element that exists in SVG or
   * MathML only (CompileResult.usedForeignDom).
   */
  usedForeignDom: boolean;

  /**
   * Ground truth: the host's keyword helpers the template calls
   * (EMBER_KEYWORDS, visitors/keywords.ts), so the module assembler imports
   * them from the host's keyword module.
   */
  usedKeywords: Set<string>;

  /**
   * Ground truth: set by the value serializers when the template reads the
   * entries of an `{{#each-in}}` source (`$__eachIn`) / has a `{{debugger}}`
   * statement (CompileResult.usedHostFeatures).
   */
  usedEachIn: boolean;
  usedDebugger: boolean;

  /**
   * EMBER_KEYWORDS: the first argument of the `fn` call whose arguments are
   * being visited, or null. A `(mut path)` that is this node is the function
   * `fn` calls, not the value of the path (visitors/keywords.ts).
   */
  fnCallback: object | null;

  /**
   * Ground-truth preamble flags. Each is set to `true` by the exact
   * serializer site that emits a *free* reference to the corresponding
   * compiled-output local (the names the runtime wrapper conditionally
   * declares in the function preamble). Surfaced on CompileResult so the
   * module assembler (plugins/test.ts) and the runtime compiler
   * (plugins/runtime-compiler.ts) inject the matching preamble local ONLY
   * when the compiler actually referenced it — replacing the old
   * substring scans (`code.includes('$a.')` etc.) that false-NEGATIVED on
   * bracket access (`$a["foo-bar"]`) and false-POSITIVED on template text.
   *
   * Scope note: the `(element "tag")` helper wrapper builds its OWN nested
   * function with its own `const $fw`/`const $slots` preamble, so its
   * `$fw`/`$slots` references are bound locally and do NOT set these flags.
   */
  /** `$a` (alias for `this[$args]`) — set when an @-arg read is emitted. */
  usedArgsAlias: boolean;
  /** `$slots` — set by {{yield}} ($_slot) and (has-block)/(has-block-params). */
  usedSlots: boolean;
  /** `$fw` — set when splat-attributes emit the forwarded `$fw` tuple/spread. */
  usedFw: boolean;
  /**
   * `$s` (EMBER_SELF, G6: `const $s = $_self(this)`) — set when a `this` path
   * head is emitted as the self alias.
   */
  usedSelf: boolean;
  /**
   * Ember loose-mode built-ins (G11): the free names among `array` / `hash` /
   * `fn` / `unique-id` a LOOSE template lowers to gxt's own built-ins. Glimmer
   * resolves them through the host resolver (which asserts when the owner
   * registers a helper with the same name); the wrapper hands the names to the
   * host (`$_looseBuiltins`). Always empty unless `looseMode`.
   */
  readonly looseBuiltins: Set<string>;

  /**
   * Ground-truth emission report (see emission-report.ts). The serializer
   * populates it as it emits: `emittedSymbols` + `referencedBindings` +
   * `emittedIdentifiers` at the identifier/runtime-ref emission choke point
   * (builder/serialize.ts), `maybeHelperNames` at the `$_maybeHelper`
   * string-form build sites (serializers/value.ts), and
   * `maybeHelperInNamedArgPosition` at the named-arg tuple build site
   * (serializers/element.ts). Surfaced readonly on CompileResult so hosts (the
   * Ember bridge) route templates off structured data instead of regex-scanning
   * `code`.
   */
  readonly emissionReport: EmissionReport;

  /**
   * Transient flag: true while visiting an attribute/named-arg value
   * (e.g. `@content={{foo}}`). Used to suppress the fine-grained 0-arg
   * helper getter-wrap in arg position, where the bare `$_maybeHelper`
   * form must be preserved so the Ember-side "resolved helper cannot be
   * passed as a named argument" guard (gxt-backend compile.ts) can match
   * and throw. Set/restored by visitAttributeValue.
   */
  inAttributeValue: boolean;

  /**
   * Transient flag: true while visiting the parts of a quoted attribute /
   * named-arg value with interpolation (`data-x="{{foo}}"`, a ConcatStatement).
   * Read only by the Ember loose-mode resolution (G11): a mustache there is a
   * helper position, never a content-position `$_looseAppend`.
   */
  inAttributeConcat: boolean;

  /** Set of already-processed nodes (prevents double processing) */
  readonly seenNodes: Set<ASTv1.Node>;

  /** Code formatter */
  readonly formatter: Formatter;

  /** Visitor registry for breaking circular dependencies */
  readonly visitors: VisitorRegistry;
 
  /** CALLBACK to customize component names (for traceability/normalization) */
  readonly customizeComponentName?: (input: string) => string;
  
  /** CALLBACK to determine lexical scope */
  readonly lexicalScope?: (variable: string) => boolean;

  /** Type hints for type-directed optimization (from CompileOptions) */
  readonly typeHints?: TypeHints;
}

/**
 * Resolve format options from user input.
 */
function resolveFormatOptions(format: CompileOptions['format']): FormatOptions {
  if (format === true) {
    // Dev mode: formatting enabled, no PURE annotations
    return { ...DEFAULT_FORMAT_OPTIONS, enabled: true, emitPure: false };
  }
  if (format === false || format === undefined) {
    return DEFAULT_FORMAT_OPTIONS;
  }
  const enabled = format.enabled ?? true;
  return {
    ...DEFAULT_FORMAT_OPTIONS,
    ...format,
    enabled,
    // Default emitPure to opposite of enabled (no PURE in dev mode)
    emitPure: format.emitPure ?? !enabled,
  };
}

/**
 * Create a new compiler context.
 */
export function createContext(
  source: string,
  options: CompileOptions = {}
): CompilerContext {
  const flags = options.flags
    ? createFlags(options.flags)
    : DEFAULT_FLAGS;

  const scopeTracker = createScopeTracker(options.bindings, options.lexicalScope);
  const emitter = createCodeEmitter(source.length);
  const formatOptions = resolveFormatOptions(options.format);
  const formatter = new Formatter(formatOptions);

  return {
    flags,
    scopeTracker,
    emitter,
    errors: [],
    warnings: [],
    source,
    looseMode: flags.EMBER_LOOSE_COMPONENTS === true && options.strictMode === false,
    strictMode: flags.EMBER_LOOSE_COMPONENTS === true && options.strictMode === true,
    filename: options.filename,
    elementContext: {
      namespace: 'html',
      parentNamespace: 'html',
    },
    contextCounter: 0,
    letBlockCounter: 0,
    letSourceCounter: 0,
    unboundCounter: 0,
    uniqueIdCounter: 0,
    helperSiteCounter: 0,
    usedRecycle: false,
    usedItemRefs: false,
    usedMount: false,
    usedForeignDom: false,
    usedKeywords: new Set(),
    usedEachIn: false,
    usedDebugger: false,
    fnCallback: null,
    usedArgsAlias: false,
    usedSlots: false,
    usedFw: false,
    usedSelf: false,
    looseBuiltins: new Set(),
    emissionReport: createEmissionReport(new Set(options.bindings ?? [])),
    inAttributeValue: false,
    inAttributeConcat: false,
    seenNodes: new Set(),
    formatter,
    visitors: {
      visit: () => { throw new Error('Visitor registry not initialized. Call initializeVisitors first.'); },
      visitChildren: () => { throw new Error('Visitor registry not initialized. Call initializeVisitors first.'); },
      serializeChild: null,
    },
    customizeComponentName: options.customizeComponentName,
    lexicalScope: options.lexicalScope,
    typeHints: options.typeHints,
  };
}

/**
 * Initialize the visitor registry with the actual visitor functions.
 *
 * This must be called after the context is created but before visiting any nodes.
 * The visitor functions enable the visitor pattern to work without circular imports
 * by providing the visit and visitChildren functions through the context.
 *
 * @param ctx - The compiler context to initialize
 * @param visit - The main visitor function that processes individual AST nodes
 * @param visitChildren - Function to visit and filter children nodes
 *
 * @example
 * ```typescript
 * const ctx = createContext(template);
 * initializeVisitors(ctx, visit, visitChildren);
 * // Now ctx.visitors.visit and ctx.visitors.visitChildren are available
 * ```
 *
 * @throws Error if visitors are already initialized (to catch double initialization)
 */
export function initializeVisitors(
  ctx: CompilerContext,
  visit: VisitFn,
  visitChildren: VisitChildrenFn
): void {
  // Cast away readonly for initialization
  (ctx.visitors as VisitorRegistry).visit = visit;
  (ctx.visitors as VisitorRegistry).visitChildren = visitChildren;
}

/**
 * Set the serialize child function for let block handling.
 *
 * Let blocks need to serialize their children differently, requiring access
 * to the full serialization function. This function provides that capability
 * through the visitor registry.
 *
 * @param ctx - The compiler context
 * @param fn - The serialize function that converts HBSChild to JavaScript code
 *
 * @example
 * ```typescript
 * const ctx = createContext(template);
 * initializeVisitors(ctx, visit, visitChildren);
 * setSerializeChildFunction(ctx, serialize);
 * // Now ctx.visitors.serializeChild is available for let blocks
 * ```
 */
export function setSerializeChildFunction(
  ctx: CompilerContext,
  fn: SerializeChildFn
): void {
  (ctx.visitors as VisitorRegistry).serializeChild = fn;
}

// Ember's built-in helpers (classic resolver BUILTIN_HELPERS) that a LOOSE
// template lowers to gxt built-ins (`concat` / `get` reach the host by name).
const LOOSE_RESOLVED_BUILTINS: ReadonlySet<string> = new Set(['array', 'fn', 'hash', 'unique-id']);

/**
 * Record a free (unshadowed) helper name the template lowers itself, when it is
 * one Glimmer would resolve through the host in a loose template (see
 * `CompilerContext.looseBuiltins`).
 */
export function recordLooseBuiltin(ctx: CompilerContext, name: string): void {
  if (ctx.looseMode && LOOSE_RESOLVED_BUILTINS.has(name)) {
    ctx.looseBuiltins.add(name);
  }
}

/**
 * Add an error to the context.
 * Errors are automatically enriched with source snippets and hints.
 */
export function addError(
  ctx: CompilerContext,
  message: string,
  code: string,
  sourceRange?: SourceRange
): void {
  const error = enrichError({ message, code, sourceRange }, ctx.source);
  ctx.errors.push(error);
}

/**
 * Add a warning to the context.
 * Warnings are automatically enriched with source snippets and hints.
 */
export function addWarning(
  ctx: CompilerContext,
  message: string,
  code: string,
  sourceRange?: SourceRange
): void {
  const warning = enrichWarning({ message, code, sourceRange }, ctx.source);
  ctx.warnings.push(warning);
}

/**
 * Generate a unique context name (ctx0, ctx1, etc.).
 */
export function nextContextName(ctx: CompilerContext): string {
  const name = `ctx${ctx.contextCounter}`;
  ctx.contextCounter++;
  return name;
}

/**
 * Reset the context counter (useful for testing).
 */
export function resetContextCounter(ctx: CompilerContext): void {
  ctx.contextCounter = 0;
}

/**
 * Execute a function with a different element namespace.
 */
export function withElementContext<T>(
  ctx: CompilerContext,
  elementContext: ElementContext,
  fn: () => T
): T {
  const previous = ctx.elementContext;
  ctx.elementContext = elementContext;
  try {
    return fn();
  } finally {
    ctx.elementContext = previous;
  }
}

/**
 * Check if a name is a known binding (component, helper, etc.).
 */
/**
 * Ember (native, and compat with WITH_EMBER_INTEGRATION): an `@`-headed tag
 * (`<@comp />`, `<@comp as |v|>…</@comp>`) invokes the component an argument
 * holds — always a dynamic component (`$_dc`), never an HTML element, as in
 * Glimmer. Its block, block params and named blocks are the component's.
 */
export function isArgComponentTag(ctx: CompilerContext, tag: string): boolean {
  return (
    tag.startsWith('@') &&
    (ctx.flags.EMBER_NATIVE === true ||
      (ctx.flags.WITH_EMBER_INTEGRATION === true && ctx.flags.IS_GLIMMER_COMPAT_MODE === true))
  );
}

export function isKnownBinding(ctx: CompilerContext, name: string): boolean {
  return ctx.scopeTracker.hasBinding(name);
}

/**
 * Resolve a binding in the current scope.
 */
export function resolveBinding(ctx: CompilerContext, name: string) {
  return ctx.scopeTracker.resolve(name);
}

/**
 * Get all binding names visible from the current scope.
 */
export function getAllBindingNames(ctx: CompilerContext): Set<string> {
  return ctx.scopeTracker.getAllBindingNames();
}
