/**
 * List Control Flow - Level 5
 *
 * Sync and Async list components for rendering arrays.
 */

// Import types from component-class to avoid circular dependency
import type { Component } from '@/core/component-class';
import type { ComponentLike, DOMApi } from '@/core/types';

// Import render/destroy functions directly (no late-binding needed)
import { renderElement, getFirstNode } from '@/core/render-core';
import { destroyElementSync, destroyElement } from '@/core/destroy';

import {
  Cell,
  MergedCell,
  formula,
  deepFnValue,
  getTracker,
  registerLeafOwnersForFormula,
  type AnyCell,
} from '@/core/reactive';
import { tagFor } from '@/core/tags';
import {
  createRowRefs,
  isRowRef,
  rowIndex,
  rowKey,
  rowRebind,
  rowRef,
  rowsFlush,
  rowsForget,
  type RowRefs,
} from '@/core/item-reference-runtime';
import { opcodeFor } from '@/core/vm';
import {
  $_debug_args,
  IN_SSR_ENV,
  isArray,
  isFn,
  isPrimitive,
  isTagLike,
  LISTS_FOR_HMR,
  RENDERED_NODES_PROPERTY,
  COMPONENT_ID_PROPERTY,
  isEmpty,
} from '@/core/shared';
import { RENDERING_CONTEXT_PROPERTY } from '@/core/types';
import { TREE, CHILD, PARENT, cId, addToTree, releaseId, nativeTreeParent } from '@/core/tree';
import { isRehydrationScheduled } from '@/core/ssr/rehydration';
import { initDOM } from '@/core/context';
import {
  registerDestructor,
  registerDestructorBatch,
  isDestructionStarted,
  isDestroyed,
  reportDestructionError,
  destroySync,
  type Destructors,
} from '../glimmer/destroyable';
import type { StaticBlockDef } from '@/core/static-block';
import {
  framesQualify,
  frameHostHooksInstalled,
  syncFrames,
  destroyFrameState,
  type EachFrame,
  type FrameSharedEntry,
} from './list-frames';
import {
  setParentContext,
  getParentContext,
  pushParentContext,
  popParentContext,
} from '../tracking';
import { isNativeRuntime } from '../native-content';
import { HOST_HOOKS } from '@/core/host-hooks';

// Re-export getFirstNode for backward compatibility
export { getFirstNode };

/*
  List manager for rendering and syncing arrays of items.
  Uses per-item comment markers for stable DOM boundaries,
  LIS-based move minimization, and DocumentFragment batching.

  Based on Glimmer-VM list update logic.
*/
type GenericReturnType = Array<ComponentLike | Node> | ComponentLike | Node;

// Hoisted out of the per-row `rowBodyCtx` hot path: `Symbol.for(...)` is a
// global-registry lookup, so calling it once per row added a registry probe to
// every keyed-each create. Resolving it once at module load and reusing the
// cached symbol removes that per-row lookup.
const BLOCK_WRAPPER_SYMBOL = Symbol.for('gxt-block-wrapper');

// Lightweight per-row destructor-owner context. It is a valid render context
// (carries the list's DOM api + a tree id) but renders NO DOM of its own — the
// row's actual DOM (the `<tr>` etc.) is tracked + removed by the list's existing
// keyMap/marker machinery. Its sole job is to OWN the row body's element
// binding-opcode destructors (and any nested control-flow children) so they
// tear down per-row instead of leaking onto the surviving list instance.
type RowContext = {
  [COMPONENT_ID_PROPERTY]: number;
  [RENDERED_NODES_PROPERTY]: Array<Node>;
  [RENDERING_CONTEXT_PROPERTY]: DOMApi;
  [key: symbol]: unknown;
};

export type InverseFn = (ctx: Component<any>) => GenericReturnType | null;

/**
 * The keys of the lists whose rows are built with a REFERENCE to their item
 * rather than the item: the row callback gets a cell, `ref.value` being the
 * item the row stands for now, and the compiler reads the item param through
 * `.value` in the row body (`plugins/compiler/serializers/control.ts`
 * `buildEach`, which mirrors these strings). A kept row that now stands for
 * another item is told so by updating its reference: the bindings that read
 * the item re-render in place, whatever the item is — an object, an array, a
 * primitive — as Glimmer updates the item reference of a kept row.
 *
 * - `POSITIONAL_KEY` (`key="@index"`; the compiler emits `key="@key"` of an
 *   `{{#each}}` as `@index` too, an array's iteration key being the position):
 *   a row is keyed by its position, so any item can come to stand at a kept
 *   row.
 * - `EACH_IN_KEY`: the rows of a native `{{#each-in}}`, over the
 *   `[key, value, rowKey]` entries of `$__eachIn` (helpers/each-in.ts); a row
 *   is keyed by `rowKey`, the key Glimmer gives the entry for the `key=`
 *   option, and a kept row gets the entry's current key and value.
 */
export const POSITIONAL_KEY = '@index';
export const EACH_IN_KEY = '@each-in';

/**
 * The prefix of the key of a list whose rows are keyed by a property of their
 * item and built with a reference to it (`@item:id`; the compiler emits it
 * under EMBER_NATIVE for `key="id"`, `buildEach`). The rows are keyed as those
 * of `key="id"` are. A kept row whose list now holds another object with its
 * key (a data reload: new objects, same ids) is told so by updating its
 * reference, as a positional row is: same nodes, the content of the new
 * object. A row whose object is the same pays an identity check.
 */
export const ITEM_KEY_PREFIX = '@item:';

function hasItemRefs(key: string | null | undefined): boolean {
  return key === POSITIONAL_KEY || key === EACH_IN_KEY;
}

/**
 * Whether `cell` is the item reference of a list row (`POSITIONAL_KEY` /
 * `EACH_IN_KEY`), which the item reference runtime makes
 * (item-reference-runtime.ts): a value read through it can be replaced while
 * the row stays.
 */
export function isItemReference(cell: unknown): boolean {
  return isRowRef !== null && isRowRef(cell);
}

/**
 * Forget the item a destroyed row of `key` was bound to (every row's, without
 * `key`), and release its item reference. (A plain function: a minifier
 * shortens its name.)
 */
function forgetRowItems(list: BasicListComponent<any>, key?: string): void {
  const bound = list.boundItemMap;
  if (bound !== null) {
    if (key === undefined) bound.clear();
    else bound.delete(key);
  }
  if (list.itemRefs !== null) rowsForget!(list.itemRefs, key);
}

/** A positional row's fixed `index` (the runtime's `rowIndex`), else `null`. */
function fixedRowIndex(list: BasicListComponent<any>, index: number): MergedCell | null {
  return list.hasIndex && list.itemRefs !== null ? rowIndex!(list.itemRefs, index) : null;
}

type ListComponentArgs<T> = {
  tag: Cell<T[]> | MergedCell;
  key: string | null;
  ctx: Component<any>;
  ItemComponent: (item: T, index?: number | MergedCell) => GenericReturnType;
  inverseFn?: InverseFn;
  // Set by the compiler when the each-block body actually reads `index`
  // (`{{index}}` becomes `index.value`). When false (the common case in
  // Krausest-style large lists) we skip allocating a per-row reactive
  // index formula and pass the raw number instead — this saves one
  // MergedCell + closure capture per item on every render.
  hasIndex?: boolean;
  // Opt-in row recycling (key="@recycle"). Installed by the dedicated
  // `$_eachRecycled` entry points in list-recycle.ts; when set, the subclass
  // syncList paths route items through it instead of the keyed diff. Kept as
  // an opaque callback so the entire recycle implementation (and its per-list
  // state, held in a WeakMap inside list-recycle.ts) stays TREE-SHAKABLE —
  // this class carries only this dispatch hook.
  recycle?: (list: BasicListComponent<any>, items: any[]) => void;
  // Static-block fast path (src/core/static-block.ts,
  // RESEARCH_LIST_TRACKING_OPTIMIZATION.md §2.A1/§4): when the compiler
  // qualified the each-body, `block` carries the shared cloneNode template +
  // slot table and `blockValues` produces the positional slot values for a
  // row. ItemComponent stays as the fallback (SSR / rehydration / recycle).
  block?: StaticBlockDef;
  blockValues?: (
    item: T,
    index: number | MergedCell,
    ctx: unknown,
  ) => readonly unknown[];
};
type RenderTarget = HTMLElement | DocumentFragment;

// Reusable arrays for LIS algorithm — avoids allocations on each update
const _lisTails: number[] = [];
const _lisTailIdx: number[] = [];
const _lisPred: number[] = [];

/**
 * Normalize an arbitrary `{{#each}}` input value into a real Array<T>.
 *
 * Glimmer-VM's `{{#each}}` semantics treat any non-array, non-iterable
 * value as falsy (renders the inverse). For iterables that aren't plain
 * arrays (Set, Map, custom Symbol.iterator classes, generators), the body
 * iterates with the spread elements. Ember's ArrayProxy is normalized via
 * its `.content` slot.
 *
 * Returns:
 *   - The same array if `Array.isArray(value)` (covers plain arrays and
 *     Ember `A()` / NativeArray, which IS-A Array).
 *   - `[...value]` if `value[Symbol.iterator]` is callable.
 *   - Recursive normalization on `value.content` for ArrayProxy-shaped
 *     objects (defensive: falls back to `[]` if access throws or the proxy
 *     is destroyed).
 *   - `[]` for everything else (null, undefined, false, '', 0, NaN, true,
 *     non-iterable strings, plain objects, functions, numbers).
 *
 * Strings are intentionally treated as `[]` — Glimmer's `{{#each}}` does
 * NOT iterate string characters, and the upstream tests require `'hello'`
 * to render the inverse block.
 */
// Registered Symbol matching `@ember/reactive` (gxt-backend validator.ts
// `GXT_COLLECTION_TAG`). A reactive-collection proxy (trackedArray / trackedSet)
// returns its internal native-GXT-cell-backed `collection` tag when read with
// this key. `Symbol.for` shares one identity across the ember-source bundle and
// this glimmer-next bundle without a cross-package import.
const GXT_COLLECTION_TAG = Symbol.for('@ember/reactive:gxt-collection-tag');

// If `value` is a reactive-collection proxy, read its collection cell so the
// CURRENTLY-EVALUATING formula subscribes to structural mutation. Reading the
// inner native cell's `.value` performs the `tracker.add(cell)` entanglement.
// Cheap (O(1)) and a no-op for plain arrays / ArrayProxy / non-proxy values.
function subscribeReactiveCollection(value: unknown): void {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return;
  }
  try {
    const tag = (value as Record<symbol, unknown>)[GXT_COLLECTION_TAG] as
      | { _innerCell?: { value: unknown } }
      | undefined;
    if (tag && tag._innerCell) {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      tag._innerCell.value;
    }
  } catch {
    /* best-effort subscription */
  }
}

/**
 * Ember native layer (EMBER_NATIVE build constant): Glimmer's `{{#each}}`
 * reads an array's `length` (a collection's `size`) while it builds the
 * iterator, inside the list reference's tracking frame — which is what
 * entangles an Ember tracked collection (`trackedArray` / `trackedSet` /
 * `trackedMap` from `@ember/reactive`, whose proxies consume their collection
 * tag on those reads) with the list. Do the same read inside the list-tag
 * formula so an in-place `push` / `splice` re-syncs the rows.
 *
 * It also consumes the iterable's `[]` property tag — Ember's
 * `transform-each-track-array` wraps every `{{#each x}}` source in
 * `(-track-array x)`, which consumes `tagFor(iterable, '[]')` for ANY object
 * iterable, so `notifyPropertyChange(iterable, '[]')` (EmberArray mutation
 * methods, `arrayContentDidChange`, a mutated Set / forEach-able / iterable
 * delegate, a nested `{{#each item as |x|}}` over a row's array) re-syncs the
 * rows. The tag is the same per-(obj, key) cell the host dirties.
 *
 * A host collection that invalidates through a tag of its own (an Ember
 * ArrayProxy: its `[]` tag follows `content` / `arrangedContent`, the plain
 * `[]` cell above never does) is consumed by the host's `consumeEachSource`
 * hook, in the same frame.
 */
export function consumeIterationTags(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  const tracker = getTracker();
  if (tracker !== null) tracker.add(tagFor(value, '[]'));
  const consumeEachSource = HOST_HOOKS.consumeEachSource;
  if (consumeEachSource !== undefined) consumeEachSource(value);
  if (Array.isArray(value)) {
    void value.length;
    return;
  }
  void (value as { size?: unknown }).size;
}

export function normalizeIterableValue<T>(value: unknown): T[] {
  // Fast paths: empty or already-an-array
  if (
    value === null ||
    value === undefined ||
    value === false ||
    value === '' ||
    value === 0
  ) {
    return [];
  }
  if (Array.isArray(value)) {
    // An `@ember/reactive` collection proxy (trackedArray) reports as an Array
    // (its getPrototypeOf returns Array.prototype). Returning it
    // unchanged means updateItems' per-element `items[index]` reads — run
    // ×passes ×N — hit the proxy `get` trap (readStorageFor + consumeTag per
    // index), ballooning the backing `storages` map and dominating large-list
    // syncs. The list-tag formula has ALREADY established the structural
    // subscription by reading `_innerCell.value` (see compile site +
    // subscribeReactiveCollection), so we can safely SNAPSHOT the proxy to a
    // plain array. `.slice()` hits the proxy's ARRAY_GETTER_METHODS branch —
    // ONE consumeTag + a native target.slice() — yielding a trap-free array
    // (vs Array.from which iterates index-by-index through N traps).
    if (
      (value as unknown as Record<symbol, unknown>)[GXT_COLLECTION_TAG] !==
      undefined
    ) {
      return (value as T[]).slice();
    }
    return value as T[];
  }
  // Strings have Symbol.iterator but Glimmer's #each treats them as falsy
  if (typeof value !== 'object' && typeof value !== 'function') {
    // primitives we haven't already filtered: true, non-zero numbers, bigints, symbols
    return [];
  }
  // ArrayProxy-shaped objects: defer to .content (covers Ember.ArrayProxy)
  // We check this BEFORE Symbol.iterator — ArrayProxy itself is iterable
  // via .content, but the safer/cheaper path is to read .content directly,
  // which avoids walking through the proxy's iterator-trap layer.
  if (
    typeof value === 'object' &&
    value !== null &&
    'content' in (value as object)
  ) {
    const proxy = value as {
      content?: unknown;
      isDestroyed?: boolean;
      isDestroying?: boolean;
    };
    if (proxy.isDestroyed || proxy.isDestroying) {
      return [];
    }
    try {
      const content = proxy.content;
      if (content === value) {
        // self-referential — fall through to iterator handling below
      } else if (content !== undefined) {
        return normalizeIterableValue<T>(content);
      }
    } catch {
      return [];
    }
  }
  // Generic iterable (Set, Map, custom Symbol.iterator class, generators)
  if (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] ===
      'function'
  ) {
    try {
      return Array.from(value as Iterable<T>);
    } catch {
      return [];
    }
  }
  // ForEach-based delegates (Ember test ForEachable, custom collection
  // wrappers without Symbol.iterator). Glimmer-VM iterates these via the
  // `forEach` callback to produce an array of items. Also require a
  // `length` property so we don't accidentally drain a non-collection
  // object that happens to expose a `forEach` method (e.g. NodeList-like
  // shapes are fine; arbitrary objects with an unrelated `forEach` would
  // be unusual but length-gating keeps us closer to a "collection" shape).
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { forEach?: unknown }).forEach === 'function' &&
    typeof (value as { length?: unknown }).length === 'number'
  ) {
    try {
      const out: T[] = [];
      (value as { forEach: (cb: (item: T) => void) => void }).forEach(
        (item) => {
          out.push(item);
        },
      );
      return out;
    } catch {
      return [];
    }
  }
  // Plain objects, functions, anything else — falsy
  return [];
}

/**
 * Compute positions in `arr` that form the Longest Increasing Subsequence.
 * Items at these positions are already in correct relative order and don't
 * need to be relocated.  O(n log n) time, O(n) space (reused).
 */
export function longestIncreasingSubsequence(
  arr: number[],
  out?: Set<number>,
): Set<number> {
  const n = arr.length;
  const result = out ?? new Set<number>();
  if (out) out.clear();
  if (n === 0) return result;

  const tails = _lisTails;
  const tailIdx = _lisTailIdx;
  const pred = _lisPred;
  tails.length = 0;
  tailIdx.length = 0;
  pred.length = n;

  for (let i = 0; i < n; i++) {
    let lo = 0,
      hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < arr[i]) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = arr[i];
    tailIdx[lo] = i;
    pred[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }

  // Reconstruct: walk predecessors back from the last element of the LIS
  let k = tailIdx[tails.length - 1];
  for (let i = tails.length - 1; i >= 0; i--) {
    result.add(k);
    k = pred[k];
  }
  return result;
}

export class BasicListComponent<T extends { id: number }> {
  keyMap: Map<string, GenericReturnType> = new Map();
  indexMap: Map<string, number> = new Map();
  // Track reactive index formulas for cleanup (dev mode only, lazily initialized)
  indexFormulaMap: Map<string, MergedCell> | null = null;
  // The RAW source object currently bound to each key's row body. On a keyed
  // REUSE where the source object changed by ref (in-place mutation of the keyed
  // property stales the key, then a ref-swap reuses by the stale key), we notify
  // the host so the row's block-param re-binds to the new object WITHOUT
  // recreating the row. Lazily allocated.
  boundItemMap: Map<string, T> | null = null;
  // Item-reference lists (`hasItemRefs`): the references of the rows, made by
  // the item reference runtime — null for every other list. A kept row's new
  // item is applied once the update has placed every row (`updateItems`).
  itemRefs: RowRefs | null = null;
  // Per-row destructor-owner context.
  //
  // The compiled each-body (`ItemComponent`) registers its per-element binding
  // opcodes (e.g. `class={{if (isSelected row)}}`, attr/text bindings, `{{on}}`
  // events, modifiers) against the ctx passed as the body's 3rd arg via
  // `registerDestructorBatch(ctx, destructors)` in `_DOM`. Historically that ctx
  // was the LIST instance (`self`), which SURVIVES a `data.length=0` clear (the
  // `{{#each}}` stays mounted) — so on clear those opcodes were NEVER torn down
  // and their formulas stayed subscribed to shared cells (`selected`, …) forever.
  // Each later mutation then re-ran every leaked + live formula (cumulative).
  //
  // Fix: hand each row a dedicated per-row destroyable ctx (a child of this list
  // in the TREE) as the body's 3rd arg. On row destroy (`fastCleanup` /
  // `destroyItem`) we `destroyElementSync(rowCtx, skipDom=true)` so the row's
  // binding opcodes UNSUBSCRIBE. Keyed by item key, parallel to `keyMap`.
  rowCtxMap: Map<string, RowContext> | null = null;
  // Track per-item markers for stable relocation boundaries
  itemMarkers: Map<string, Comment> = new Map();
  markerSet: Set<Comment> = new Set();
  // Per-update cache of the install-once-stable `registerListMarker` host
  // hook (resolved once at the top of updateItems instead of per new marker).
  // undefined when no hook is installed (standalone default → no-op).
  private _registerMarkerHook: ((m: Comment) => void) | undefined = undefined;
  // Reusable arrays/sets — cleared per update to avoid GC pressure
  private _existKeys: string[] = [];
  private _existNewIdx: number[] = [];
  private _existOldIdx: number[] = [];
  private _itemKeys: string[] = []; // cached keys for current update
  private _lisResult: Set<number> = new Set();
  private _updatingKeys: Set<string> = new Set();
  private _moveSet: Set<string> = new Set();
  private _freshMoveKeys: Set<string> = new Set();
  // Reused dedupe set for the right-to-left move phase — only populated
  // when the items array contains duplicate keys. Cleared per call.
  private _processedKeys: Set<string> = new Set();
  protected _keysToRemove: string[] = [];
  protected _rowsToRemove: GenericReturnType[] = [];
  // Set by syncList when the incoming items are a strict append-only superset of
  // the current rows (existing prefix unchanged + in order) AND nothing was
  // removed. updateItems reads this to take the O(added) incremental-append path
  // (skip existing-key bookkeeping + LIS + full move scan). Reset to false at the
  // start of every syncList.
  protected _appendOnlyVerdict = false;
  [RENDERED_NODES_PROPERTY]: Array<Node> = [];
  [COMPONENT_ID_PROPERTY] = cId();
  ItemComponent: (
    item: T,
    index: number | MergedCell,
    ctx: Component<any>,
  ) => GenericReturnType;
  inverseFn: InverseFn | null = null;
  inverseContent: GenericReturnType | null = null;
  bottomMarker!: Comment;
  topMarker!: Comment;
  key: string = '@identity';
  tag!: Cell<T[]> | MergedCell;
  isFirstRender = true;
  get ctx() {
    return this;
  }
  protected keysForItems(
    items: T[],
    keyForItem: (item: T, index: number, items: T[]) => string,
  ): Set<string> {
    const set = this._updatingKeys;
    set.clear();
    for (let i = 0; i < items.length; i++) {
      set.add(keyForItem(items[i], i, items));
    }
    return set;
  }
  /**
   * Detach this list's child-id set before bulk destruction.
   *
   * This lets child destructors skip parent-sibling bookkeeping and avoids
   * allocating a replacement empty Set on every fast cleanup.
   */
  protected detachTreeChildren(): void {
    // A destroyed list has no child-id set left (`addToTree`'s cleanup took
    // it), and the tree may have handed its id to another node since: the
    // part of an async teardown that runs after the cascade which destroyed
    // the list (`syncList([])` in the list's destructor) must leave that
    // node's children alone.
    if (isDestroyed(this)) return;
    CHILD.delete(this[COMPONENT_ID_PROPERTY]);
  }
  /**
   * Resolve the ctx that the row body (`ItemComponent`) should register its
   * per-element binding-opcode destructors against.
   *
   * Allocate a per-row {@link RowContext} that is a child of this list in the
   * TREE and store it by key, so a clear/remove unsubscribes the row's
   * `class`/attr/text/event/modifier opcodes.
   *
   * IMPORTANT: this does NOT touch `setParentContext`. The leak is confined to
   * the row body's DIRECT element binding opcodes (which `_DOM` registers
   * against the ctx ARG, i.e. this returned rowCtx) — for a "stable" each-body
   * (single element, no `$_ucw` wrapper; the Krausest `<tr>` case). When the
   * body is `$_ucw`-wrapped (text / multi-child / nested-control rows), the UCW
   * is ITSELF a per-row destroyable already tracked in `keyMap` and torn down by
   * the existing `destroyElementSync(keyMapRow)` path, so there is no leak to
   * fix there — and the UCW must keep attaching to its lexical parent (the list
   * `self`, via the unchanged ambient `getParentContext()`). Re-parenting the
   * UCW under rowCtx regressed `toggling {{#each}}` / `{{#each-in}}` inverse
   * (else-branch) rendering, so we leave the parent-context chain untouched and
   * let rowCtx own ONLY the opcodes `_DOM` registers directly against it.
   */
  protected rowBodyCtx(key: string): ComponentLike {
    const rowCtx: RowContext = {
      [COMPONENT_ID_PROPERTY]: cId(),
      [RENDERED_NODES_PROPERTY]: [],
      [RENDERING_CONTEXT_PROPERTY]: this.api,
      // Mark as a glimmer-next-native block wrapper so host consumers (e.g.
      // ember.js' gxt-backend `$_tag` / `$_GET_ARGS` path) DON'T re-stamp our
      // COMPONENT_ID with the shared gxt-root id. Without this, the row body
      // (rendered with rowCtx as its ctx) re-stamps rowCtx's id to the root id
      // → rowCtx's CHILD bucket collapses into the root's, so destroying the
      // row cascades through the ENTIRE root subtree (incl. the list itself).
      // Symbol.for keeps the contract identical to dom.ts's $BLOCK_WRAPPER_SYMBOL
      // across the package boundary (no import → no cycle). Cached at module
      // load (BLOCK_WRAPPER_SYMBOL) to avoid a per-row registry lookup.
      [BLOCK_WRAPPER_SYMBOL]: true,
    };
    // Propagate the dynamic-eval resolver to deferred/appended rows. The list
    // captured `this.$_eval` from its ctx at construction (see constructor);
    // rows created AFTER initial render render with rowCtx as their ctx, and
    // `globalThis.$_eval` is no longer set by then, so without this an
    // `{{unknownIdentifier}}` in an appended row would resolve to its literal
    // name instead of the eval'd value. Mirrors dom.ts's deferred-render path.
    if (WITH_DYNAMIC_EVAL) {
      // @ts-expect-error $_eval may exist on the list instance
      if (this.$_eval) (rowCtx as any).$_eval = this.$_eval;
    }
    // @ts-expect-error rowCtx is a minimal ComponentLike for tree bookkeeping
    addToTree(this, rowCtx, 'from list rowBodyCtx');
    if (this.rowCtxMap === null) this.rowCtxMap = new Map();
    this.rowCtxMap.set(key, rowCtx);
    // Announce the per-row destructor-owner ctx to the host so it can attach
    // its own pre-destroy work via `registerDestructor(rowCtx, …)`. Those
    // destructors fire from `destroyRowCtx` (per-row path) / `teardownAllRowCtxs`
    // (bulk path) BEFORE the row DOM is removed. No-op when no host hook is
    // installed (standalone GXT is unchanged).
    if (HOST_HOOKS.onRowContextCreated) HOST_HOOKS.onRowContextCreated(rowCtx);
    return rowCtx as unknown as ComponentLike;
  }
  /**
   * Tear down the per-row destructor-owner ctx for `key` (if any), firing the
   * row body's element binding opcodes AND cascading to its TREE children.
   *
   * `skipDom=false`: when the row body is `$_ucw`-wrapped (text / multi-child /
   * nested-control rows), the UCW component is `addToTree`'d UNDER rowCtx (see
   * `_component`'s `addToTree(ctx, instance)` with ctx = our rowCtx). So the
   * UCW (and its yielded/rendered DOM) is a tree child of rowCtx and MUST be
   * removed by this cascade — `skipDom=true` would mark it destroyed without
   * removing its DOM, and the caller's separate `destroyElementSync(row)` then
   * no-ops (the row IS that already-destroyed UCW), leaking the DOM (the
   * `{{#each}}{{yield}}` accumulation bug). For a stable `<tr>` body rowCtx has
   * no tree children + empty RENDERED_NODES, so this only fires its opcodes and
   * the raw `<tr>` node is removed by the caller's row path. Idempotent.
   */
  protected destroyRowCtx(key: string): void {
    const map = this.rowCtxMap;
    if (map === null) return;
    const rowCtx = map.get(key);
    if (rowCtx === undefined) return;
    map.delete(key);
    const rowId = rowCtx[COMPONENT_ID_PROPERTY];
    destroyElementSync(rowCtx as unknown as ComponentLike, false, this.api);
    // Detach the (now-destroyed) row ctx from the tree maps.
    CHILD.delete(rowId);
    TREE.delete(rowId);
    PARENT.delete(rowId);
    const childSet = CHILD.get(this[COMPONENT_ID_PROPERTY]);
    if (childSet !== undefined) childSet.delete(rowId);
  }
  /**
   * Tear down EVERY tracked per-row ctx (used by the bulk clear paths). Runs
   * each row's element binding opcodes synchronously (skipDom — the row DOM is
   * removed by the bulk `clearChildren`) and detaches all row ctxs from the
   * tree, then clears the map. No-op when not tracking per-row ctxs.
   */
  protected teardownAllRowCtxs(): void {
    const rowCtxMap = this.rowCtxMap;
    if (rowCtxMap === null || rowCtxMap.size === 0) return;
    const listId = this[COMPONENT_ID_PROPERTY];
    const childSet = CHILD.get(listId);
    // First-error-wins: a throwing row destructor must not leak the remaining
    // rowCtxs. Registry bookkeeping still runs for each row; first error after.
    let firstError: unknown = undefined;
    for (const [key, rowCtx] of rowCtxMap) {
      const rowId = rowCtx[COMPONENT_ID_PROPERTY];
      // EMBER_NATIVE: an unwrapped row's nested blocks are tree children of
      // its rowCtx (`buildNativeRow`), which nothing below reaches — collect
      // them before `destroySync` runs rowCtx's tree cleanup.
      const nativeChildren = EMBER_NATIVE ? CHILD.get(rowId) : undefined;
      // Run ONLY the rowCtx's OWN destructors (its inline-element binding
      // opcodes + any host `onRowContextCreated` pre-destroy hook) via the
      // non-cascading `destroySync` — NOT `destroyElementSync`, which would
      // cascade through rowCtx's CHILD tree into a `$_ucw`-wrapped row body. A
      // wrapped body is ALSO tracked in `keyMap` and torn down by the bulk
      // keyMap loop, so cascading here would double-destroy it (idempotent but
      // it trips the dev double-destroy detector). The rowCtx's `addToTree`
      // cleanup (run by destroySync) detaches its own tree maps + recycles its
      // id; the manual deletes below are belt-and-braces. Mirrors the async
      // standalone `fastCleanup` path.
      if (!isDestroyed(rowCtx as object)) {
        try {
          destroySync(rowCtx as object);
        } catch (e) {
          if (firstError === undefined) firstError = e;
        }
      }
      if (nativeChildren !== undefined && nativeChildren.size > 0) {
        try {
          this.destroyRowChildren(nativeChildren, this.keyMap.get(key));
        } catch (e) {
          if (firstError === undefined) firstError = e;
        }
      }
      CHILD.delete(rowId);
      TREE.delete(rowId);
      PARENT.delete(rowId);
      if (childSet !== undefined) childSet.delete(rowId);
    }
    rowCtxMap.clear();
    if (firstError !== undefined) reportDestructionError(firstError);
  }
  /**
   * EMBER_NATIVE bulk teardown of a row ctx's tree children (skipDom: the bulk
   * clear removes the DOM). Skips what the bulk keyMap pass destroys itself:
   * the row's own value (a wrapper component, a component row) and the parts
   * of an array row — so what is left is the nested blocks of an unwrapped
   * row (see `buildNativeRow`).
   */
  private destroyRowChildren(
    children: Set<number>,
    row: GenericReturnType | undefined,
  ): void {
    for (const childId of children) {
      const child = TREE.get(childId);
      if (child === undefined || child === row || isDestructionStarted(child)) {
        continue;
      }
      if (isArray(row) && row.includes(child)) continue;
      destroyElementSync(child, true, this.api);
    }
  }
  /**
   * Keyed REUSE of the row of `key` for `item`. If the source object bound to
   * the key changed by reference (a new object with the same key, or the keyed
   * property was mutated in place, staling the key, then a ref-swap reused the
   * row by that stale key), re-bind the row's block-param to the NEW object IN
   * PLACE — preserving DOM identity (no recreate). The host hook swaps the
   * body-proxy's holder target + re-fires the body; a no-op when the host
   * hasn't installed it.
   */
  protected rebindReusedRow(key: string, item: T): void {
    const boundItemMap = this.boundItemMap;
    if (boundItemMap === null) return;
    const boundItem = boundItemMap.get(key);
    if (boundItem !== item) {
      const itemRefs = this.itemRefs;
      if (itemRefs !== null) {
        // The row reads its item through its reference: queue the update for
        // `rowsFlush`. The host hook is not for these rows — a row's
        // reference is the only thing that names its item.
        rowRebind!(itemRefs, key, item);
      } else {
        const rebind = HOST_HOOKS.rebindEachItem;
        if (typeof rebind === 'function') {
          rebind(boundItem, item);
        }
      }
      boundItemMap.set(key, item);
    }
  }
  /**
   * Fast-path for updates that preserve all existing items and only append
   * new ones at the end.
   *
   * We can safely skip the removal scan only when every old position still
   * points to the same key in the incoming list prefix.
   */
  protected isAppendOnlySuperset(
    items: T[],
    amountOfKeys: number,
    keyForItem: (item: T, index: number, items: T[]) => string,
  ): boolean {
    if (items.length < amountOfKeys) return false;
    const { indexMap } = this;
    for (let index = 0; index < amountOfKeys; index++) {
      const key = keyForItem(items[index], index, items);
      if (indexMap.get(key) !== index) {
        return false;
      }
    }
    return true;
  }
  // Cached fragment reused across relocateItem calls to avoid allocating new ones
  private _relocateFragment!: DocumentFragment;
  declare api: DOMApi;
  hasIndex = false;
  // Opt-in row-recycling dispatch hook (see ListComponentArgs.recycle).
  // Undefined unless a `$_eachRecycled` entry point installed an
  // implementation at construction; type-only declaration → zero bytes on
  // the default keyed path.
  recycleImpl?: (list: BasicListComponent<any>, items: any[]) => void;
  // Static-block fast path (see ListComponentArgs.block). Null when the
  // compiler bailed or the mode disqualifies it (recycle).
  block: StaticBlockDef | null = null;
  blockValues:
    | ((item: T, index: number | MergedCell, ctx: unknown) => readonly unknown[])
    | null = null;
  // Frame mode (static-block v2, src/core/control-flow/list-frames.ts):
  // qualifying block-bodied lists keep ONE Frame record per row instead of
  // the marker + 7-map-entry + rowCtx + per-binding-formula bookkeeping.
  // Decided once in the constructor; when true, syncList dispatches to
  // syncFrames and the v1 keyMap/marker machinery is never populated.
  frameMode = false;
  frames: Map<string, EachFrame<T>> | null = null;
  frameShared: Map<AnyCell, FrameSharedEntry> | null = null;
  constructor(
    {
      tag,
      ctx,
      key,
      ItemComponent,
      inverseFn,
      hasIndex,
      recycle,
      block,
      blockValues,
    }: ListComponentArgs<T>,
    outlet: RenderTarget,
    topMarker: Comment,
  ) {
    // A list keyed by position (or each-in rows) builds its rows with
    // references to their items, which the item reference runtime makes: a
    // template that needs it imports it (`$_itemRefKey`), or its host installs
    // it. Checked before the list joins the component tree.
    if (hasItemRefs(key) && createRowRefs === null) {
      throw new Error(`gxt: key="${key}" needs registerItemReferenceRuntime()`);
    }
    // Prefer the current parent context (set by $_ucw / block wrappers)
    // over the lexical `ctx` passed by the compiler. For nested lists
    // inside an {{#each}} body, the compiled code emits the outer
    // component `this` as ctx, but the *actual* parent in the render
    // tree is the UnstableChildWrapper created per-iteration. Linking
    // the list to that wrapper (rather than the top-level component)
    // ensures the list is destroyed when its enclosing iteration is
    // torn down, so its opcode on the source cell is unregistered.
    const parentCtx = EMBER_NATIVE
      ? (nativeTreeParent(getParentContext() as any, ctx as any) as unknown as Component<any>)
      : (getParentContext() as Component<any> | null) || ctx;
    // The dom api of the list, which its rows are created with (a row's
    // context is seeded with it). Under the Ember native runtime it is the
    // one in effect at the list's parent in the render tree, not at `ctx`:
    // the compiler hands a list the component whose template holds it, and
    // the list may be below a namespace provider of that template
    // (`<svg>{{#each …}}`) or in the scope of an `{{#in-element}}`.
    this.api = initDOM(EMBER_NATIVE ? parentCtx : ctx);
    if (inverseFn) {
      this.inverseFn = inverseFn;
    }
    if (hasIndex) {
      this.hasIndex = true;
    }
    this._relocateFragment = this.api.fragment();
    this.ItemComponent = ItemComponent;
    // Propagate $_eval from parent context for deferred rendering
    if (WITH_DYNAMIC_EVAL) {
      // @ts-expect-error $_eval may exist on ctx
      if (ctx?.$_eval) {
        // @ts-expect-error $_eval may exist
        this.$_eval = ctx.$_eval;
      }
    }
    // @ts-expect-error typings error
    addToTree(parentCtx, this, 'from list constructor');
    this[RENDERED_NODES_PROPERTY] = [];
    // Opt-in row recycling (key="@recycle"): the compiler routes such blocks
    // through `$_eachRecycled` (list-recycle.ts), which threads the recycle
    // implementation here. NOTE: there is intentionally NO '@recycle' sentinel
    // check on `key` — constructing a list directly with key='@recycle' (and
    // no `recycle` callback) treats it as a property-name key; the dev-mode
    // 'Key for item not found' guard surfaces that misuse.
    if (recycle !== undefined) {
      this.recycleImpl = recycle;
    }
    if (key) {
      if (key.startsWith(ITEM_KEY_PREFIX)) {
        // Rows keyed by a property and built with a reference to their item
        // (the item reference runtime makes it; `$_itemRefKey` installed it).
        key = key.slice(ITEM_KEY_PREFIX.length);
        if (createRowRefs === null) {
          throw new Error(`gxt: key="${key}" needs registerItemReferenceRuntime()`);
        }
        this.itemRefs = createRowRefs(key);
      }
      this.key = key;
    }
    // Static-block fast path: only for the default keyed diff. Recycle mode
    // (recycleImpl installed by $_eachRecycled) renders against per-row
    // state-object thunks whose value expressions differ — it keeps the
    // compiled-callback path. (Belt-and-braces: the compiler also never
    // emits a block for key="@recycle".)
    // Nor for the rows built with a reference to their item (`hasItemRefs`):
    // the block's values read the item itself (the compiler emits no block
    // for them).
    // Nor for a list of SVG or MathML elements (an api with a namespace): the
    // block's markup is parsed as HTML, which gives HTML elements. Asked once
    // for the list, not for a row.
    if (
      block !== undefined &&
      blockValues !== undefined &&
      this.recycleImpl === undefined &&
      !hasItemRefs(key) &&
      this.api.ns === undefined
    ) {
      this.block = block;
      this.blockValues = blockValues;
      // Frame mode (static-block v2): single-root no-event block bodies skip
      // the per-row marker/map/rowCtx/formula bookkeeping entirely (see
      // list-frames.ts for the gate rationale). Bodies reading `{{index}}`,
      // SSR/rehydration renders and Ember hosts stay on v1.
      if (
        !this.hasIndex &&
        !IN_SSR_ENV &&
        !isRehydrationScheduled() &&
        framesQualify(block) &&
        !frameHostHooksInstalled()
      ) {
        this.frameMode = true;
        // Frame teardown is owned by the LIST: when this instance is
        // destroyed, reclaim every frame's subscriptions + the list-level
        // shared-dep subscriptions. Idempotent with the subclass destructor's
        // `syncList([])` (whichever runs first does the work).
        registerDestructor(this, () => {
          destroyFrameState(this);
        });
      }
    }
    this.setupKeyForItem();
    // Register destructor to clean up the list's own TREE/PARENT/CHILD entries.
    // Attach to `this` so it fires when this list instance is destroyed as
    // part of its parent's child teardown (see parentCtx handling above).
    const listId = this[COMPONENT_ID_PROPERTY];
    registerDestructor(this, () => {
      CHILD.delete(listId);
      TREE.delete(listId);
      PARENT.delete(listId);
      // Unregister all per-item markers from the consumer-provided registry
      // (if any). The registry lets host environments (e.g. ember.js's
      // gxt-backend artifact stripper) skip our list-marker comments when
      // pruning empty comments from rendered output. See registration sites
      // in the constructor and updateItems.
      const _unreg = HOST_HOOKS.unregisterListMarker;
      if (_unreg) {
        for (const marker of this.markerSet) {
          _unreg(marker);
        }
        if (this.topMarker) _unreg(this.topMarker);
        if (this.bottomMarker) _unreg(this.bottomMarker);
      }
      this.itemMarkers.clear();
      this.markerSet.clear();
    });
    if (IS_DEV_MODE) {
      Object.defineProperty(this, $_debug_args, {
        get() {
          return {
            list: this.tag,
            key: this.key,
          };
        },
      });
      LISTS_FOR_HMR.add(this);
      registerDestructor(this, () => {
        LISTS_FOR_HMR.delete(this);
      });
    }
    // "list bottom marker"
    if (IS_DEV_MODE) {
      this.bottomMarker = this.api.comment('list bottom marker');
    } else {
      this.bottomMarker = this.api.comment();
    }
    this.topMarker = topMarker;
    if (IS_DEV_MODE) {
      // HMR / inspector bounds: topMarker..bottomMarker defines the full list extent
      this[RENDERED_NODES_PROPERTY] = [topMarker, this.bottomMarker];
    }

    this.api.insert(outlet, this.topMarker);
    this.api.insert(outlet, this.bottomMarker);

    // Notify any consumer-provided registry that these markers belong to a
    // list and must NOT be stripped by external "remove empty comments"
    // passes (e.g. ember.js's removeGxtArtifacts). The hook is a no-op when
    // no consumer has installed it.
    {
      const _reg = HOST_HOOKS.registerListMarker;
      if (_reg) {
        _reg(this.topMarker);
        _reg(this.bottomMarker);
      }
    }

    const originalTag = tag;

    if (!isTagLike(tag)) {
      if (isArray(tag)) {
        console.warn('iterator for @each should be a cell');
        tag = new Cell(tag, 'list tag');
      } else if (isFn(originalTag)) {
        tag = formula(() => {
          const v = deepFnValue(originalTag);
          // Fine-grained reactive-collection subscription: if the each source
          // resolves to an `@ember/reactive` collection proxy (trackedArray /
          // trackedSet), read its internal collection cell so THIS list-tag
          // formula entangles with it. An in-place push/splice/swap/length=0
          // dirties that native GXT cell → this formula invalidates → the list
          // opcode re-runs `syncList` → keyed LIS diff (move/insert/remove by
          // key). Without this read the source `() => this.foo` returns a stable
          // proxy reference → the formula is const → the each would freeze on
          // in-place mutation.
          subscribeReactiveCollection(v);
          if (EMBER_NATIVE) {
            consumeIterationTags(v);
            // Glimmer builds the iterator inside the list reference's tracking
            // frame: what an iterable reads while it is iterated (a custom
            // `[Symbol.iterator]`, a `forEach`) invalidates the list. So an
            // iterable that is not an array is iterated here, not when the
            // rows are synced.
            if (v !== null && typeof v === 'object' && !isArray(v)) {
              return normalizeIterableValue<T>(v);
            }
          }
          return v;
        }, 'list tag');
        registerDestructor(ctx, () => {
          (tag as MergedCell).destroy();
        });
      } else {
        // Non-tag, non-array, non-fn: normalize to an array (covers
        // Set/Map/iterables/ArrayProxy/falsy-objects passed directly).
        const normalized = normalizeIterableValue<T>(tag);
        tag = new Cell(normalized, 'list tag');
      }
    }
    this.tag = tag;
  }
  /**
   * Called once the list's opcode is bound, which read the list for the first
   * time: the list is read once when it is created, as Glimmer reads it.
   *
   * When the each source is a dynamic expression (a MergedCell formula) whose
   * deps include a LEAF object read off the render context (e.g.
   * `{{#each-in (get this.hashes this.hashes.type)}}` — the source reads
   * `this.hashes` then `.type` on the raw held object, which taps no cell),
   * register each tracked cell's held object as a value-owner of its
   * (ownerObj, ownerKey) with the Ember host. Then a nested
   * `set(this.hashes, 'type', ...)` reaches the source formula through
   * SyncCore's reverse lookup → the list re-iterates. The host hook is a no-op
   * when the host hasn't installed it (standalone glimmer-next).
   *
   * An Ember compat host can create a list inside a computation of its own:
   * the computation depends on what the list read, as it does when the list
   * is read in its frame. (The native runtime's opcode adds them to the
   * render frame itself.)
   */
  protected listBound() {
    const tag = this.tag;
    if (!(tag instanceof MergedCell)) {
      return;
    }
    if (WITH_EMBER_INTEGRATION && !EMBER_NATIVE) {
      const outer = getTracker();
      if (outer !== null && tag.relatedCells !== null) {
        tag.relatedCells.forEach((cell) => outer.add(cell));
      }
    }
    registerLeafOwnersForFormula(tag);
  }
  private relocateItem(marker: Comment, anchor: Node, parent: Node) {
    // Defensive: anchor is the same marker we're about to move. This can
    // happen under duplicate-key lists where the same DOM subtree is the
    // anchor for itself. Moving would attempt to re-insert the marker
    // before itself AFTER extracting it, which throws NotFoundError.
    if (marker === anchor) return;
    const { markerSet, bottomMarker, _relocateFragment: fragment } = this;
    // Find end boundary: next item marker or bottomMarker
    let end: Node = bottomMarker;
    let node: Node | null = marker.nextSibling;
    while (node && node !== bottomMarker) {
      if (node.nodeType === 8 && markerSet.has(node as Comment)) {
        end = node;
        break;
      }
      node = node.nextSibling;
    }
    // Item already immediately precedes the anchor — nothing to move
    if (end === anchor) return;
    // Collect marker + content into reusable fragment
    node = marker;
    let next: Node | null;
    while (node && node !== end) {
      next = node.nextSibling;
      this.api.insert(fragment, node);
      node = next;
    }
    this.api.insert(parent, fragment, anchor);
  }
  protected removeMarker(key: string) {
    const marker = this.itemMarkers.get(key);
    if (!marker) return;
    this.itemMarkers.delete(key);
    this.removeMarkerNode(marker);
  }
  /** Remove a row's marker (no longer, or never, the marker of a key). */
  protected removeMarkerNode(marker: Comment) {
    this.markerSet.delete(marker);
    if (marker.isConnected) {
      this.api.destroy(marker);
    }
  }
  /**
   * Per-`items[]` first-occurrence cache for duplicate-key qualification.
   *
   * Both `@identity` and explicit-key paths have to detect when a base key
   * (object identity, or the value of `item[this.key]`) has already been
   * seen at an earlier index in the *current* items array, so subsequent
   * occurrences can be position-qualified (`baseKey:i`) and treated as
   * distinct rows by the diff algorithm.
   *
   * Two-phase strategy to avoid per-syncList Map allocation in the
   * overwhelmingly common no-duplicates case (krausest, sane apps):
   *
   *  1. First call for a fresh items[] does a single pass over items[]
   *     adding every base key to a reusable instance Set
   *     (`_dupDetectSet`). If the Set's final size equals items.length,
   *     there are no dupes — we set `_dupHasDupes = false` and return.
   *     No Map is allocated; no entry object is allocated.
   *
   *  2. If dupes ARE detected, we lazily build the Map<baseKey,
   *     firstIndex> on the SAME pass (using a reusable instance Map,
   *     `_dupFirstIdxMap`) and set `_dupHasDupes = true`.
   *
   * The cached verdict is keyed by `_dupItemsRef`, an instance-level
   * single-slot identity cache. Per-row callers compare `items` against
   * `_dupItemsRef`; if they match, the cached verdict is consulted. Otherwise
   * detection runs.
   *
   * The cache is invalidated explicitly at the top of every `syncList`
   * (and `_dupItemsRef` is set to null) — it's intentionally narrow-scoped
   * to a single sync pass. Inside one syncList we may receive several calls
   * to `keyForItem` from `isAppendOnlySuperset`, `keysForItems`, and
   * `updateItems`; the first hit pays the O(n) detection cost, all
   * subsequent calls hit the cached verdict.
   */
  protected _dupItemsRef: T[] | null = null;
  protected _dupHasDupes = false;
  protected _dupDetectSet: Set<string> = new Set();
  protected _dupFirstIdxMap: Map<string, number> = new Map();

  /**
   * Run dedup detection for `items[]` if it differs from the cached ref.
   * After return, `_dupHasDupes` and (if true) `_dupFirstIdxMap` are
   * populated. Returns true if dupes were detected.
   *
   * `_dupDetectSet` is cleared once at the start of detection. We don't
   * clear it on the no-dupes path (the contents are scratch and will be
   * cleared on next detection). We don't clear `_dupFirstIdxMap` on the
   * no-dupes path either — `_dupHasDupes === false` ensures callers won't
   * read it; we clear lazily on the next `_dupHasDupes = true` transition.
   */
  private detectDupes(
    items: T[],
    resolveBaseKey: (item: T, i: number) => string,
  ): boolean {
    if (this._dupItemsRef === items) return this._dupHasDupes;
    const set = this._dupDetectSet;
    set.clear();
    let hasDupes = false;
    let map: Map<string, number> | null = null;
    for (let j = 0; j < items.length; j++) {
      const k = resolveBaseKey(items[j], j);
      const sizeBefore = set.size;
      set.add(k);
      if (set.size !== sizeBefore + 1) {
        // Duplicate detected. Lazily allocate (well, re-use) the index
        // map on first dupe; do NOT re-record an existing entry.
        if (!hasDupes) {
          hasDupes = true;
          map = this._dupFirstIdxMap;
          map.clear();
          // Backfill: every key already in `set` is at its first
          // occurrence. Iterate items[0..j-1] and record the first
          // index for each key (re-using existing keys without
          // re-resolving where possible). The simpler/correct path
          // is to recompute baseKey for [0..j-1].
          for (let p = 0; p < j; p++) {
            const pk = resolveBaseKey(items[p], p);
            if (!map.has(pk)) map.set(pk, p);
          }
          // Current j is duplicate; its first index is already in map.
        }
        // No-op: we keep the firstIndex we have.
      } else if (hasDupes) {
        // Past first dupe — record any newly-seen key.
        if (!map!.has(k)) map!.set(k, j);
      }
    }
    this._dupItemsRef = items;
    this._dupHasDupes = hasDupes;
    return hasDupes;
  }

  /**
   * Glimmer `@identity` for PRIMITIVE items (the Ember native runtime): a
   * primitive row is keyed by its value (type-qualified, duplicates
   * position-qualified like duplicate object refs), so `[1, 2, 3] → [1, 3]`
   * keeps — moves — the `3` row instead of re-creating it, and index cells
   * follow the move. Off (gxt's historic default): primitive keys are
   * position-qualified (`value:index`), a moved primitive row is re-created.
   */
  protected primitiveByValue = false;

  private setupKeyForItem() {
    if (this.key === '@identity') {
      let cnt = 0;
      const map: WeakMap<T & object, string> = new WeakMap();
      // Ember (native and compat): Glimmer keys a primitive by its value.
      const primitiveByValue = (this.primitiveByValue =
        isNativeRuntime() || WITH_EMBER_INTEGRATION);
      const baseKeyOf = (item: T, i: number): string => {
        if (isPrimitive(item) || isEmpty(item)) {
          return primitiveByValue
            ? `\u0000${typeof item}:${String(item)}`
            : `${String(item)}:${i}`;
        }
        const existing = map.get(item as T & object);
        if (existing !== undefined) return existing;
        const key = ++cnt as unknown as string;
        map.set(item as T & object, key);
        return key;
      };
      this.keyForItem = (item: T, i: number, items?: T[]) => {
        const baseKey = baseKeyOf(item, i);
        if (!primitiveByValue && (isPrimitive(item) || isEmpty(item))) {
          // Primitive base keys are already position-qualified, so the
          // duplicate-detection step below is unnecessary and would
          // misfire (every primitive of the same value would re-qualify
          // again).
          return baseKey;
        }
        // Duplicate-reference support: when the same object ref appears
        // more than once in the current items array, the first occurrence
        // uses the stable identity key; every subsequent occurrence gets
        // a position-qualified key so the diff algorithm treats it as a
        // distinct row. This preserves identity stability for the common
        // (no-duplicates) case. Inline fast-path: when the cached verdict
        // matches `items` and reports no dupes, the entire branch reduces
        // to two ref-equal compares + a boolean check (no method call).
        if (items !== undefined) {
          if (this._dupItemsRef !== items) {
            this.detectDupes(items, baseKeyOf);
          }
          if (this._dupHasDupes) {
            const firstIdx = this._dupFirstIdxMap.get(baseKey);
            if (firstIdx !== undefined && firstIdx < i) {
              return `${baseKey}:${i}` as unknown as string;
            }
          }
        }
        return baseKey;
      };
    } else if (hasItemRefs(this.key)) {
      // Positional key (emberjs/ember.js#21340: the `@index`-key Updating test
      // and native "@key keys items by position"): the row at position `i` is
      // keyed by `i`, so a reorder leaves every key in place — the diff keeps
      // (never moves) the row node, `rebindReusedRow` points its item
      // reference at the item now at its position, and `@index` yields the
      // stable position. `{{#each-in}}` entries carry the key of their row
      // (`$__eachIn`), made unique within the entries. The item reference
      // runtime keys these rows and makes their references; a template that
      // needs it imports it (`$_itemRefKey`), or its host installs it.
      // (The constructor checked that it is installed.)
      const rows = createRowRefs!(this.key);
      this.itemRefs = rows;
      this.keyForItem = (item: T, i: number) => rowKey!(rows, item, i);
    } else {
      const resolveRawKey = (item: T, i: number): string => {
        // Null/undefined/primitive items cannot be keyed by an arbitrary
        // property name. Fall back to a position-qualified primitive key,
        // matching the `@identity` branch behavior. This avoids throwing on
        // arrays such as `[1, null]` or `[1, undefined]`, which the upstream
        // Ember runtime treats as render-but-not-keyed entries.
        if (item === null || item === undefined || isPrimitive(item)) {
          return `${String(item)}:${i}`;
        }
        if (IS_DEV_MODE) {
          if (this.key.split('.').length > 1) {
            console.warn(
              'Nested keys are not supported yet, likely you need to specify custom keyForItem function',
            );
            const resolvedKeyValue = this.key.split('.').reduce((acc, key) => {
              // @ts-expect-error unknown key
              return acc?.[key];
            }, item);
            console.log({ resolvedKeyValue, key: this.key, item });
            return String(resolvedKeyValue);
          }
          // @ts-expect-error unknown key
          if (typeof item[this.key] === 'undefined') {
            throw new Error(
              `Key for item not found, ${JSON.stringify(item)} ${this.key}`,
            );
          }
        }
        // @ts-expect-error unknown key
        return item[this.key] as unknown as string;
      };
      const baseKeyOf = (item: T, i: number): string => resolveRawKey(item, i);
      this.keyForItem = (item: T, i: number, items?: T[]) => {
        const baseKey = resolveRawKey(item, i);
        // Duplicate-key support: when multiple items produce the same
        // key (e.g. `{{#each list key="text"}}` with several items having
        // the same text), each subsequent occurrence gets a position-
        // qualified key so they're rendered as distinct rows. Preserves
        // stable identity for the common (no-duplicates) case. Inline
        // fast-path: when the cached verdict matches `items` and reports
        // no dupes, the entire branch reduces to two ref-equal compares +
        // a boolean check (no method call).
        if (items !== undefined) {
          if (this._dupItemsRef !== items) {
            this.detectDupes(items, baseKeyOf);
          }
          if (this._dupHasDupes) {
            const firstIdx = this._dupFirstIdxMap.get(baseKey);
            if (firstIdx !== undefined && firstIdx < i) {
              return `${baseKey}:${i}`;
            }
          }
        }
        return baseKey;
      };
    }
  }
  renderInverse() {
    if (!this.inverseFn || this.inverseContent !== null) return;
    const self = this as unknown as ComponentLike;
    setParentContext(self);
    this.inverseContent = this.inverseFn(self as unknown as Component<any>);
    setParentContext(null);
    const parent = this.api.parent(this.bottomMarker)!;
    renderElement(
      this.api,
      self,
      parent,
      this.inverseContent,
      this.bottomMarker,
    );
  }
  destroyInverseSync() {
    if (this.inverseContent === null) return;
    const content = this.inverseContent;
    this.inverseContent = null;
    // Run destructors on the inverse content component (cleans up reactivity, etc.)
    // Use skipDom=true because we manually remove DOM nodes below.
    // The inverse content's RENDERED_NODES_PROPERTY can become stale/corrupted
    // in compat mode, so relying on destroyElementSync for DOM removal is unreliable.
    destroyElementSync(content as ComponentLike, true, this.api);
    // Manually remove all DOM nodes between topMarker and bottomMarker.
    // This is the definitive cleanup — any inverse content nodes live in this range.
    this.clearInverseNodes();
  }
  /**
   * Remove all DOM nodes between topMarker and bottomMarker.
   * Used by destroyInverseSync/Async to ensure inverse content is fully cleaned up
   * regardless of RENDERED_NODES_PROPERTY state.
   */
  protected clearInverseNodes() {
    const { topMarker, bottomMarker, api } = this;
    let node = topMarker.nextSibling;
    while (node && node !== bottomMarker) {
      const next = node.nextSibling;
      api.destroy(node);
      node = next;
    }
  }
  async destroyInverseAsync() {
    if (this.inverseContent === null) return;
    const content = this.inverseContent;
    this.inverseContent = null;
    // Run destructors with skipDom=true, then manually remove DOM nodes
    // (same approach as destroyInverseSync — see comment there)
    await destroyElement(content as ComponentLike, true, this.api);
    this.clearInverseNodes();
  }
  // @ts-expect-error non-string return type
  keyForItem(item: T, index: number, items?: T[]): string {
    if (IS_DEV_MODE) {
      throw new Error(`Key for item not implemented, ${JSON.stringify(item)}`);
    }
  }
  private getTargetNode(amountOfKeys: number) {
    if (amountOfKeys > 0) {
      return this.bottomMarker;
    } else {
      let fragment!: DocumentFragment;
      // list fragment marker
      const marker = IS_DEV_MODE
        ? this.api.comment('list fragment target marker')
        : this.api.comment();
      if (isRehydrationScheduled()) {
        fragment = this.api.parent(marker) as unknown as DocumentFragment;
        // TODO: figure out, likely error here, because we don't append fragment
      } else {
        fragment = this.api.fragment();
        this.api.insert(fragment, marker);
      }
      return marker;
    }
  }
  /**
   * Construct the row body content for `item`.
   *
   * When the compiler attached a static-block fast path (see
   * src/core/static-block.ts), the row DOM is produced via cloneNode + slot
   * binding and the binding destructors register against the SAME per-row
   * `bodyCtx` contract `_DOM` uses (`registerDestructorBatch`), so teardown
   * is identical to the compiled-callback path. SSR and rehydration take the
   * compiled-callback fallback — the block path builds fresh DOM and cannot
   * adopt server-rendered nodes.
   */
  protected buildRow(
    item: T,
    idx: number | MergedCell,
    bodyCtx: ComponentLike,
  ): GenericReturnType {
    const block = this.block;
    if (block !== null && !IN_SSR_ENV && !isRehydrationScheduled()) {
      const destructors: Destructors = [];
      const values = this.blockValues!(item, idx, bodyCtx);
      // Ember compat: the row's context, for a text slot whose value is no
      // text (static-block.ts).
      const row =
        WITH_EMBER_INTEGRATION && !EMBER_NATIVE
          ? block.create(this.api, values, destructors, bodyCtx)
          : block.create(this.api, values, destructors);
      if (destructors.length > 0) {
        registerDestructorBatch(bodyCtx, destructors);
      }
      return row;
    }
    if (EMBER_NATIVE) {
      return this.buildNativeRow(item, idx, bodyCtx);
    }
    return this.ItemComponent(item, idx, bodyCtx as unknown as Component<any>);
  }
  /**
   * EMBER_NATIVE row body. The Ember native build keeps Glimmer's template
   * whitespace, so a row is typically `\n  <tr>…</tr>\n`; the compiler emits
   * such a body — static text around ONE stable node — unwrapped, as a plain
   * `[text, node, text]` array, instead of a per-row UnstableChildWrapper
   * component (`hasStableChildAmidStaticText` in the compiler's control
   * serializer). Without a wrapper, the row's ctx stands in for it:
   *   - it is the active parent context while the body builds, so the nested
   *     blocks the body creates (`{{#if}}` / `{{#each}}`, which attach to the
   *     active parent) belong to the row and are torn down with it
   *     (`destroyRowCtx`, `teardownAllRowCtxs`) — not to the list, which
   *     outlives the row;
   *   - the static strings become Text nodes the row owns (keyMap), so moves
   *     and removal see real nodes. An array row is inserted without
   *     registering its nodes on the list (`renderElement`'s skipRegistration),
   *     like a wrapped row's nodes, which live on the wrapper.
   */
  private buildNativeRow(
    item: T,
    idx: number | MergedCell,
    bodyCtx: ComponentLike,
  ): GenericReturnType {
    pushParentContext(bodyCtx);
    let row: GenericReturnType;
    try {
      row = this.ItemComponent(item, idx, bodyCtx as unknown as Component<any>);
    } finally {
      popParentContext();
    }
    if (isArray(row)) {
      const api = this.api;
      for (let i = 0; i < row.length; i++) {
        const part: unknown = row[i];
        if (typeof part === 'string') row[i] = api.text(part);
      }
    }
    return row;
  }

  // Construct a NEW row for `key`/`item` at `index`, register its maps + marker,
  // and (when appending) insert + render it before `targetNode`. Extracted from
  // updateItems' new-row branch so the incremental append fast-path shares one
  // source of truth. Returns the row (or null/undefined when ItemComponent
  // produced no output).
  private _buildAndInsertRow(
    item: T,
    index: number,
    key: string,
    targetNode: Node,
    isAppendOnly: boolean,
  ): void {
    const { keyMap, indexMap, itemMarkers, markerSet, api } = this;
    const self = this as unknown as ComponentLike;
    let marker = itemMarkers.get(key);
    if (!marker) {
      marker = IS_DEV_MODE
        ? api.comment(`list item ${String(key)}`)
        : api.comment();
      itemMarkers.set(key, marker);
      markerSet.add(marker);
      // Reuse the hook hoisted by updateItems (this method is only called from
      // updateItems, after `_registerMarkerHook` is set). Fall back to a direct
      // read if invoked out of band.
      const _reg = this._registerMarkerHook ?? HOST_HOOKS.registerListMarker;
      if (_reg) _reg(marker);
    }
    let idx: number | MergedCell = index;
    // A positional row's index is its fixed position (see the same branch in
    // updateItems).
    const fixedIndex = fixedRowIndex(this, index);
    if (fixedIndex !== null) {
      idx = fixedIndex;
      if (!this.indexFormulaMap) this.indexFormulaMap = new Map();
      this.indexFormulaMap.set(key, fixedIndex);
    } else if (this.hasIndex) {
      const indexFormula = formula(
        () => {
          if (isPrimitive(item) && !this.primitiveByValue) {
            return index;
          }
          // The tag holds the RAW iterable (a Set / forEach-able / Symbol.iterator
          // object as well as an array): locate the item in its normalized rows.
          const rawValues = this.tag.value as unknown;
          const values = (
            Array.isArray(rawValues) ? rawValues : normalizeIterableValue<T>(rawValues)
          ) as T[];
          const itemIndex = values.indexOf(item);
          if (itemIndex === -1) {
            const keyIndex = values.findIndex((value: T, i) => {
              return this.keyForItem(value, i, values) === key;
            });
            // A source that yields new item objects on every iteration (a
            // Map's `[key, value]` entries) has neither the item nor its key
            // in this read: the index is the row's position in the list.
            return keyIndex === -1 ? (this.indexMap.get(key) ?? index) : keyIndex;
          }
          const firstKey = this.keyForItem(item, itemIndex, values);
          if (firstKey === key) return itemIndex;
          for (let j = itemIndex + 1; j < values.length; j++) {
            if (
              values[j] === item &&
              this.keyForItem(values[j], j, values) === key
            ) {
              return j;
            }
          }
          return itemIndex;
        },
        IS_DEV_MODE ? `each.index[${index}]` : undefined,
      );
      idx = indexFormula;
      if (!this.indexFormulaMap) this.indexFormulaMap = new Map();
      this.indexFormulaMap.set(key, indexFormula);
    }

    // Per-row destructor-owner ctx. Owns the row body's direct element binding
    // opcodes so they unsubscribe on teardown.
    const bodyCtx = this.rowBodyCtx(key);
    const row = this.buildRow(
      this.itemRefs === null ? item : (rowRef!(this.itemRefs, key, item) as T),
      idx,
      bodyCtx,
    );

    keyMap.set(key, row);
    indexMap.set(key, index);
    // Track the source object currently bound to this key so a later keyed
    // REUSE with a ref-swapped object can re-bind the row's block-param in place
    // (see the reuse branch below).
    if (!this.boundItemMap) this.boundItemMap = new Map();
    this.boundItemMap.set(key, item);
    if (isAppendOnly) {
      const parent = api.parent(targetNode)!;
      api.insert(parent, marker, targetNode);
      if (row !== undefined && row !== null) {
        renderElement(api, self, parent, row, targetNode, EMBER_NATIVE && isArray(row));
      }
    } else {
      this._moveSet.add(key);
      this._freshMoveKeys.add(key);
    }
  }

  updateItems(items: T[], amountOfKeys: number, removedCount: number) {
    try {
      this.applyItems(items, amountOfKeys, removedCount);
    } finally {
      // The kept rows' references follow the items `rebindReusedRow` bound the
      // rows to — also when building a row threw: the rows are bound to those
      // items now (`boundItemMap`), and a reference left behind would show the
      // old item, and its queued write would land in a later update.
      if (this.itemRefs !== null) rowsFlush!(this.itemRefs);
    }
  }

  private applyItems(items: T[], amountOfKeys: number, removedCount: number) {
    const {
      indexMap,
      keyMap,
      bottomMarker,
      keyForItem,
      isFirstRender,
      api,
      itemMarkers,
      markerSet,
      _existKeys: existKeys,
      _existNewIdx: existNewIdx,
      _existOldIdx: existOldIdx,
      _lisResult: lisResult,
      _itemKeys: itemKeys,
      _moveSet: moveSet,
      _freshMoveKeys: freshMoveKeys,
    } = this;
    // Hoist the per-marker consumer-registry lookup: the hook is installed
    // once, so reading it once per updateItems (instead of once per new
    // marker) removes a lookup per row on the create/append path. Stashed on
    // the instance so `_buildAndInsertRow` (the append fast-path) reuses it.
    this._registerMarkerHook = HOST_HOOKS.registerListMarker;
    const _registerMarker = this._registerMarkerHook;
    existKeys.length = 0;
    existNewIdx.length = 0;
    existOldIdx.length = 0;
    itemKeys.length = items.length;
    moveSet.clear();
    freshMoveKeys.clear();

    const amountOfExistingKeys = amountOfKeys - removedCount;

    const self = this as unknown as ComponentLike;

    // Incremental append-only fast path. When syncList determined the incoming
    // items are a strict append-only superset (existing prefix unchanged + in
    // order) and nothing was removed, the existing rows
    // `[0, amountOfExistingKeys)` need no diff / LIS / move work: they are
    // provably stable and in order. We only construct + append the new tail
    // rows `[amountOfExistingKeys, items.length)`. O(added) instead of
    // O(items.length). Keyed correctness preserved: keyMap/indexMap/itemMarkers
    // for the prefix are untouched, and each new tail row is appended in order
    // before bottomMarker.
    //
    // Safety: the verdict only checked the prefix; a tail item could still
    // collide with an existing key (a duplicate object reference). If any tail
    // key already exists in keyMap, abort the fast path and fall through to the
    // general diff loop (which handles duplicates correctly).
    if (
      this._appendOnlyVerdict &&
      removedCount === 0 &&
      amountOfExistingKeys > 0 &&
      items.length > amountOfExistingKeys &&
      !isFirstRender
    ) {
      // Pre-fill itemKeys for the unchanged prefix (the move phase / index
      // formulas read itemKeys; the prefix keys equal their existing keys).
      let collision = false;
      for (let index = 0; index < amountOfExistingKeys; index++) {
        itemKeys[index] = keyForItem(items[index], index, items);
      }
      // Validate the tail keys are all NEW before mutating anything.
      for (let index = amountOfExistingKeys; index < items.length; index++) {
        const key = keyForItem(items[index], index, items);
        itemKeys[index] = key;
        if (keyMap.has(key)) {
          collision = true;
          break;
        }
      }
      if (!collision) {
        // Append target: bottomMarker (rows go just before it, in order).
        const appendTarget = this.getTargetNode(0);
        setParentContext(self);
        // The prefix rows are kept by key; one whose object was replaced (same
        // key, new object) is re-bound to it, as in the general diff below.
        for (let index = 0; index < amountOfExistingKeys; index++) {
          this.rebindReusedRow(itemKeys[index], items[index]);
        }
        for (let index = amountOfExistingKeys; index < items.length; index++) {
          const item = items[index];
          const key = itemKeys[index];
          this._buildAndInsertRow(item, index, key, appendTarget, true);
        }
        setParentContext(null);
        // Flush the batched append fragment into the live DOM before
        // bottomMarker (mirrors the general path's fragment-insert below).
        if (appendTarget !== bottomMarker) {
          const parent = api.parent(appendTarget)!;
          const trueParent = api.parent(bottomMarker)!;
          if (!IN_SSR_ENV) {
            if (parent) {
              api.destroy(appendTarget);
            }
          }
          if (parent && trueParent !== parent) {
            api.insert(trueParent, parent, bottomMarker);
          }
        }
        if (isFirstRender) {
          this.isFirstRender = false;
        }
        return;
      }
      // collision: fall through to the general path (state below re-derives
      // everything from scratch; itemKeys is overwritten by the main loop).
    }

    let targetNode = items.length
      ? this.getTargetNode(amountOfExistingKeys)
      : bottomMarker;
    let seenKeys = 0;
    let isAppendOnly = isFirstRender;
    setParentContext(self);
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (seenKeys === amountOfExistingKeys) {
        isAppendOnly = true;
        if (targetNode === bottomMarker) {
          // optimization for appending items case
          targetNode = this.getTargetNode(0);
        }
      }

      const key = keyForItem(item, index, items);
      itemKeys[index] = key;
      if (!keyMap.has(key)) {
        let marker = itemMarkers.get(key);
        if (!marker) {
          marker = IS_DEV_MODE
            ? api.comment(`list item ${String(key)}`)
            : api.comment();
          itemMarkers.set(key, marker);
          markerSet.add(marker);
          // Register per-item marker with the consumer registry (no-op when no
          // consumer hook is installed). The hook was hoisted to
          // `_registerMarker` at the top of updateItems (install-once-stable).
          if (_registerMarker) _registerMarker(marker);
        }
        // Provide a reactive `index` cell only when the compiled body
        // actually reads `index.value` (compiler sets `hasIndex` for that
        // case). Templates that bind `as |item|` only — including the
        // Krausest benchmark — skip the per-row MergedCell allocation +
        // closure capture and pass the raw integer instead. Templates that
        // do read the index get a formula that re-locates `item` in the
        // current tag value (handling duplicates by matching on key) so
        // reordering — e.g. `insertAt(1, ...)` shifting subsequent items
        // down — causes every existing row's index cell to recompute on
        // the next render pass.
        let idx: number | MergedCell = index;
        // Positional key: the index IS the row's fixed position (its key), not
        // the bound item's current position — the row never moves and its item
        // is rebound in place, so a const formula keeps `index.value` equal to
        // the build position across reorders (the item reference runtime's
        // `index`).
        const fixedIndex = fixedRowIndex(this, index);
        if (fixedIndex !== null) {
          idx = fixedIndex;
          if (!this.indexFormulaMap) this.indexFormulaMap = new Map();
          this.indexFormulaMap.set(key, fixedIndex);
        } else if (this.hasIndex) {
          const indexFormula = formula(
            () => {
              if (isPrimitive(item) && !this.primitiveByValue) {
                return index;
              }
              // The tag holds the RAW iterable (a Set / forEach-able / Symbol.iterator
              // object as well as an array): locate the item in its normalized rows.
              const rawValues = this.tag.value as unknown;
              const values = (
                Array.isArray(rawValues) ? rawValues : normalizeIterableValue<T>(rawValues)
              ) as T[];
              const itemIndex = values.indexOf(item);
              if (itemIndex === -1) {
                const keyIndex = values.findIndex((value: T, i) => {
                  return keyForItem(value, i, values) === key;
                });
                // A source that yields new item objects on every iteration
                // (a Map's `[key, value]` entries) has neither the item nor
                // its key in this read: the index is the row's position in
                // the list.
                return keyIndex === -1 ? (indexMap.get(key) ?? index) : keyIndex;
              }
              // For the common (non-duplicate) case, indexOf is correct. When
              // the item appears multiple times in `values`, compute the key
              // at each occurrence and return the one that matches.
              const firstKey = keyForItem(item, itemIndex, values);
              if (firstKey === key) return itemIndex;
              for (let j = itemIndex + 1; j < values.length; j++) {
                if (
                  values[j] === item &&
                  keyForItem(values[j], j, values) === key
                ) {
                  return j;
                }
              }
              return itemIndex;
            },
            IS_DEV_MODE ? `each.index[${index}]` : undefined,
          );
          idx = indexFormula;
          // Track formula for cleanup when item is destroyed
          if (!this.indexFormulaMap) this.indexFormulaMap = new Map();
          this.indexFormulaMap.set(key, indexFormula);
        }

        // Per-row destructor-owner ctx. Owns the row body's direct element
        // binding opcodes so they unsubscribe on teardown.
        const bodyCtx = this.rowBodyCtx(key);
        const row = this.buildRow(
          this.itemRefs === null ? item : (rowRef!(this.itemRefs, key, item) as T),
          idx,
          bodyCtx,
        );

        keyMap.set(key, row);
        indexMap.set(key, index);
        // Track the source object currently bound to this key so a later keyed
        // REUSE with a ref-swapped object can re-bind the row's block-param in
        // place (see the reuse branch below).
        if (!this.boundItemMap) this.boundItemMap = new Map();
        this.boundItemMap.set(key, item);
        if (isAppendOnly) {
          // TODO: in ssr parentNode may not exist
          const parent = api.parent(targetNode)!;
          api.insert(parent, marker, targetNode);
          // Skip renderElement when ItemComponent produced no output.
          // This can happen during destroy cascades when the item's
          // body expression evaluates against a torn-down context
          // (e.g., primitive-key rows where every shift invalidates
          // every key and triggers a mid-sync teardown).
          if (row !== undefined && row !== null) {
            renderElement(api, self, parent, row, targetNode, EMBER_NATIVE && isArray(row));
          }
        } else {
          moveSet.add(key);
          freshMoveKeys.add(key);
        }
      } else {
        seenKeys++;
        const oldIndex = indexMap.get(key)!;
        existKeys.push(key);
        existNewIdx.push(index);
        existOldIdx.push(oldIndex);
        if (oldIndex !== index) {
          indexMap.set(key, index);
        }
        this.rebindReusedRow(key, item);
      }
    }

    // Use LIS on existing items' old indices (in new-list order) to find
    // the largest subset already in correct relative order.  Only items
    // outside the LIS need actual DOM relocation.
    if (existKeys.length > 1) {
      const stable = longestIncreasingSubsequence(existOldIdx, lisResult);
      for (let i = 0; i < existKeys.length; i++) {
        if (!stable.has(i)) {
          moveSet.add(existKeys[i]);
        }
      }
    } else if (existKeys.length === 1 && existOldIdx[0] !== existNewIdx[0]) {
      moveSet.add(existKeys[0]);
    }

    setParentContext(null);

    // Insert batched append-only fragment into main DOM before the move phase,
    // so that all item markers are reachable in the live DOM tree.
    if (targetNode !== bottomMarker) {
      const parent = api.parent(targetNode)!;
      const trueParent = api.parent(bottomMarker)!;
      // parent may not exist in rehydration
      if (!IN_SSR_ENV) {
        if (parent) {
          api.destroy(targetNode);
        }
      }
      if (parent && trueParent !== parent) {
        api.insert(trueParent, parent, bottomMarker);
      }
    }

    // Move phase: iterate right-to-left through the new item list,
    // maintaining a running anchor.  Stable (LIS) items just update the
    // anchor; moved/new items are inserted before it.
    //
    // Duplicate-key handling: when the same item reference appears more
    // than once in the list (e.g. @identity key on a list containing the
    // same object ref multiple times) we only have ONE rendered DOM
    // subtree for that key. We must move it at most once per sync pass —
    // otherwise the second "move" tries to relocate the marker to itself
    // (or past an anchor that IS the marker), which throws in the browser
    // and corrupts the tree. The rightmost occurrence wins (first visited
    // in right-to-left order); subsequent duplicates are treated as
    // stable and simply update the anchor.
    //
    // The `processedKeys` dedupe set is only populated when the items
    // array actually contains duplicates (the firstIdxMap built during
    // the diff loop above tells us). The common path skips the per-row
    // Set.has check entirely.
    if (moveSet.size > 0) {
      const moveParent = api.parent(bottomMarker)!;
      let anchor: Node = bottomMarker;
      // The diff loop above will have called keyForItem(items[i], i, items)
      // for every i, so dedup detection has run for `items` and the cached
      // verdict on `_dupHasDupes` is authoritative for THIS items[].
      const hasDupes = this._dupItemsRef === items && this._dupHasDupes;
      const processedKeys = this._processedKeys;
      if (hasDupes) processedKeys.clear();
      for (let idx = items.length - 1; idx >= 0; idx--) {
        const key = itemKeys[idx];
        const alreadyProcessed = hasDupes && processedKeys.has(key);
        if (!moveSet.has(key) || alreadyProcessed) {
          // Stable item (LIS or already-appended, or a duplicate whose
          // single DOM subtree was already handled). Use its marker as
          // the running anchor.
          const marker = itemMarkers.get(key);
          if (marker) anchor = marker;
          continue;
        }
        if (hasDupes) processedKeys.add(key);
        const marker = itemMarkers.get(key);
        if (!marker) continue;

        if (freshMoveKeys.has(key)) {
          const row = keyMap.get(key);
          api.insert(moveParent, marker, anchor);
          // Skip renderElement if ItemComponent produced no output.
          if (row !== undefined && row !== null) {
            renderElement(api, self, moveParent, row, anchor, EMBER_NATIVE && isArray(row));
          }
        } else {
          this.relocateItem(marker, anchor, moveParent);
        }
        anchor = marker;
      }
    }
    if (isFirstRender) {
      this.isFirstRender = false;
    }
  }
}

/**
 * The Text nodes of `parent` that sit OUTSIDE a list's markers, as
 * `[before topMarker, after bottomMarker]`, or `null` when any other node (an
 * element, a comment — e.g. another block's anchor) lives there, or the markers
 * are not both children of `parent`.
 *
 * A list's bulk clear (`clearChildren(parent)`) is only correct when nothing
 * but the list lives in `parent`. Static text around the list is the exception
 * worth keeping: Glimmer keeps template whitespace (the Ember native build does
 * too), so `<tbody>\n  {{#each}}…{{/each}}\n</tbody>` puts a Text node on each
 * side of the markers. Those nodes can be put back after the clear — the same
 * node objects, so a bound text node keeps its binding.
 */
function textOutsideMarkers(
  parent: Node,
  topMarker: Node,
  bottomMarker: Node,
): [Node[], Node[]] | null {
  const before: Node[] = [];
  for (let node = parent.firstChild; node !== topMarker; node = node.nextSibling) {
    if (node === null || node.nodeType !== 3 /* TEXT_NODE */) return null;
    before.push(node);
  }
  const after: Node[] = [];
  for (let node = bottomMarker.nextSibling; node !== null; node = node.nextSibling) {
    if (node.nodeType !== 3 /* TEXT_NODE */) return null;
    after.push(node);
  }
  return [before, after];
}

export class SyncListComponent<
  T extends { id: number },
> extends BasicListComponent<T> {
  // Re-entry guard: true while syncList is actively running on this instance.
  // Prevents destructor-triggered syncList([]) from re-entering during item
  // removal cascades (e.g., when @identity keys include index and every key
  // changes after a shiftObject on a primitive-item array). Without this,
  // a child destroy cascade can call back into a destructor that runs
  // `this.syncList([])` mid-update, corrupting keyMap/indexMap state and
  // causing the outer updateItems to throw and skip re-rendering new items.
  private _syncInProgress = false;
  constructor(
    params: ListComponentArgs<T>,
    outlet: RenderTarget,
    topMarker: Comment,
  ) {
    super(params, outlet, topMarker);
    // Register destructors on `this` (the list instance) rather than
    // `params.ctx`. The list instance is added to the destruction tree
    // as a child of the parent context via addToTree in the base
    // constructor, so it gets destroyed when the parent tears down.
    //
    // Registering on `params.ctx` breaks nested lists: a nested
    // {{#each}} inside a parent {{#each}}'s item body captures the
    // top-level test component as params.ctx (because that's what
    // GXT emits for the compiled fn). When the parent each removes an
    // item, its DOM is torn down, but because the inner list's
    // destructors were attached to the top-level component (not the
    // item), the inner list's opcode on its tag cell is NEVER removed.
    // Later, when the cell value changes, the orphaned opcode fires and
    // creates new item components (triggering their init hooks), even
    // though the inner list's DOM has been reparented/removed.
    //
    // Attaching the destructors to `this` (the list instance, which
    // sits under the parent item in the TREE/CHILD map) means the
    // inner list's opcode is correctly cleaned up when its parent
    // item is destroyed, matching Ember's expected teardown order.
    registerDestructor(
      this,
      () => {
        // If syncList is already running (destructor cascade fired during an
        // active sync), skip — the in-progress sync will tear items down
        // according to the new value; running another syncList([]) here
        // would corrupt keyMap state and throw inside updateItems.
        if (this._syncInProgress) return;
        this.inverseFn = null;
        this.destroyInverseSync();
        this.syncList([]);
      },
      opcodeFor(this.tag, (value) => {
        if (isDestructionStarted(this)) return;
        // Same re-entry guard: if an outer syncList on this instance is
        // active, drop this opcode invocation. The outer call already sees
        // the current tag value.
        if (this._syncInProgress) return;
        this.syncList(normalizeIterableValue<T>(value));
      }),
    );
    this.listBound();
  }
  fastCleanup() {
    const { keyMap, bottomMarker, topMarker, indexMap, indexFormulaMap, api } =
      this;
    const parent = api.parent(bottomMarker);
    // The bulk path needs the list to own its parent: the markers are its
    // first and last children, or only Text nodes sit outside them (put back
    // after the clear, see `textOutsideMarkers`).
    const outerText =
      parent &&
      (parent.firstChild !== topMarker || parent.lastChild !== bottomMarker)
        ? textOutsideMarkers(parent, topMarker, bottomMarker)
        : null;
    if (
      parent &&
      (outerText !== null ||
        (parent.firstChild === topMarker && parent.lastChild === bottomMarker))
    ) {
      // Detach CHILD so item destructors skip parent-sibling deletes.
      this.detachTreeChildren();
      // First-error-wins across the entire teardown: one throwing row
      // destructor must not leak the remaining rows / rowCtxs / index formulas.
      // Complete everything, clear the maps, re-throw the first error after.
      let firstError: unknown = undefined;
      // Tear down each row's per-row destructor-owner ctx BEFORE the bulk DOM
      // clear, so the row body's `class`/attr/text/event/modifier opcodes — and
      // any host `onRowContextCreated` pre-destroy hook — fire while the row DOM
      // is still CONNECTED, matching the per-row `destroyItem`→`destroyRowCtx`
      // ordering (the per-row path already fires rowCtx destructors before
      // removing the row node). `teardownAllRowCtxs` uses non-cascading
      // `destroySync` and never calls `.remove()` itself, so this reorder does
      // NOT reintroduce the O(N^2) below; it leaves every row's DOM in place for
      // the single bulk `clearChildren`. Without per-row ctxs this is a no-op.
      try {
        this.teardownAllRowCtxs();
      } catch (e) {
        if (firstError === undefined) firstError = e;
      }
      // O(n^2) FIX: bulk-clear the parent's DOM (innerHTML='' is O(1)) BEFORE
      // running the per-row CONTENT destructors below. The guard above proves
      // this list owns the entire parent (only static text sits outside its
      // markers, and is put back), so a bulk clear is safe and removes every
      // row in one reflow. The per-row `destroyElementSync(value, skipDom=true)`
      // cascade below still runs the
      // reactive cleanup (registered destructors, cell/formula `.destroy()`),
      // but each row's top node is a raw <tr>/element passed to
      // `api.destroy(node)` -> `node.remove()`. When the parent still held all
      // N siblings, every individual `.remove()` was an O(N) live-childlist
      // splice + layout invalidation, making a full keyed-each clear O(N^2)
      // (measured: 1k=32ms, 10k=2980ms ~ 93x for 10x rows). With the parent
      // already emptied, those `.remove()` calls see `parentNode === null` and
      // are O(1) no-ops, collapsing teardown to linear.
      this.api.clearChildren(parent);
      if (outerText !== null) {
        for (const node of outerText[0]) this.api.insert(parent, node);
      }
      this.api.insert(parent, topMarker);
      this.api.insert(parent, bottomMarker);
      if (outerText !== null) {
        for (const node of outerText[1]) this.api.insert(parent, node);
      }
      for (const value of keyMap.values()) {
        try {
          destroyElementSync(value as ComponentLike, true, this.api);
        } catch (e) {
          if (firstError === undefined) firstError = e;
        }
      }
      // Clean up all reactive index formulas
      if (indexFormulaMap) {
        for (const formula of indexFormulaMap.values()) {
          try {
            formula.destroy();
          } catch (e) {
            if (firstError === undefined) firstError = e;
          }
        }
        indexFormulaMap.clear();
      }
      keyMap.clear();
      indexMap.clear();
      forgetRowItems(this);
      this.itemMarkers.clear();
      this.markerSet.clear();
      if (firstError !== undefined) reportDestructionError(firstError);
      return true;
    } else {
      return false;
    }
  }
  syncList(items: T[]) {
    // Defensive normalization: while the opcode handler already normalizes
    // incoming cell values, syncList may be invoked through other paths
    // (legacy callers, internal teardown) — guarantee a real array.
    if (!Array.isArray(items)) {
      items = normalizeIterableValue<T>(items);
    }
    // Re-entry guard: during an item-destroy cascade, Ember's KVO/backtracking
    // layer can synchronously fire a destructor that re-invokes syncList on
    // this same instance. A nested call observes half-destroyed keyMap state
    // and corrupts it. Skip nested calls — the outer one is already applying
    // `items`, which is either the final desired state or `[]` (teardown).
    if (this._syncInProgress) return;
    // Opt-in row recycling bypasses the keyed diff entirely. The dispatch
    // hook is installed by $_eachRecycled (list-recycle.ts); the re-entry
    // guard lives inside the impl, shared with the async subclass.
    if (this.recycleImpl !== undefined) {
      this.recycleImpl(this, items);
      return;
    }
    // Frame mode (static-block v2): the entire keyed sync runs over Frame
    // records (list-frames.ts). Fully synchronous — frame rows carry no
    // modifiers/components, so no destructor cascade can re-enter.
    if (this.frameMode) {
      this._syncInProgress = true;
      this._dupItemsRef = null;
      try {
        if (items.length > 0 && this.inverseContent !== null) {
          this.destroyInverseSync();
        }
        syncFrames(this, items);
        if (items.length === 0 && this.inverseFn) {
          this.renderInverse();
        }
      } finally {
        this._syncInProgress = false;
      }
      return;
    }
    this._syncInProgress = true;
    // Invalidate the duplicate-key detection cache for this sync pass — a
    // mutated-in-place array would otherwise carry stale verdict forward.
    this._dupItemsRef = null;
    try {
      const { keyMap, keyForItem } = this;
      // Stale-key eviction (explicit-key lists only). A row's keyed property can
      // be mutated through its per-item cell (`$__cellFor`) WITHOUT re-syncing the
      // list, leaving its keyMap entry under the now-stale key. A later full
      // replace with a fresh object carrying the ORIGINAL key value would then hit
      // the keyed reuse branch and serve the stale row (duplicate-key collapse /
      // re-used-variable bleed). Evict any entry whose bound item's CURRENT key
      // drifted so the diff below builds a fresh row for the new object. Simple
      // keys only — nested `a.b` keys can't be re-derived cheaply here and don't
      // exhibit the bug (their sources aren't `$__cellFor`-tapped block params).
      if (
        this.key !== '@identity' &&
        // `@index` (positional) and `@each-in` (the entry's row key) are not
        // property-name keys: a row's bound item has no `item['@index']`, so
        // this property-drift eviction must not run (it would read
        // `undefined`, see it differ from the row's key, and wrongly destroy
        // every kept row).
        !hasItemRefs(this.key) &&
        !this.key.includes('.') &&
        this.boundItemMap !== null &&
        this.boundItemMap.size > 0
      ) {
        for (const [k, boundItem] of Array.from(this.boundItemMap)) {
          if (boundItem !== null && typeof boundItem === 'object') {
            const currentKey = String(
              (boundItem as Record<string, unknown>)[this.key],
            );
            const baseKey = String(k).replace(/:\d+$/, '');
            if (currentKey !== baseKey) {
              const staleRow = keyMap.get(k);
              if (staleRow !== undefined) this.destroyItem(staleRow, k);
            }
          }
        }
      }

      if (items.length > 0 && this.inverseContent !== null) {
        this.destroyInverseSync();
      }

      if (items.length === 0 && !this.isFirstRender) {
        // A list without rows has nothing to clean up, and the bulk clear
        // would take the `{{else}}` block it shows with it (the block is the
        // content of the parent then, and is not rendered again).
        if (keyMap.size === 0) {
          if (this.inverseFn) this.renderInverse();
          return;
        }
        if (this.fastCleanup()) {
          if (this.inverseFn) this.renderInverse();
          return;
        }
      }
      let amountOfKeys = keyMap.size;
      let removedCount = 0;

      // When the new items are a strict append-only superset of the current
      // rows, the removal/diff block below is skipped and updateItems can take
      // the O(added) incremental path. Compute the verdict once and record it
      // for updateItems (reset to false otherwise).
      const appendOnly =
        amountOfKeys > 0 &&
        this.isAppendOnlySuperset(items, amountOfKeys, keyForItem);
      this._appendOnlyVerdict = appendOnly;

      if (amountOfKeys > 0 && !appendOnly) {
        const updatingKeys = this.keysForItems(items, keyForItem);
        const keysToRemove = this._keysToRemove;
        const rowsToRemove = this._rowsToRemove;
        keysToRemove.length = 0;
        rowsToRemove.length = 0;

        for (const [key, row] of keyMap.entries()) {
          if (updatingKeys.has(key)) {
            continue;
          }
          keysToRemove.push(key);
          rowsToRemove.push(row);
        }
        if (keysToRemove.length) {
          // Only take the bulk `fastCleanup` path when the list is going fully
          // empty (`items.length === 0`). On a REF-SWAP to a disjoint non-empty
          // set (`set(this,'items', newArr)` where every old key is gone but new
          // keys arrive), every old key is in `keysToRemove` so
          // `keysToRemove.length === amountOfKeys`, but we still need to render
          // the new rows immediately afterwards. `fastCleanup` runs
          // `clearChildren(parent)` AND a `destroyElementSync(row, skipDom)`
          // cascade that — for Ember each-body rows — reaches the LIST's own
          // destructor, deleting the list from TREE. `updateItems` then resolves
          // `getParentContext()` to `undefined` and the new-row construction
          // throws ("reading 'Symbol()'" inside addToTree/provideContext),
          // leaving the list empty. Restricting the bulk path to the
          // going-empty case keeps that optimization for the common clear/teardown
          // while routing the disjoint ref-swap through per-row `destroyItem`
          // (which has the COMPONENT_ID safeToCascade guard and does NOT tear
          // down the list itself), so the list stays in TREE and new rows render.
          if (keysToRemove.length === amountOfKeys && items.length === 0) {
            if (this.fastCleanup()) {
              amountOfKeys = 0;
              keysToRemove.length = 0;
            } else {
              // fastCleanup failed but removing all items — detach CHILD
              // to skip parent-sibling delete work in each item's destructor.
              this.detachTreeChildren();
            }
          }
          removedCount = keysToRemove.length;
          for (let i = 0; i < keysToRemove.length; i++) {
            this.destroyItem(rowsToRemove[i], keysToRemove[i]);
          }
        }
        // Release references to destroyed rows
        rowsToRemove.length = 0;
      }
      this.updateItems(items, amountOfKeys, removedCount);

      if (items.length === 0 && this.inverseFn) {
        this.renderInverse();
      }
    } finally {
      this._syncInProgress = false;
    }
  }
  destroyItem(row: GenericReturnType, key: string) {
    const { keyMap, indexMap, indexFormulaMap } = this;
    keyMap.delete(key);
    indexMap.delete(key);
    forgetRowItems(this, key);
    // Tear down this row's per-row destructor-owner ctx so its element binding
    // opcodes UNSUBSCRIBE from shared cells.
    this.destroyRowCtx(key);
    // Clean up reactive index formula if it exists
    if (indexFormulaMap) {
      const formula = indexFormulaMap.get(key);
      if (formula) {
        formula.destroy();
        indexFormulaMap.delete(key);
      }
    }
    // Defensive tree-scoping: under some compat-mode wrappers a row object
    // can point at a shared/root-level ComponentLike (COMPONENT_ID_PROPERTY=1)
    // whose CHILD set is the tree-root's own children. Passing that row to
    // destroyElementSync would cascade through every sibling subtree (other
    // #each regions, layouts, etc.) and wipe anchors mid-sync.
    //
    // Only walk the CHILD tree when `row` is registered as OUR direct child
    // (PARENT[rowId] === listId). Otherwise restrict destruction to the row's
    // own rendered nodes without traversing CHILD — the real subtree owner
    // will tear itself down when its scope ends.
    const rowIsArray = Array.isArray(row);
    let safeToCascade = rowIsArray;
    if (!safeToCascade) {
      const rowAny = row as unknown as { [COMPONENT_ID_PROPERTY]?: number };
      if (rowAny !== null && typeof rowAny === 'object') {
        const rowId = rowAny[COMPONENT_ID_PROPERTY];
        if (
          rowId === undefined ||
          PARENT.get(rowId) === this[COMPONENT_ID_PROPERTY]
        ) {
          safeToCascade = true;
        }
      } else {
        // primitive/null row — pass through (destroyElementSync handles it)
        safeToCascade = true;
      }
    }
    if (EMBER_NATIVE && rowIsArray) {
      // An unwrapped native row (`buildNativeRow`): its components and nested
      // blocks are tree children of its rowCtx, already destroyed — with their
      // DOM — by `destroyRowCtx` above. What is left is the row's own nodes.
      const parts = row as Array<ComponentLike | Node>;
      for (let i = 0; i < parts.length; i++) {
        if (!isDestructionStarted(parts[i] as object)) {
          destroyElementSync(parts[i], false, this.api);
        }
      }
    } else if (safeToCascade) {
      destroyElementSync(row as ComponentLike, false, this.api);
    } else {
      // Shared/root row — scope DOM cleanup to this row's rendered nodes only.
      const rendered = (row as any)?.[RENDERED_NODES_PROPERTY];
      if (Array.isArray(rendered)) {
        for (let i = 0; i < rendered.length; i++) {
          const node = rendered[i];
          if (node && typeof node === 'object' && 'nodeType' in node) {
            const n = node as Node;
            if (n.isConnected) {
              try {
                this.api.destroy(n);
              } catch {
                /* best-effort */
              }
            }
          }
        }
      }
    }
    this.removeMarker(key);
  }
}

export class AsyncListComponent<
  T extends { id: number },
> extends BasicListComponent<T> {
  destroyPromise: Promise<void[]> | null = null;
  constructor(
    params: ListComponentArgs<any>,
    outlet: RenderTarget,
    topMarker: Comment,
  ) {
    super(params, outlet, topMarker);
    // See SyncListComponent constructor for rationale: attach destructors
    // to `this` so a nested list's opcode is correctly unregistered when
    // its enclosing iteration is torn down.
    registerDestructor(
      this,
      () => {
        if (this.destroyPromise) {
          return this.destroyPromise;
        }
      },
      async () => {
        this.inverseFn = null;
        await this.destroyInverseAsync();
        await this.syncList([]);
      },
      opcodeFor(this.tag, async (value) => {
        if (isDestructionStarted(this)) return;
        await this.syncList(normalizeIterableValue<T>(value));
      }),
    );
    this.listBound();
  }
  async fastCleanup() {
    const { bottomMarker, topMarker, keyMap, indexMap, indexFormulaMap, api } =
      this;
    const parent = api.parent(bottomMarker);
    if (
      parent &&
      parent.lastChild === bottomMarker &&
      parent.firstChild === topMarker
    ) {
      // PR https://github.com/lifeart/glimmer-next/pull/212: when this list
      // is itself being torn down by a parent destruction cascade
      // (`isDestructionStarted(this) === true` while the LIST destructor is
      // running) the row destructors have ALREADY been invoked synchronously
      // by `runDestructorsInternal` when iterating LIST's CHILD set — and
      // `runDestructorsInternal` parks the per-row DOM removal behind the
      // row's pending modifier-destructor promises. Issuing
      // `clearChildren(parent)` here would short-circuit those promises and
      // wipe the row DOM before the async element destructors (e.g. fade-out
      // animations) finish. Bail out of the bulk-DOM path; the parent cascade
      // (and the per-row `destroyNodes(api, row[RENDERED_NODES_PROPERTY])`
      // queued behind each modifier promise) will reclaim the DOM at the
      // correct time. Regression: `Integration | InternalComponent | each >>
      // it wait for async element destructors before destroying`.
      const cascadeDestruction = isDestructionStarted(this);
      // Detach CHILD so item destructors skip parent-sibling deletes.
      this.detachTreeChildren();

      // Full-clear fast path. On a stand-alone full clear
      // (`!cascadeDestruction`) the DOM is reclaimed in ONE bulk
      // `clearChildren(parent)` (innerHTML='', O(1)). Awaiting a graph of
      // per-row destructor promises (one per row, each resolving its async
      // element/modifier destructors) BEFORE that bulk clear means the
      // Promise/microtask churn over N rows dominates (~50× at 10k rows) even
      // though the DOM removal itself is O(1) and `skipDom=true` (the
      // destructors don't touch DOM). So: clear the DOM IMMEDIATELY (sync),
      // then run the row destructors WITHOUT blocking the clear. The
      // destructors still RUN — they are just no longer on the critical path.
      // We collect them into `destroyPromise` so any caller that awaits
      // teardown (the list's own destructor returns `destroyPromise`) still
      // observes completion.
      //
      // The cascade-destruction branch (parent is tearing this list down) is
      // unchanged: it must NOT bulk-clear here (the parent cascade owns the
      // per-row DOM removal behind each modifier's pending promise — see PR
      // #212), and it still awaits so animated removals complete.
      if (!cascadeDestruction) {
        // Tear down the per-row destructor-owner ctxs FIRST — BEFORE the bulk DOM
        // clear — so the row body's `class`/attr/text/event/modifier opcodes AND
        // any host `onRowContextCreated` pre-destroy hook fire while the row DOM
        // is still CONNECTED, matching the per-row `destroyItem`→`destroyRowCtx`
        // ordering and the sync `fastCleanup`. This is a STANDALONE clear (the
        // list itself survives — not a parent cascade), so there is no
        // cascade-ordering hazard: the row CONTENT (the `<Row>` component /
        // `$_ucw` wrapper) is independently tracked in `keyMap` and torn down by
        // the `rows` fire-and-forget map below; the rowCtx's CHILD link to it is
        // detached here first. So a rowCtx teardown only needs to run rowCtx's
        // OWN destructors (the inline-element body's opcodes, if any) + reclaim
        // its tree maps. `destroySync` does exactly that synchronously and
        // touches NO DOM — for the common component-bodied row (no opcodes on
        // rowCtx) it runs only the `addToTree` cleanup closure, and for an
        // inline-element body it runs the opcodes too. Because it touches no DOM,
        // running it before `clearChildren` keeps the bulk clear O(1) and does
        // not reintroduce per-row `.remove()` churn. `releaseId` reclaims the id
        // (the closure can't — we pre-delete its TREE entry here).
        const rowCtxMap = this.rowCtxMap;
        if (rowCtxMap !== null && rowCtxMap.size > 0) {
          const childSet = CHILD.get(this[COMPONENT_ID_PROPERTY]);
          // First-error-wins: a throwing rowCtx destructor (only possible if a
          // host installed a re-throwing destruction-error reporter) must not
          // leak the remaining rowCtxs. The prior `destroyElement(rowCtx)` map
          // funnelled rejections into the fire-and-forget `Promise.all`, so it
          // never aborted the loop either; preserve that.
          let firstError: unknown = undefined;
          for (const rowCtx of rowCtxMap.values()) {
            const rowId = rowCtx[COMPONENT_ID_PROPERTY];
            CHILD.delete(rowId);
            TREE.delete(rowId);
            PARENT.delete(rowId);
            if (childSet !== undefined) childSet.delete(rowId);
            if (!isDestroyed(rowCtx as object)) {
              try {
                destroySync(rowCtx as object);
              } catch (e) {
                if (firstError === undefined) firstError = e;
              }
            }
            releaseId(rowId);
          }
          rowCtxMap.clear();
          if (firstError !== undefined) reportDestructionError(firstError);
        }
        // Bulk-remove the rendered rows between the markers (the row DOM the
        // destructors above just observed as connected) in ONE O(1) reflow.
        this.api.clearChildren(parent);
        this.api.insert(parent, topMarker);
        this.api.insert(parent, bottomMarker);
        // Snapshot the rows, then clear keyMap so the fire-and-forget
        // destructors operate on a stable set independent of further syncs.
        const rows: ComponentLike[] = [];
        for (const value of keyMap.values()) {
          rows.push(value as ComponentLike);
        }
        if (indexFormulaMap) {
          for (const formula of indexFormulaMap.values()) {
            formula.destroy();
          }
          indexFormulaMap.clear();
        }
        keyMap.clear();
        indexMap.clear();
        forgetRowItems(this);
        this.itemMarkers.clear();
        this.markerSet.clear();
        // Run ROW destructors fire-and-forget (DOM already gone → skipDom=true).
        // Skip rows already torn down by a concurrent parent cascade — a
        // fire-and-forget re-destroy is idempotent (the destroyable layer
        // early-returns) but trips the dev double-destroy detector with noisy
        // `console.error`s; the guard keeps the standalone teardown quiet. Rows
        // keep the async `destroyElement` path so any async ELEMENT/component
        // destructor still resolves through `destroyPromise`.
        const teardown: Promise<void[]> = Promise.all(
          rows
            .filter((row) => !isDestroyed(row as object))
            .map((row) => destroyElement(row, true, this.api)),
        );
        // Track so the list destructor (which returns destroyPromise) can
        // await full teardown if needed; don't block this clear on it.
        this.destroyPromise = teardown;
        teardown.then(() => {
          if (this.destroyPromise === teardown) {
            this.destroyPromise = null;
          }
        });
        return true;
      }

      // Cascade-destruction path: await per-row destructors so async element
      // destructors (e.g. fade-out) finish; the parent cascade reclaims DOM.
      // Skip rows already torn down by the in-flight parent cascade — the
      // re-destroy is idempotent but trips the dev double-destroy detector.
      const promises: Array<Promise<void>> = [];
      for (const value of keyMap.values()) {
        if (isDestroyed(value as object)) continue;
        promises.push(destroyElement(value as ComponentLike, true, this.api));
      }
      // Per-row destructor-owner ctxs. When the LIST itself is torn down, the
      // parent cascade also walks these (they are CHILD of the list);
      // destroyElement is idempotent so awaiting here is safe + ensures
      // they unsubscribe even on a standalone async clear. Skip already-destroyed
      // ones to keep the dev double-destroy detector quiet.
      const rowCtxMap = this.rowCtxMap;
      if (rowCtxMap !== null && rowCtxMap.size > 0) {
        const childSet = CHILD.get(this[COMPONENT_ID_PROPERTY]);
        for (const rowCtx of rowCtxMap.values()) {
          const rowId = rowCtx[COMPONENT_ID_PROPERTY];
          // A row ctx the cascade destroyed is out of the tree, and its id may
          // be another node's by now: only one destroyed here is detached.
          if (!isDestroyed(rowCtx as object)) {
            promises.push(
              destroyElement(rowCtx as unknown as ComponentLike, true, this.api),
            );
            CHILD.delete(rowId);
            TREE.delete(rowId);
            PARENT.delete(rowId);
            if (childSet !== undefined) childSet.delete(rowId);
          }
        }
        rowCtxMap.clear();
      }
      await Promise.all(promises);
      promises.length = 0;
      // Clean up all reactive index formulas
      if (indexFormulaMap) {
        for (const formula of indexFormulaMap.values()) {
          formula.destroy();
        }
        indexFormulaMap.clear();
      }
      keyMap.clear();
      indexMap.clear();
      forgetRowItems(this);
      this.itemMarkers.clear();
      this.markerSet.clear();
      return true;
    } else {
      return false;
    }
  }
  // `syncList` applies one sync at a time: `syncing` while one runs,
  // `syncDone` its promise, `queuedItems` the latest items requested
  // meanwhile.
  private syncing = false;
  private syncDone: Promise<void> | null = null;
  private queuedItems: T[] | null = null;

  /**
   * Applies `items`. A sync awaits the teardown of the rows it removes before
   * it renders the new ones, and one DOM sync can run the list's opcode twice:
   * a second sync started meanwhile found the removed rows' keys gone and
   * rendered the new rows, which the first sync then rendered again (every
   * row twice when the items are new objects on each read). A sync requested
   * while one runs therefore runs after it, with the latest items requested
   * (it supersedes an earlier queued one); its caller gets the running sync's
   * promise, which settles once the queued items are applied too.
   */
  syncList(items: T[]): Promise<void> {
    if (this.syncing) {
      this.queuedItems = items;
      return this.syncDone ?? Promise.resolve();
    }
    this.syncing = true;
    const done = this.runSyncs(items);
    // `runSyncs` suspends at its first `await`, so it is still running here.
    if (this.syncing) this.syncDone = done;
    return done;
  }

  private async runSyncs(items: T[]): Promise<void> {
    try {
      let next: T[] | null = items;
      while (next !== null) {
        await this.applySync(next);
        next = this.queuedItems;
        this.queuedItems = null;
        // A list being destroyed renders no more rows: its destructor's
        // `syncList([])` empties it.
        if (next !== null && next.length > 0 && isDestructionStarted(this)) {
          next = null;
        }
      }
    } finally {
      this.syncing = false;
      this.syncDone = null;
      this.queuedItems = null;
    }
  }

  private async applySync(items: T[]) {
    // Defensive normalization (see SyncListComponent.syncList).
    if (!Array.isArray(items)) {
      items = normalizeIterableValue<T>(items);
    }
    // Opt-in row recycling bypasses the keyed diff entirely (fully
    // synchronous — no destroys in steady state, nothing to await). The
    // dispatch hook is installed by $_eachRecycled (list-recycle.ts); the
    // re-entry guard lives inside the impl, shared with the sync subclass.
    if (this.recycleImpl !== undefined) {
      this.recycleImpl(this, items);
      return;
    }
    // Frame mode (static-block v2): synchronous frame sync (no async
    // destructors exist on frame rows — modifiers/events bail to v1). The
    // inverse keeps this subclass's async teardown semantics.
    if (this.frameMode) {
      this._dupItemsRef = null;
      if (items.length > 0 && this.inverseContent !== null) {
        await this.destroyInverseAsync();
      }
      syncFrames(this, items);
      if (items.length === 0 && this.inverseFn) {
        this.renderInverse();
      }
      return;
    }
    // Invalidate per-items-array duplicate-key cache (see SyncListComponent)
    this._dupItemsRef = null;
    // Destroy inverse when items arrive — guarded to avoid unnecessary await
    if (items.length > 0 && this.inverseContent !== null) {
      await this.destroyInverseAsync();
    }

    if (items.length === 0 && !this.isFirstRender) {
      // (See SyncListComponent.syncList: a list without rows keeps the
      // `{{else}}` block it shows.)
      if (this.keyMap.size === 0) {
        if (this.inverseFn) this.renderInverse();
        return;
      }
      if (await this.fastCleanup()) {
        if (this.inverseFn) this.renderInverse();
        return;
      }
    }
    const { keyMap, keyForItem } = this;
    let amountOfKeys = keyMap.size;
    let removedCount = 0;

    // See SyncListComponent.syncList — record the append-only verdict so
    // updateItems can take the O(added) incremental path.
    const appendOnly =
      amountOfKeys > 0 &&
      this.isAppendOnlySuperset(items, amountOfKeys, keyForItem);
    this._appendOnlyVerdict = appendOnly;

    if (amountOfKeys > 0 && !appendOnly) {
      const keysToRemove = this._keysToRemove;
      const rowsToRemove = this._rowsToRemove;
      keysToRemove.length = 0;
      rowsToRemove.length = 0;
      const removeQueue: Array<Promise<void>> = [];

      const updatingKeys = this.keysForItems(items, keyForItem);
      for (const [key, row] of keyMap.entries()) {
        if (updatingKeys.has(key)) {
          continue;
        }
        keysToRemove.push(key);
        rowsToRemove.push(row);
      }
      // A FULL SWAP (every existing key removed AND a non-empty replacement
      // set incoming) must NOT take the fire-and-forget bulk-clear `fastCleanup`
      // path. `fastCleanup`'s standalone-clear fast path bulk-clears the DOM and
      // runs the old rows' destructors fire-and-forget on a later
      // microtask. For a swap, `updateItems` synchronously renders the NEW rows
      // into the SAME parent immediately afterwards — then the deferred old-row
      // destructors fire and a nested-list row destructor (`syncList([])` →
      // `fastCleanup` → `clearChildren(parent)`) wipes the freshly rendered new
      // content. (Regression: `each >> it able to render nested each` — the
      // matrix.update swap left 0 cells.) So restrict the bulk `fastCleanup` to
      // the true full-clear (`items.length === 0`); for a swap, tear the old
      // rows down per-item with `destroyItem` (scoped, node-specific DOM removal)
      // and AWAIT that teardown BEFORE rendering the new rows so the orderings
      // can't interleave. The empty-clear hot path (the FIX-4 perf win) is
      // unchanged — it goes through the early `fastCleanup` at the top of
      // syncList.
      const isFullSwap =
        keysToRemove.length === amountOfKeys && items.length > 0;
      if (keysToRemove.length) {
        if (keysToRemove.length === amountOfKeys && items.length === 0) {
          if (await this.fastCleanup()) {
            amountOfKeys = 0;
            keysToRemove.length = 0;
          } else {
            // fastCleanup failed but removing all items — detach CHILD
            // to skip parent-sibling delete work in each item's destructor.
            this.detachTreeChildren();
          }
        } else if (isFullSwap) {
          // Detach CHILD to skip parent-sibling delete work per row.
          this.detachTreeChildren();
        }
        removedCount = keysToRemove.length;

        for (let i = 0; i < keysToRemove.length; i++) {
          removeQueue.push(this.destroyItem(rowsToRemove[i], keysToRemove[i]));
        }
      }
      // Release references to destroyed rows
      rowsToRemove.length = 0;

      const removePromise = Promise.all(removeQueue);

      if (removeQueue.length) {
        this.destroyPromise = removePromise;
        removePromise.then(() => {
          this.destroyPromise = null;
        });
      }
      // Full swap: complete the old-row teardown (incl. nested-list
      // destructors that touch the shared parent DOM) BEFORE rendering the
      // replacement set, so a deferred destructor can't clobber new content.
      if (isFullSwap) {
        await removePromise;
      }
    }
    this.updateItems(items, amountOfKeys, removedCount);

    if (items.length === 0 && this.inverseFn) {
      this.renderInverse();
    }
  }
  async destroyItem(row: GenericReturnType, key: string) {
    const { keyMap, indexMap, indexFormulaMap } = this;
    keyMap.delete(key);
    indexMap.delete(key);
    forgetRowItems(this, key);
    // The row's marker leaves the key now, and goes once the row's async
    // teardown below is done: a row built for the same key meanwhile (the key
    // of an item added back, a position a list that shrank grows into again)
    // gets a marker of its own, which that late removal must not take.
    const marker = this.itemMarkers.get(key);
    if (marker !== undefined) this.itemMarkers.delete(key);
    // Clean up reactive index formula if it exists
    if (indexFormulaMap) {
      const formula = indexFormulaMap.get(key);
      if (formula) {
        formula.destroy();
        indexFormulaMap.delete(key);
      }
    }
    // Tear down this row's per-row destructor-owner ctx FIRST, with
    // skipDom=false so its cascade removes any `$_ucw`-wrapped child DOM (the UCW
    // is a tree child of rowCtx — see destroyRowCtx doc) and awaits async
    // element/modifier destructors. Then destroy the row itself: for a stable
    // `<tr>` body that removes the raw node; for a UCW body it no-ops (already
    // destroyed via the cascade).
    const rowCtxMap = this.rowCtxMap;
    const rowCtx = rowCtxMap?.get(key);
    if (rowCtx !== undefined) {
      const rowId = rowCtx[COMPONENT_ID_PROPERTY];
      rowCtxMap!.delete(key);
      const childSet = CHILD.get(this[COMPONENT_ID_PROPERTY]);
      // Skip if a concurrent parent cascade already tore this ctx down — the
      // re-destroy is idempotent but trips the dev double-destroy detector,
      // and the ctx is out of the tree: its id may be another node's by now.
      if (!isDestroyed(rowCtx as object)) {
        await destroyElement(rowCtx as unknown as ComponentLike, false, this.api);
        CHILD.delete(rowId);
        TREE.delete(rowId);
        PARENT.delete(rowId);
        if (childSet !== undefined) childSet.delete(rowId);
      }
    }
    if (!isDestroyed(row as object)) {
      await destroyElement(row as ComponentLike, false, this.api);
    }
    if (marker !== undefined) this.removeMarkerNode(marker);
  }
}
