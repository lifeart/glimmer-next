/**
 * Control Flow Serializer
 *
 * Serializes HBSControlExpression to JavaScript code for control flow constructs.
 * Uses the CodeBuilder pattern exclusively for clean, maintainable code generation.
 */

import type { CompilerContext } from '../context';
import type {
  HBSControlExpression,
  HBSChild,
  HBSNode,
  LetWriteSource,
  SerializedValue,
} from '../types';
import { isHBSControlExpression, isHBSNode, isSerializedValue } from '../types';
import { SYMBOLS } from './symbols';
import { buildValue, buildPathExpression, letWriteSourceOf } from './value';
import {
  extractStaticBlock,
  buildStaticBlockDefExpr,
  buildStaticBlockValueExprs,
} from './static-block';
import { B, serializeJS, type JSExpression, type JSStatement } from '../builder';
import { escapeBindingName } from '../utils/js-utils';
import { replaceBindingRefs } from './binding-refs';

// Sentinel each-key that opts a block into row recycling. Mirrors RECYCLE_KEY
// in src/core/control-flow/list-recycle.ts (no cross-boundary import: plugins
// must not pull runtime modules). Detected at compile time so the recycle
// runtime stays tree-shakable — see buildEach.
const RECYCLE_KEY = '@recycle';

// The each keys whose rows are built with a REFERENCE to their item (the row
// callback gets a cell, `.value` being the item the row stands for now) —
// mirror POSITIONAL_KEY / EACH_IN_KEY in src/core/control-flow/list.ts. A
// positional row (`key="@index"`, and `key="@key"`: an array's iteration key
// is the position) keeps its place while the items move, and an `{{#each-in}}`
// row (native) gets its entry's current key and value; the body reads the item
// through the reference (see `itemReferenceReads`).
const POSITIONAL_KEY = '@index';
const EACH_IN_KEY = '@each-in';

// Forward declarations - set from index.ts to avoid circular dependency
let buildChildrenExprs: (ctx: CompilerContext, children: readonly HBSChild[], ctxName: string, rendered?: boolean) => JSExpression[];
let nextCtxName: (ctx: CompilerContext) => string;

/**
 * Set dependencies from index.ts to break circular dependency.
 */
export function setControlDependencies(
  buildChildrenExprsFn: typeof buildChildrenExprs,
  nextCtxNameFn: typeof nextCtxName
): void {
  buildChildrenExprs = buildChildrenExprsFn;
  nextCtxName = nextCtxNameFn;
}

/**
 * Serialize a control flow expression to JavaScript.
 */
export function serializeControl(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): string {
  const node = buildControl(ctx, control, ctxName);
  const fmt = ctx.formatter.options;
  return serializeJS(node, {
    format: fmt.enabled,
    indent: fmt.indent,
    baseIndent: fmt.baseIndent,
    emitPure: fmt.emitPure,
  });
}

/**
 * Build a control flow expression as JSExpression.
 */
export function buildControl(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): JSExpression {
  switch (control.type) {
    case 'yield':
      return buildYield(ctx, control, ctxName);

    case 'in-element':
      return buildInElement(ctx, control, ctxName);

    case 'each':
      return buildEach(ctx, control, ctxName);

    case 'if':
      return buildIf(ctx, control, ctxName);

    case 'let':
      return buildLet(ctx, control, ctxName);

    default:
      return B.nil();
  }
}

// ============================================================================
// Yield
// ============================================================================

/**
 * Build a yield expression (slot invocation).
 *
 * Generates: $_slot("slotName", () => [params], $slots, ctx)
 */
function buildYield(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): JSExpression {
  // {{yield}} compiles to `$_slot(name, paramsGetter, $slots, ctx)` (below),
  // which references the free `$slots` local → the
  // `const $slots = $_GET_SLOTS(...)` preamble local is required.
  ctx.usedSlots = true;
  const slotName = control.key || 'default';

  // Build the params getter: () => [param1, param2, ...]
  // Ember native layer: params are values built against the enclosing render
  // context (helper calls → `$_maybeHelper(…, ctxName, site)`, block-param
  // member reads → `$__tag` taps). A path is a plain read (the param getter is
  // already lazy); every other value is built as usual.
  const paramIdentifiers = control.nativeBlockParams
    ? control.nativeBlockParams.map((p) =>
        typeof p === 'string'
          ? B.id(p)
          : p.kind === 'path'
            ? buildPathExpression(ctx, p, false, ctxName)
            : buildValue(ctx, p, ctxName)
      )
    : control.blockParams.map(p => B.id(p));
  const paramsGetter = B.arrow([], B.array(paramIdentifiers));

  // $_slot("name", paramsGetter, $slots, ctx)
  // Note: Using runtimeRef instead of $: prefix for cleaner code
  return B.call(
    B.runtimeRef(SYMBOLS.SLOT),
    [
      B.string(slotName),
      paramsGetter,
      B.id('$slots'),
      B.id(ctxName),
    ],
    control.sourceRange,
    false,
    'MustacheStatement'
  );
}

// ============================================================================
// In-Element
// ============================================================================

/**
 * Build an in-element block.
 *
 * Generates: $_inElement(target, (ctx) => [children], ctx)
 */
function buildInElement(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): JSExpression {
  const newCtxName = nextCtxName(ctx);

  // Build target expression
  const targetExpr = buildValue(ctx, control.condition, ctxName);

  // Build children as JSExpressions (proper tree for correct indentation)
  const childExprs = buildChildrenExprs(ctx, control.children, newCtxName);
  const childArrayExpr = ctx.formatter.options.enabled && childExprs.length > 0
    ? B.formattedArray(childExprs, true)
    : B.array(childExprs);
  const childrenCallback = B.arrow(
    [newCtxName],
    childArrayExpr
  );

  // $_inElement(target, callback, ctx[, mode])
  //
  // The optional 4th `mode` argument carries the Ember-dialect `insertBefore=`
  // semantics (EMBER_IN_ELEMENT flag) — `IN_ELEMENT_CLEAR` (1) / `IN_ELEMENT_APPEND`
  // (0) in the runtime, or the offending literal string for an unsupported
  // non-null value. When no mode was derived (flag off), emit the historic
  // 3-arg call so native output stays byte-identical.
  const args: JSExpression[] = [targetExpr, childrenCallback, B.id(ctxName)];
  const modeArg = buildInElementModeArg(control.inElementMode);
  if (modeArg !== null) {
    args.push(modeArg);
  }

  // Note: Using runtimeRef instead of $: prefix for cleaner code
  return B.call(
    B.runtimeRef(SYMBOLS.IN_ELEMENT),
    args,
    control.sourceRange,
    false,
    'BlockStatement'
  );
}

// Runtime `$_inElement` mode codes — MUST match IN_ELEMENT_APPEND /
// IN_ELEMENT_CLEAR in src/core/dom.ts.
const IN_ELEMENT_APPEND_CODE = 0;
const IN_ELEMENT_CLEAR_CODE = 1;

/**
 * Translate the parsed in-element mode into the 4th `$_inElement` argument, or
 * `null` when no argument should be emitted (flag off / no mode derived).
 */
function buildInElementModeArg(
  mode: HBSControlExpression['inElementMode']
): JSExpression | null {
  if (!mode) {
    return null;
  }
  switch (mode.kind) {
    case 'clear':
      return B.num(IN_ELEMENT_CLEAR_CODE);
    case 'append':
      return B.num(IN_ELEMENT_APPEND_CODE);
    case 'unsupported':
      // A string mode → the runtime dev-asserts (Ember allows only `null`).
      return B.string(mode.received);
  }
}

// ============================================================================
// Each
// ============================================================================

/**
 * Build an each block with proper index handling.
 *
 * Generates: $_each(items, (item, index, ctx) => children, key, ctx)
 */
function buildEach(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): JSExpression {
  const newCtxName = nextCtxName(ctx);

  // Build condition (iterable) expression
  const conditionExpr = buildValue(ctx, control.condition, ctxName);

  // Ensure we have proper block params. `{{#each-in}}` (EMBER_NATIVE, G5):
  // the row gets a reference to its `[key, value, rowKey]` entry, under a
  // name of this block's own (`$__entry_ctxN`): the key and value params are
  // read through it (`itemReferenceReads`), and a nested each-in's row must
  // not declare the name an outer row's reads use.
  const eachInParams = control.eachInParams;
  const paramNames = eachInParams !== undefined
    ? [`$__entry_${newCtxName}`, '$index']
    : normalizeEachParams(control.blockParams);
  const paramRanges = control.blockParamRanges ?? [];

  // Validate and normalize key
  const eachKey = normalizeEachKey(ctx, control);
  // How the body reads the block params of a row built with a reference to
  // its item, or null for a row built with the item.
  const itemReads = itemReferenceReads(eachKey, paramNames, eachInParams);

  // Choose sync or async each.
  // PR https://github.com/lifeart/glimmer-next/pull/212: previously this
  // also force-routed every {{#each}} in IS_GLIMMER_COMPAT_MODE through
  // `$_eachSync`. That broke async element destructors for the row's own
  // subtree because `SyncListComponent.destroyItem` invokes
  // `destroyElementSync(row, false, this.api)` synchronously — the modifier
  // destructor's Promise is dropped on the floor and the DOM is removed
  // before the animation/teardown finishes. Regression triple:
  //   - Integration | InternalComponent | each >>
  //       it runs async element destructors for Components with context
  //   - Integration | InternalComponent | each >>
  //       it runs async element destructors for unstable nodes
  //   - Integration | InternalComponent | each >>
  //       it wait for async element destructors before destroying
  // Async iteration is the correct default; opt-in `sync=true` on the
  // block (e.g. `{{#each items sync=true as |item|}}`) keeps the
  // synchronous-teardown variant available for hosts that need it.
  //
  // Opt-in row recycling: `key="@recycle"` routes through the dedicated
  // `$_eachRecycled` / `$_eachSyncRecycled` entry points (src/core/
  // control-flow/list-recycle.ts) instead of `$_each` / `$_eachSync`.
  // Resolving the sentinel at COMPILE time keeps the ~400-line recycle
  // runtime tree-shakable: apps that never use key="@recycle" never import
  // the recycled entry points, so bundlers drop the module entirely; the
  // list classes themselves carry only a tiny dispatch hook. The runtime
  // entry points accept the same positional args (the key slot is ignored —
  // recycled rows are positional).
  const isRecycled = eachKey === RECYCLE_KEY;
  if (isRecycled) {
    // Ground-truth signal for the import injector (plugins/test.ts): this
    // module emits a recycled entry point, so it must import them from
    // '@lifeart/gxt/recycle'. Recorded here — at the single site that
    // actually decides $_eachRecycled / $_eachSyncRecycled emission — so the
    // import can never drift from the emitted code.
    ctx.usedRecycle = true;
  }
  // `FORCE_SYNC_LIST` (host opt-in, plugins/flags.ts) routes EVERY {{#each}}
  // through the SYNC entry point of its pair — identical to per-block
  // `sync=true` but applied globally. Hosts whose flush pipeline requires the
  // row DOM to be mutated synchronously (e.g. the Ember bridge's morph flush)
  // set this instead of regex-rewriting `$_each(` → `$_eachSync(` on the
  // emitted JS. Only the sync/async choice changes; every other arg is
  // untouched.
  const useSync = control.isSync || ctx.flags.FORCE_SYNC_LIST === true;
  const fnName = isRecycled
    ? useSync
      ? SYMBOLS.EACH_SYNC_RECYCLED
      : SYMBOLS.EACH_RECYCLED
    : useSync
      ? SYMBOLS.EACH_SYNC
      : SYMBOLS.EACH;

  // Check for stable children (rendered without a per-row
  // UnstableChildWrapper). Under EMBER_NATIVE that includes static text around
  // one stable child — Glimmer whitespace, see hasStableChildAmidStaticText —
  // except for recycled rows, whose runtime renders the body as emitted.
  const hasStable =
    hasStableChildsForControlNode(control.children) ||
    (ctx.flags.EMBER_NATIVE === true &&
      !isRecycled &&
      hasStableChildAmidStaticText(control.children));

  // Detect at compile time whether the body actually reads `index`. When
  // false, we can let the runtime skip allocating a per-row reactive
  // index formula (saves a MergedCell + closure capture per item — a
  // measurable win on Krausest-scale lists).
  const indexParamName = paramNames[1] ?? '$index';
  const hasIndex = childrenUseIndex(control.children, indexParamName);

  // Build the callback body with index replacement
  // Pass all param names so they can be tracked as known bindings during serialization
  const bodyExpr = buildEachBody(ctx, control.children, newCtxName, paramNames, hasStable, isRecycled, eachInParams, itemReads);

  // Static-block fast path (RESEARCH_LIST_TRACKING_OPTIMIZATION.md §2.A1/§4):
  // when the body is a single qualifying inline element, ALSO emit a
  // $_blk(html, slots) definition + a positional values callback so the
  // runtime can build rows via cloneNode + slot binding. The normal body
  // callback above is kept untouched as the runtime fallback (SSR,
  // rehydration). Pure extraction first — a bail (null) leaves the emitted
  // code byte-identical to not having the fast path. `key="@recycle"` rows
  // render against per-row state objects, not raw items — keep them on the
  // compiled-callback path.
  // Nor positional rows, which are built with a reference to their item (the
  // runtime builds them with the compiled callback).
  const staticBlockParts =
    isRecycled || eachInParams !== undefined || eachKey === POSITIONAL_KEY
      ? null
      : extractStaticBlock(control);
  let blockDefExpr: JSExpression | null = null;
  let blockValuesExpr: JSExpression | null = null;
  if (staticBlockParts !== null) {
    // Same scope frame discipline as buildEachBody, so slot-value expressions
    // resolve block params exactly like the normal body emission.
    ctx.scopeTracker.enterScope('control-block');
    paramNames.forEach((param, i) => {
      ctx.scopeTracker.addBinding(param, {
        kind: 'block-param',
        name: param,
        isEachIndex: i === 1,
      });
    });
    let valueExprs = buildStaticBlockValueExprs(ctx, staticBlockParts, newCtxName);
    ctx.scopeTracker.exitScope();
    if (hasIndex) {
      // References to a reserved-word index param are emitted escaped, so the
      // index→`.value` rewrite must target the escaped name.
      valueExprs = valueExprs.map((expr) =>
        replaceIndexRefsInExpr(expr, escapeBindingName(indexParamName))
      );
    }
    blockDefExpr = buildStaticBlockDefExpr(staticBlockParts);
    blockValuesExpr = B.arrow(
      [...paramNames.map((name) => escapeBindingName(name)), newCtxName],
      B.array(valueExprs)
    );
  }

  // Build the full callback: (item, index, ctx) => body
  // Reserved-word block params (e.g. `as |if|`) are escaped to a safe
  // identifier (`__bp_if`) at the declaration site; references emit the same
  // escaped name (serializers/value.ts emitBindingRootName), keeping the
  // rename transparent. Non-reserved names pass through unchanged.
  const callbackParams = [
    ...paramNames.map((name, index) => {
      // (An `{{#each-in}}` row gets the reference to its entry, `$__entry_ctxN`.)
      const emitName = escapeBindingName(name);
      const range = paramRanges[index];
      return range ? B.id(emitName, range) : emitName;
    }),
    newCtxName,
  ];
  const callback = B.arrow(callbackParams, bodyExpr);

  // Build key argument
  // A template that keys a list by position (`key="@index"`, `@key`) or
  // renders a native `{{#each-in}}` passes the key through `$_itemRefKey`,
  // which installs the item reference follow runtime (imported from
  // '@lifeart/gxt/item-references', `usedItemRefs`): its rows' yielded blocks
  // and in-elements follow the item now at the row. In every dialect: an Ember
  // host used to install the runtime for every app, whether or not a template
  // needed it. A build whose templates key no list by position and render no
  // each-in does not carry it. (A template compiled at runtime still gets it
  // from the runtime compiler's `setupGlobalScope`.)
  const followsItems = eachKey === POSITIONAL_KEY || eachKey === EACH_IN_KEY;
  if (followsItems) ctx.usedItemRefs = true;
  const keyArg = eachKey === null
    ? B.nil()
    : followsItems
      ? B.call(B.id(SYMBOLS.ITEM_REF_KEY), [B.string(eachKey)])
      : B.string(eachKey);

  // Build inverse (else) branch if present
  // In compat mode, always use `this` as the component context (4th arg)
  // for the same reason as $_if — nested blocks have UcW contexts that
  // are NOT the component instance.
  const eachComponentCtx = ctx.flags.IS_GLIMMER_COMPAT_MODE ? 'this' : ctxName;
  const eachArgs: JSExpression[] = [conditionExpr, callback, keyArg, B.id(eachComponentCtx)];

  if (control.inverse && control.inverse.length > 0) {
    const inverseCtxName = nextCtxName(ctx);
    const inverseBranch = buildIfBranch(ctx, control.inverse, inverseCtxName, ctxName);
    eachArgs.push(inverseBranch);
  } else if (hasIndex || blockDefExpr !== null) {
    // Need a placeholder for `inverseFn` so `hasIndex` (and the static
    // block, when emitted) land at their fixed positional slots.
    eachArgs.push(B.nil());
  }

  if (hasIndex) {
    eachArgs.push(B.bool(true));
  } else if (blockDefExpr !== null) {
    // `hasIndex` placeholder so BLOCK_DEF lands at the fixed 7th slot.
    eachArgs.push(B.bool(false));
  }

  if (blockDefExpr !== null) {
    eachArgs.push(blockDefExpr);
    eachArgs.push(blockValuesExpr!);
  }

  // $_each(condition, callback, key, ctx[, inverseFn[, hasIndex[, block, blockValues]]])
  return B.call(
    B.id(fnName),
    eachArgs,
    control.sourceRange,
    ctx.formatter.options.enabled,
    'BlockStatement'
  );
}

/**
 * Normalize each block params to ensure item and index are present.
 */
function normalizeEachParams(blockParams: readonly string[]): string[] {
  const params = [...blockParams];

  if (params.length === 0) {
    params.push('$noop');
  }
  if (params.length === 1) {
    params.push('$index');
  }

  return params;
}

/**
 * Validate and normalize the each key.
 */
function normalizeEachKey(
  _ctx: CompilerContext,
  control: HBSControlExpression
): string | null {
  // `@index` is a POSITIONAL key: the runtime (control-flow/list.ts) keys each
  // row by its position so a reorder keeps the row node in place and points
  // the row's item reference at the item now at its position, and `@index`
  // yields the stable position (emberjs/ember.js#21340: the `@index`-key
  // Updating test and native "@key keys items by position"). `@key` keys a
  // row by the iteration key of its item, which for an `{{#each}}` (an array,
  // an iterable) is its position: the same key. A path key passes through
  // unchanged.
  //
  // A native `{{#each-in}}` is keyed by the row keys `$__eachIn` gives its
  // entries.
  if (control.eachInParams !== undefined) return EACH_IN_KEY;
  if (control.key === '@key') return POSITIONAL_KEY;
  return control.key;
}

/**
 * The rows of a list keyed by `POSITIONAL_KEY` or `EACH_IN_KEY` are built with
 * a reference to their item: how the body reads each block param through it,
 * as a map from the param's emitted name to the expression that reads it —
 * the positional item `item` as `item.value`, the `{{#each-in}}` key and
 * value as `$__entry_ctxN.value[0]` / `[1]`. Null for any other list, and
 * when the body has no param to read.
 */
function itemReferenceReads(
  eachKey: string | null,
  paramNames: readonly string[],
  eachInParams: readonly string[] | undefined
): ReadonlyMap<string, string> | null {
  const reads = new Map<string, string>();
  if (eachInParams !== undefined && eachKey === EACH_IN_KEY) {
    const entry = escapeBindingName(paramNames[0]!);
    eachInParams.forEach((param, i) => {
      reads.set(escapeBindingName(param), `${entry}.value[${i}]`);
    });
  } else if (eachInParams === undefined && eachKey === POSITIONAL_KEY) {
    const item = paramNames[0]!;
    if (item !== '$noop') {
      const name = escapeBindingName(item);
      reads.set(name, `${name}.value`);
    }
  }
  return reads.size > 0 ? reads : null;
}

/**
 * Build the each callback body with proper index handling.
 */
function buildEachBody(
  ctx: CompilerContext,
  children: readonly HBSChild[],
  ctxName: string,
  paramNames: string[],
  hasStable: boolean,
  isRecycled = false,
  eachInParams?: readonly string[],
  itemReads: ReadonlyMap<string, string> | null = null
): JSExpression {
  const indexParam = paramNames[1] ?? '$index';
  const usesIndex = childrenUseIndex(children, indexParam);

  // Add block params in a dedicated scope frame so nested each/if blocks with
  // matching block-param names shadow rather than clobber outer bindings.
  ctx.scopeTracker.enterScope('control-block');
  // `{{#each-in}}` key / value params, read through the row's entry.
  for (const param of eachInParams ?? []) {
    ctx.scopeTracker.addBinding(param, {
      kind: 'block-param',
      name: param,
      itemReference: itemReads !== null && itemReads.has(escapeBindingName(param)),
    });
  }
  paramNames.forEach((param, i) => {
    ctx.scopeTracker.addBinding(param, {
      kind: 'block-param',
      name: param,
      // The 2nd each param is the reactive index Cell (read via `.value`),
      // not a raw value — exclude it from the row-item cell tap.
      isEachIndex: i === 1,
      // Recycled rows (key="@recycle") bind to a per-row STATE object whose
      // props are forwarding accessors over a re-pointable holder; a cellFor
      // tap would clobber that channel, so recycled params are never tapped.
      recycledRow: isRecycled,
      // A positional row's item, read through the row's item reference.
      itemReference: itemReads !== null && itemReads.has(escapeBindingName(param)),
    });
  });

  const childCtxName = hasStable ? ctxName : nextCtxName(ctx);
  const childExprs = buildChildrenExprs(ctx, children, childCtxName);

  // Exit scope, restoring outer bindings.
  ctx.scopeTracker.exitScope();

  const indexedExprs = usesIndex
    ? childExprs.map((expr) => replaceIndexRefsInExpr(expr, escapeBindingName(indexParam)))
    : childExprs;
  // A row built with a reference to its item reads its params through it.
  const rewrittenExprs = itemReads !== null
    ? indexedExprs.map((expr) => replaceBindingRefs(expr, itemReads))
    : indexedExprs;

  const childArrayExpr = ctx.formatter.options.enabled && rewrittenExprs.length > 0
    ? B.formattedArray(rewrittenExprs, true)
    : B.array(rewrittenExprs);

  if (!hasStable) {
    return B.call(
      B.id(SYMBOLS.UCW),
      [
        B.arrow([childCtxName], childArrayExpr),
        B.id(ctxName),
      ]
    );
  }

  if (rewrittenExprs.length === 1) {
    return rewrittenExprs[0] ?? B.array([]);
  }

  return childArrayExpr;
}

function childrenUseIndex(children: readonly HBSChild[], indexParam: string): boolean {
  return children.some((child) => childUsesIndex(child, indexParam));
}

function childUsesIndex(child: HBSChild, indexParam: string): boolean {
  if (child === null || typeof child === 'string') {
    return false;
  }

  if (isSerializedValue(child)) {
    return valueUsesIndex(child, indexParam);
  }

  if (isHBSControlExpression(child)) {
    if (valueUsesIndex(child.condition, indexParam)) return true;
    if (child.inverse && childrenUseIndex(child.inverse, indexParam)) return true;
    return childrenUseIndex(child.children, indexParam);
  }

  if (isHBSNode(child)) {
    if (nodeUsesIndex(child, indexParam)) return true;
  }

  return false;
}

function nodeUsesIndex(node: HBSNode, indexParam: string): boolean {
  for (const [, value] of node.attributes) {
    if (valueUsesIndex(value, indexParam)) return true;
  }
  for (const [, value] of node.properties) {
    if (valueUsesIndex(value, indexParam)) return true;
  }
  for (const [, handler] of node.events) {
    if (valueUsesIndex(handler, indexParam)) return true;
  }
  for (const child of node.children) {
    if (childUsesIndex(child, indexParam)) return true;
  }
  return false;
}

function valueUsesIndex(value: SerializedValue, indexParam: string): boolean {
  switch (value.kind) {
    case 'path':
      return value.expression === indexParam;

    case 'helper':
      for (const arg of value.positional) {
        if (valueUsesIndex(arg, indexParam)) return true;
      }
      for (const arg of value.named.values()) {
        if (valueUsesIndex(arg, indexParam)) return true;
      }
      return false;

    case 'getter':
      return valueUsesIndex(value.value, indexParam);

    case 'concat':
      return value.parts.some((part) => valueUsesIndex(part, indexParam));

    case 'literal':
    case 'raw':
    case 'spread':
      return false;
  }
}

/**
 * Replace index parameter references with .value accessor.
 */
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceIndexSymbol(symbol: string, indexParam: string): string {
  const pattern = new RegExp(`^${escapeRegExp(indexParam)}(?=(\\.|\\?|\\[|$))`);
  if (!pattern.test(symbol)) return symbol;
  return symbol.replace(pattern, `${indexParam}.value`);
}

function replaceIndexRefsInExpr(expr: JSExpression, indexParam: string): JSExpression {
  switch (expr.type) {
    case 'runtimeRef': {
      const updated = replaceIndexSymbol(expr.symbol, indexParam);
      return updated === expr.symbol ? expr : { ...expr, symbol: updated };
    }
    case 'identifier': {
      if (expr.name !== indexParam) return expr;
      return B.runtimeRef(`${indexParam}.value`, expr.sourceRange);
    }
    case 'member': {
      const nextObject = replaceIndexRefsInExpr(expr.object, indexParam);
      const nextProp = expr.computed
        ? replaceIndexRefsInExpr(expr.property as JSExpression, indexParam)
        : expr.property;
      if (nextObject === expr.object && nextProp === expr.property) return expr;
      return { ...expr, object: nextObject, property: nextProp };
    }
    case 'call': {
      const nextCallee = replaceIndexRefsInExpr(expr.callee, indexParam);
      const nextArgs = expr.arguments.map(arg => replaceIndexRefsInExpr(arg, indexParam));
      return nextCallee === expr.callee && nextArgs.every((arg, i) => arg === expr.arguments[i])
        ? expr
        : { ...expr, callee: nextCallee, arguments: nextArgs };
    }
    case 'methodCall': {
      const nextObject = replaceIndexRefsInExpr(expr.object, indexParam);
      const nextArgs = expr.arguments.map(arg => replaceIndexRefsInExpr(arg, indexParam));
      return nextObject === expr.object && nextArgs.every((arg, i) => arg === expr.arguments[i])
        ? expr
        : { ...expr, object: nextObject, arguments: nextArgs };
    }
    case 'arrow': {
      if (expr.expression) {
        const nextBody = replaceIndexRefsInExpr(expr.body as JSExpression, indexParam);
        return nextBody === expr.body ? expr : { ...expr, body: nextBody };
      }
      const nextBody = (expr.body as JSStatement[]).map(stmt => replaceIndexRefsInStmt(stmt, indexParam));
      return nextBody.every((stmt, i) => stmt === (expr.body as JSStatement[])[i])
        ? expr
        : { ...expr, body: nextBody };
    }
    case 'function': {
      const nextBody = expr.body.map(stmt => replaceIndexRefsInStmt(stmt, indexParam));
      return nextBody.every((stmt, i) => stmt === expr.body[i]) ? expr : { ...expr, body: nextBody };
    }
    case 'array': {
      const nextElements = expr.elements.map(el => replaceIndexRefsInExpr(el, indexParam));
      return nextElements.every((el, i) => el === expr.elements[i]) ? expr : { ...expr, elements: nextElements };
    }
    case 'object': {
      const nextProps = expr.properties.map(prop => {
        const nextVal = replaceIndexRefsInExpr(prop.value, indexParam);
        return nextVal === prop.value ? prop : { ...prop, value: nextVal };
      });
      return nextProps.every((prop, i) => prop === expr.properties[i]) ? expr : { ...expr, properties: nextProps };
    }
    case 'spread': {
      const nextArg = replaceIndexRefsInExpr(expr.argument, indexParam);
      return nextArg === expr.argument ? expr : { ...expr, argument: nextArg };
    }
    case 'binary': {
      const nextLeft = replaceIndexRefsInExpr(expr.left, indexParam);
      const nextRight = replaceIndexRefsInExpr(expr.right, indexParam);
      return nextLeft === expr.left && nextRight === expr.right ? expr : { ...expr, left: nextLeft, right: nextRight };
    }
    case 'conditional': {
      const nextTest = replaceIndexRefsInExpr(expr.test, indexParam);
      const nextCons = replaceIndexRefsInExpr(expr.consequent, indexParam);
      const nextAlt = replaceIndexRefsInExpr(expr.alternate, indexParam);
      return nextTest === expr.test && nextCons === expr.consequent && nextAlt === expr.alternate
        ? expr
        : { ...expr, test: nextTest, consequent: nextCons, alternate: nextAlt };
    }
    case 'template': {
      const nextExprs = expr.expressions.map(e => replaceIndexRefsInExpr(e, indexParam));
      return nextExprs.every((e, i) => e === expr.expressions[i]) ? expr : { ...expr, expressions: nextExprs };
    }
    case 'reactiveGetter': {
      const nextExpr = replaceIndexRefsInExpr(expr.expression, indexParam);
      return nextExpr === expr.expression ? expr : { ...expr, expression: nextExpr };
    }
    case 'methodBinding': {
      const nextFn = replaceIndexRefsInExpr(expr.fn, indexParam);
      const nextThis = replaceIndexRefsInExpr(expr.thisArg, indexParam);
      const nextArgs = expr.boundArgs.map(arg => replaceIndexRefsInExpr(arg, indexParam));
      return nextFn === expr.fn && nextThis === expr.thisArg && nextArgs.every((arg, i) => arg === expr.boundArgs[i])
        ? expr
        : { ...expr, fn: nextFn, thisArg: nextThis, boundArgs: nextArgs };
    }
    case 'iife': {
      const nextBody = expr.body.map(stmt => replaceIndexRefsInStmt(stmt, indexParam));
      const nextArgs = expr.args.map(arg => replaceIndexRefsInExpr(arg, indexParam));
      return nextBody.every((stmt, i) => stmt === expr.body[i]) && nextArgs.every((arg, i) => arg === expr.args[i])
        ? expr
        : { ...expr, body: nextBody, args: nextArgs };
    }
    case 'formattedArray': {
      const nextElements = expr.elements.map(el => replaceIndexRefsInExpr(el, indexParam));
      return nextElements.every((el, i) => el === expr.elements[i]) ? expr : { ...expr, elements: nextElements };
    }
    case 'raw':
      return expr;
    default:
      return expr;
  }
}

function replaceIndexRefsInStmt(stmt: JSStatement, indexParam: string): JSStatement {
  switch (stmt.type) {
    case 'varDecl': {
      if (!stmt.init) return stmt;
      const nextInit = replaceIndexRefsInExpr(stmt.init, indexParam);
      return nextInit === stmt.init ? stmt : { ...stmt, init: nextInit };
    }
    case 'return': {
      if (!stmt.argument) return stmt;
      const nextArg = replaceIndexRefsInExpr(stmt.argument, indexParam);
      return nextArg === stmt.argument ? stmt : { ...stmt, argument: nextArg };
    }
    case 'exprStmt': {
      const nextExpr = replaceIndexRefsInExpr(stmt.expression, indexParam);
      return nextExpr === stmt.expression ? stmt : { ...stmt, expression: nextExpr };
    }
    default:
      return stmt;
  }
}

// ============================================================================
// If
// ============================================================================

/**
 * Build an if block.
 *
 * Generates: $_if(condition, trueBranch, falseBranch, ctx)
 */
function buildIf(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): JSExpression {
  const newCtxName = nextCtxName(ctx);

  // Build condition expression
  let conditionExpr = buildValue(ctx, control.condition, ctxName);

  // In compat mode, when the condition is a simple this.PROP path,
  // wrap with __gxtGetCellOrFormula for cross-module-instance notification.
  // This tags the condition getter so the patched $_if can register manual watchers.
  // Uses optional call ?.() to gracefully degrade when the function is not defined.
  // IMPORTANT: Always use `this` (not ctxName) for this.X paths because `this`
  // refers to the component instance, while ctxName may refer to a nested
  // block context (e.g., inside {{#each}}) that doesn't have the property.
  // Not in the Ember native layer (EMBER_NATIVE): there is no compat bridge
  // hook to consult, and the plain getter would bypass the self alias (G6) and
  // the property-tag tap (G8) the condition path already carries.
  if (
    ctx.flags.IS_GLIMMER_COMPAT_MODE &&
    ctx.flags.WITH_EMBER_INTEGRATION &&
    !ctx.flags.EMBER_NATIVE &&
    control.condition.kind === 'path'
  ) {
    const expr = control.condition.expression;
    const thisMatch = expr.match(/^this\.([a-zA-Z_$][a-zA-Z0-9_$]*)$/);
    if (thisMatch) {
      const propName = thisMatch[1];
      // Emit a `typeof === 'function'` guard rather than `??` so a buggy
      // host hook that returns a falsy-but-defined value (`0`, `""`, etc.)
      // still falls through to the plain getter instead of being passed
      // straight to `$_if` as the condition.
      conditionExpr = B.raw(
        `((__r) => typeof __r === 'function' ? __r : (() => this.${propName}))(globalThis.__gxtGetCellOrFormula?.(this, "${propName}"))`,
        control.condition.sourceRange
      );
    }
  }

  // Build branches
  const trueBranch = buildIfBranch(ctx, control.children, newCtxName, ctxName);
  const falseBranch = buildIfBranch(ctx, control.inverse, newCtxName, ctxName);

  // $_if(condition, trueBranch, falseBranch, ctx)
  // In compat mode, always use `this` as the component context (4th arg)
  // because templates are rendered as functions where `this` is the component.
  // Inside nested blocks (e.g., {{#each}}), ctxName is the UcW context which
  // is NOT the component — using it would break initDOM() in GXT.
  const componentCtx = ctx.flags.IS_GLIMMER_COMPAT_MODE ? 'this' : ctxName;
  // Use formatted call when formatting is enabled for better readability
  return B.call(
    B.id(SYMBOLS.IF),
    [
      conditionExpr,
      trueBranch,
      falseBranch,
      B.id(componentCtx),
    ],
    control.sourceRange,
    ctx.formatter.options.enabled,
    'BlockStatement'
  );
}

/**
 * Build an if branch callback.
 *
 * Generates: (branchCtx) => $_ucw((extraCtx) => [children], branchCtx)
 *        or: (branchCtx) => []
 */
function buildIfBranch(
  ctx: CompilerContext,
  children: readonly HBSChild[] | null,
  branchCtxName: string,
  _parentCtxName: string
): JSExpression {
  // Empty branch - use branchCtxName for the arrow parameter (never 'this')
  if (!children || children.length === 0) {
    return B.arrow([branchCtxName], B.array([]));
  }

  const extraCtx = nextCtxName(ctx);

  // Build children as JSExpressions (proper tree for correct indentation)
  const childExprs = buildChildrenExprs(ctx, children, extraCtx);
  const childArrayExpr = ctx.formatter.options.enabled && childExprs.length > 0
    ? B.formattedArray(childExprs, true)
    : B.array(childExprs);

  // Wrap in UCW for reactivity safety
  // TODO: Detect truly stable children and avoid wrapping
  const ucwCall = B.call(
    B.id(SYMBOLS.UCW),
    [
      B.arrow([extraCtx], childArrayExpr),
      B.id(branchCtxName),
    ]
  );

  return B.arrow([branchCtxName], ucwCall);
}

// ============================================================================
// Let
// ============================================================================

/**
 * Build a let block as a spread IIFE.
 *
 * Generates:
 *   ...(() => {
 *     let foo = () => expr;    // non-primitive: getter for reactivity
 *     let bar = "literal";     // primitive: direct value
 *     return [children];
 *   })()
 *
 * Arrow functions inherit `this` from the enclosing scope, so
 * `this.xxx` references in both declarations and children work correctly.
 * JavaScript `let` scoping inside the IIFE handles shadowing of nested
 * let blocks with the same variable names.
 *
 * For non-primitive getters, the child expression tree is walked to replace
 * identifier references with call expressions (e.g., `foo` -> `foo()`),
 * similar to how `replaceIndexRefsInExpr` works for each-block indices.
 */
function buildLet(
  ctx: CompilerContext,
  control: HBSControlExpression,
  ctxName: string
): JSExpression {
  const bindings = control.letBindings ?? [];

  // Build the value expressions first (in binding order — buildValue advances
  // per-template counters such as the helper call-site index).
  const valueExprs = bindings.map((binding) => buildValue(ctx, binding.value, ctxName));

  // Emit names. Reserved-word binding names (`if`, `class`, …) are escaped to
  // a safe identifier at the declaration site; references emit the same name
  // (serializers/value.ts emitBindingRootName). Glimmer evaluates every let
  // value in the OUTER scope, but a JS `let` is in scope (TDZ) for its whole
  // block: a binding whose name occurs in one of this let's value expressions —
  // `{{#let (hash a=1) as |hash|}}` with a lexical `hash` helper (the getter
  // would call itself forever), a swap `{{#let b a as |a b|}}` — is declared
  // under a fresh per-template name instead (BindingInfo.emitName). A let whose
  // values don't mention its own names emits byte-identically.
  const emitNames = bindings.map((binding) => {
    const escaped = escapeBindingName(binding.name);
    if (!valueExprs.some((expr) => readsIdentifier(expr, escaped))) return escaped;
    return `${escaped}$${++ctx.letBlockCounter}`;
  });

  // Collect non-primitive binding names (these are getters that need calling).
  // Uses the EMIT name (escaped / renamed), so the getter-ref → call rewrite
  // (replaceLetGetterRefsInExpr) matches the declared identifier.
  const getterNames = new Set<string>();
  bindings.forEach((binding, index) => {
    if (!binding.isPrimitive) {
      getterNames.add(emitNames[index]!);
    }
  });

  // Ember compat (WITH_EMBER_INTEGRATION without EMBER_NATIVE, whose host
  // helper manager keeps one helper instance per call site): the value of a
  // helper call is a Glimmer reference, `$__ref(() => …)` — the helper runs
  // when the block first reads the binding and again only when a cell it read
  // changed, not on every read of the binding.
  const compatReferences =
    ctx.flags.WITH_EMBER_INTEGRATION === true && ctx.flags.EMBER_NATIVE !== true;

  // Build variable declarations.
  const varDecls: JSStatement[] = bindings.map((binding, index) => {
    const emitName = emitNames[index]!;
    const valueExpr = valueExprs[index]!;
    if (binding.isPrimitive) {
      return B.varDecl('let', emitName, valueExpr);
    } else {
      // If buildValue already produced a reactive getter (arrow function),
      // use it directly — don't double-wrap with another arrow.
      const isAlreadyGetter = valueExpr.type === 'reactiveGetter' || valueExpr.type === 'arrow';
      const getterExpr = isAlreadyGetter ? valueExpr : B.arrow([], valueExpr);
      if (compatReferences && binding.value.kind === 'helper') {
        return B.varDecl('let', emitName, B.call(SYMBOLS.REF, [getterExpr], binding.value.sourceRange));
      }
      return B.varDecl('let', emitName, getterExpr);
    }
  });

  // Ember compat: where a write of a binding of a path goes, found here, in
  // the let's scope (`withArgSource`). A component argument that is the
  // binding writes through a getter of the object the let declares
  // (`parentVar`, set when an argument uses it), so a block param of the same
  // name as one of the path's names, inside the let, does not capture it.
  const letSources = bindings.map((binding) =>
    compatReferences && ctx.flags.IS_GLIMMER_COMPAT_MODE
      ? letWriteSourceOf(ctx, binding.value, ctxName)
      : undefined,
  );

  // Add let bindings in a fresh scope frame so nested `{{#let}}` blocks
  // shadow rather than clobber the outer binding.
  ctx.scopeTracker.enterScope('let');
  bindings.forEach((binding, index) => {
    const emitName = emitNames[index]!;
    const letSource = letSources[index]?.source;
    ctx.scopeTracker.addBinding(
      binding.name,
      emitName === escapeBindingName(binding.name)
        ? { kind: 'let-binding', name: binding.name, letSource }
        : { kind: 'let-binding', name: binding.name, emitName, letSource },
    );
  });

  // Build children as JSExpressions. They join the list the block is in,
  // which reads them in template order (EMBER_TEMPLATE_ORDER) when it is
  // rendered where it is built.
  const childExprs = buildChildrenExprs(ctx, control.children, ctxName, false);

  // Exit let scope, restoring outer bindings.
  ctx.scopeTracker.exitScope();

  // For non-primitive getters, replace identifier references with calls
  const rewrittenExprs = getterNames.size > 0
    ? childExprs.map((expr) => replaceLetGetterRefsInExpr(expr, getterNames))
    : childExprs;

  // Build return array
  const childArrayExpr = ctx.formatter.options.enabled && rewrittenExprs.length > 0
    ? B.formattedArray(rewrittenExprs, true)
    : B.array(rewrittenExprs);

  // The getters of the objects the arguments that are a binding write to (a
  // binding of an outer binding shares that let's).
  const sourceDecls: JSStatement[] = [];
  for (const found of letSources) {
    if (found === undefined || found.shared) continue;
    const source: LetWriteSource = found.source;
    if (source.parentVar !== null) {
      sourceDecls.push(B.varDecl('let', source.parentVar, B.arrow([], source.parent)));
    }
  }

  // Build arrow-function IIFE: ...(() => { declarations; return [children]; })()
  // Arrow function preserves this from the enclosing scope.
  const body: JSStatement[] = [
    ...varDecls,
    ...sourceDecls,
    B.ret(childArrayExpr),
  ];

  const arrowFn = B.arrowBlock([], body, control.sourceRange);
  return B.spread(B.call(arrowFn, [], control.sourceRange));
}

/**
 * Whether a built JS expression READS the identifier `name`: an identifier, the
 * root of a runtime reference (`name.x`, `name?.[…]`), or a word in raw code.
 * String literals, member property names and object keys are not reads.
 */
function readsIdentifier(node: unknown, name: string): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => readsIdentifier(item, name));
  const n = node as Record<string, unknown>;
  switch (n.type) {
    case 'literal':
      return false;
    case 'identifier':
      return n.name === name;
    case 'runtimeRef':
      return String(n.symbol).split(/[?.[]/)[0] === name;
    case 'raw':
      return new RegExp(
        `(^|[^\\w$.'"])${name.replace(/[$]/g, '\\$&')}(?![\\w$'"])`,
      ).test(String(n.code));
  }
  for (const key in n) {
    if (key === 'sourceRange' || key === 'type') continue;
    if (readsIdentifier(n[key], name)) return true;
  }
  return false;
}

/**
 * Replace identifier references to let-binding getters with call expressions.
 * For a getter foo, transforms foo -> foo() and () => foo -> () => foo().
 */
function replaceLetGetterRefsInExpr(expr: JSExpression, getterNames: Set<string>): JSExpression {
  switch (expr.type) {
    case 'identifier': {
      if (getterNames.has(expr.name)) {
        return B.call(expr, [], expr.sourceRange);
      }
      // A dotted path identifier (a modifier callee `x.foo`): call the
      // getter, then read the members.
      const dotted = expr.name.split(/[?.\[]/)[0];
      if (dotted !== expr.name && dotted && getterNames.has(dotted)) {
        return B.raw(`${dotted}()${expr.name.slice(dotted.length)}`, expr.sourceRange);
      }
      return expr;
    }
    case 'runtimeRef': {
      const rootName = expr.symbol.split(/[?.\[]/)[0];
      if (rootName && getterNames.has(rootName)) {
        const rest = expr.symbol.slice(rootName.length);
        if (rest) {
          return B.raw(`${rootName}()${rest}`, expr.sourceRange);
        }
        return B.call(B.id(rootName, expr.sourceRange), [], expr.sourceRange);
      }
      return expr;
    }
    case 'member': {
      const nextObject = replaceLetGetterRefsInExpr(expr.object, getterNames);
      const nextProp = expr.computed
        ? replaceLetGetterRefsInExpr(expr.property as JSExpression, getterNames)
        : expr.property;
      if (nextObject === expr.object && nextProp === expr.property) return expr;
      return { ...expr, object: nextObject, property: nextProp };
    }
    case 'call': {
      const nextCallee = replaceLetGetterRefsInExpr(expr.callee, getterNames);
      const nextArgs = expr.arguments.map(arg => replaceLetGetterRefsInExpr(arg, getterNames));
      return nextCallee === expr.callee && nextArgs.every((arg, i) => arg === expr.arguments[i])
        ? expr
        : { ...expr, callee: nextCallee, arguments: nextArgs };
    }
    case 'methodCall': {
      const nextObject = replaceLetGetterRefsInExpr(expr.object, getterNames);
      const nextArgs = expr.arguments.map(arg => replaceLetGetterRefsInExpr(arg, getterNames));
      return nextObject === expr.object && nextArgs.every((arg, i) => arg === expr.arguments[i])
        ? expr
        : { ...expr, object: nextObject, arguments: nextArgs };
    }
    case 'arrow': {
      if (expr.expression) {
        const nextBody = replaceLetGetterRefsInExpr(expr.body as JSExpression, getterNames);
        return nextBody === expr.body ? expr : { ...expr, body: nextBody };
      }
      // For block-body arrows, check if any varDecl shadows getter names
      const arrowScopedNames = reduceShadowedNames(getterNames, expr.body as JSStatement[]);
      if (arrowScopedNames.size === 0) return expr;
      const nextBody = (expr.body as JSStatement[]).map(stmt => replaceLetGetterRefsInStmt(stmt, arrowScopedNames));
      return nextBody.every((stmt, i) => stmt === (expr.body as JSStatement[])[i])
        ? expr
        : { ...expr, body: nextBody };
    }
    case 'function': {
      const funcScopedNames = reduceShadowedNames(getterNames, expr.body);
      if (funcScopedNames.size === 0) return expr;
      const nextBody = expr.body.map(stmt => replaceLetGetterRefsInStmt(stmt, funcScopedNames));
      return nextBody.every((stmt, i) => stmt === expr.body[i]) ? expr : { ...expr, body: nextBody };
    }
    case 'array': {
      const nextElements = expr.elements.map(el => replaceLetGetterRefsInExpr(el, getterNames));
      return nextElements.every((el, i) => el === expr.elements[i]) ? expr : { ...expr, elements: nextElements };
    }
    case 'formattedArray': {
      const nextElements = expr.elements.map(el => replaceLetGetterRefsInExpr(el, getterNames));
      return nextElements.every((el, i) => el === expr.elements[i]) ? expr : { ...expr, elements: nextElements };
    }
    case 'object': {
      const nextProps = expr.properties.map(prop => {
        const nextVal = replaceLetGetterRefsInExpr(prop.value, getterNames);
        return nextVal === prop.value ? prop : { ...prop, value: nextVal };
      });
      return nextProps.every((prop, i) => prop === expr.properties[i]) ? expr : { ...expr, properties: nextProps };
    }
    case 'spread': {
      const nextArg = replaceLetGetterRefsInExpr(expr.argument, getterNames);
      return nextArg === expr.argument ? expr : { ...expr, argument: nextArg };
    }
    case 'binary': {
      const nextLeft = replaceLetGetterRefsInExpr(expr.left, getterNames);
      const nextRight = replaceLetGetterRefsInExpr(expr.right, getterNames);
      return nextLeft === expr.left && nextRight === expr.right ? expr : { ...expr, left: nextLeft, right: nextRight };
    }
    case 'conditional': {
      const nextTest = replaceLetGetterRefsInExpr(expr.test, getterNames);
      const nextCons = replaceLetGetterRefsInExpr(expr.consequent, getterNames);
      const nextAlt = replaceLetGetterRefsInExpr(expr.alternate, getterNames);
      return nextTest === expr.test && nextCons === expr.consequent && nextAlt === expr.alternate
        ? expr
        : { ...expr, test: nextTest, consequent: nextCons, alternate: nextAlt };
    }
    case 'template': {
      const nextExprs = expr.expressions.map(e => replaceLetGetterRefsInExpr(e, getterNames));
      return nextExprs.every((e, i) => e === expr.expressions[i]) ? expr : { ...expr, expressions: nextExprs };
    }
    case 'reactiveGetter': {
      const nextExpr = replaceLetGetterRefsInExpr(expr.expression, getterNames);
      return nextExpr === expr.expression ? expr : { ...expr, expression: nextExpr };
    }
    case 'methodBinding': {
      const nextFn = replaceLetGetterRefsInExpr(expr.fn, getterNames);
      const nextThis = replaceLetGetterRefsInExpr(expr.thisArg, getterNames);
      const nextArgs = expr.boundArgs.map(arg => replaceLetGetterRefsInExpr(arg, getterNames));
      return nextFn === expr.fn && nextThis === expr.thisArg && nextArgs.every((arg, i) => arg === expr.boundArgs[i])
        ? expr
        : { ...expr, fn: nextFn, thisArg: nextThis, boundArgs: nextArgs };
    }
    case 'iife': {
      // Check if any varDecl in the IIFE body shadows getter names
      const iifeScopedNames = reduceShadowedNames(getterNames, expr.body);
      const nextBody = iifeScopedNames.size > 0
        ? expr.body.map(stmt => replaceLetGetterRefsInStmt(stmt, iifeScopedNames))
        : expr.body;
      const nextArgs = expr.args.map(arg => replaceLetGetterRefsInExpr(arg, getterNames));
      return nextBody.every((stmt, i) => stmt === expr.body[i]) && nextArgs.every((arg, i) => arg === expr.args[i])
        ? expr
        : { ...expr, body: nextBody, args: nextArgs };
    }
    case 'raw':
      return expr;
    default:
      return expr;
  }
}

/**
 * Given a set of getter names and a list of statements, return a new set
 * with any names that are re-declared (shadowed) by varDecl statements removed.
 * This prevents the getter-call rewrite from modifying references to
 * inner-scoped variables that shadow outer let bindings.
 */
function reduceShadowedNames(getterNames: Set<string>, stmts: readonly JSStatement[]): Set<string> {
  const shadowed = new Set<string>();
  for (const stmt of stmts) {
    if (stmt.type === 'varDecl' && getterNames.has(stmt.name)) {
      shadowed.add(stmt.name);
    }
  }
  if (shadowed.size === 0) return getterNames;
  const reduced = new Set(getterNames);
  for (const name of shadowed) {
    reduced.delete(name);
  }
  return reduced;
}

function replaceLetGetterRefsInStmt(stmt: JSStatement, getterNames: Set<string>): JSStatement {
  switch (stmt.type) {
    case 'varDecl': {
      if (!stmt.init) return stmt;
      const nextInit = replaceLetGetterRefsInExpr(stmt.init, getterNames);
      return nextInit === stmt.init ? stmt : { ...stmt, init: nextInit };
    }
    case 'return': {
      if (!stmt.argument) return stmt;
      const nextArg = replaceLetGetterRefsInExpr(stmt.argument, getterNames);
      return nextArg === stmt.argument ? stmt : { ...stmt, argument: nextArg };
    }
    case 'exprStmt': {
      const nextExpr = replaceLetGetterRefsInExpr(stmt.expression, getterNames);
      return nextExpr === stmt.expression ? stmt : { ...stmt, expression: nextExpr };
    }
    default:
      return stmt;
  }
}

// ============================================================================
// Stability Detection
// ============================================================================

/**
 * EMBER_NATIVE: static text around exactly ONE stable child (see
 * hasStableChildsForControlNode). The native build keeps Glimmer's template
 * whitespace, so this is the common `{{#each}}` row shape (`\n  <tr>…</tr>\n`).
 * Static text is inert — a text node created once per row, never re-rendered —
 * so such a body needs no per-row UnstableChildWrapper either: it is emitted as
 * a plain array, which the list's native row path owns (list.ts buildNativeRow).
 */
function hasStableChildAmidStaticText(children: readonly HBSChild[] | null): boolean {
  if (!children) return false;
  let stableChild: NonNullable<HBSChild> | null = null;
  let hasText = false;
  for (const child of children) {
    if (child === null) continue;
    if (typeof child === 'string') {
      hasText = true;
    } else if (stableChild === null) {
      stableChild = child;
    } else {
      return false;
    }
  }
  return hasText && stableChild !== null && hasStableChildsForControlNode([stableChild]);
}

/**
 * Check if children are stable for control nodes.
 *
 * Returns true only if there's exactly ONE child that is either:
 * - A component (resolved binding with hasStableChild marker), OR
 * - An element with no events and no children
 *
 * This determines when the UCW (Unstable Child Wrapper) can be omitted.
 */
function hasStableChildsForControlNode(
  children: readonly HBSChild[] | null
): boolean {
  if (!children) return true;

  // Filter out null values
  const realChildren = children.filter((el): el is NonNullable<HBSChild> => el !== null);

  // Only consider stable if exactly one child
  if (realChildren.length !== 1) {
    return false;
  }

  const child = realChildren[0];

  // Text nodes are not stable (need UCW)
  if (typeof child === 'string') {
    return false;
  }

  // SerializedValue nodes are not stable
  if ('kind' in child) {
    return false;
  }

  // Control expressions are not stable
  if ('_nodeType' in child && child._nodeType === 'control') {
    return false;
  }

  // Check if it's an HBSNode (element/component)
  if ('_nodeType' in child && child._nodeType === 'element' && child.tag) {
    // If it has hasStableChild marker from element visitor, trust it
    if (child.hasStableChild) {
      return true;
    }
    // Elements with no events and no children are stable
    if (child.events.length === 0 && child.children.length === 0) {
      return true;
    }
  }

  return false;
}
