/**
 * If Control Flow - Level 5
 *
 * Conditional rendering component.
 */

// Import types from component-class to avoid circular dependency
import type { Component } from '@/core/component-class';
import type { ComponentLike, DOMApi, GenericReturnType } from '@/core/types';
import { MOUNT_REPARSE_HOOK } from '@/core/types';

// Import render/destroy functions directly (no late-binding needed)
import { renderElement } from '@/core/render-core';
import { destroyElement, destroyElementSync, unregisterFromParent } from '@/core/destroy';

import { Destructors, registerDestructor, destroy, destroySync, markAsDestroyed } from '@/core/glimmer/destroyable';
import { formula, type Cell, type MergedCell } from '@/core/reactive';
import {
  $_debug_args,
  $DEBUG_REACTIVE_CONTEXTS,
  IFS_FOR_HMR,
  isArray,
  isEmpty,
  isFn,
  isPrimitive,
  isTagLike,
  RENDERED_NODES_PROPERTY,
  COMPONENT_ID_PROPERTY,
} from '@/core/shared';
import { cId, addToTree, nativeTreeParent, CHILD, TREE } from '@/core/tree';
import { opcodeFor } from '@/core/vm';
import { initDOM } from '@/core/context';
import { setParentContext, getParentContext } from '../tracking';
import { HOST_HOOKS } from '@/core/host-hooks';
import { openBranchJournal, closeBranchJournal, detachedSince } from './branch-journal';

export type IfFunction = () => boolean;

// Marks this IfCondition as a glimmer-next-native block wrapper — identical to
// the contract `list.ts`'s `rowBodyCtx` stamps on each per-row ctx. A host
// renderer (e.g. ember.js' gxt-backend `$_tag`) that re-stamps a render ctx's
// COMPONENT_ID with its shared root id MUST skip wrappers carrying this symbol:
// the IfCondition is already a real, TREE-registered node with its own id and
// CHILD bucket. Overwriting its id with the root id collapses A's CHILD bucket
// into the root's AND aliases A's TREE entry, so when a branch tears down
// (true→false toggle via destroyBranchSync) the cascade drops/over-cascades A's
// live TREE entry — exactly the breakage the Ember host worked around by
// re-registering the IfCondition. With the marker the host never re-stamps, so
// a live IfCondition keeps its TREE entry across a sibling/branch destroy.
// `Symbol.for` shares one identity with `list.ts` + the host across the package
// boundary (no import → no cycle). Inert in standalone GXT (nothing reads it).
const BLOCK_WRAPPER_SYMBOL = Symbol.for('gxt-block-wrapper');

/**
 * EMBER_NATIVE: the first (`fromStart`) / last DOM node of a rendered-nodes
 * list, descending into nested render nodes (components, blocks, arrays) —
 * the live edge of a block, as Glimmer's `firstNode()` / `lastNode()` delegate
 * to the nested block at the edge. `null` when the list holds no DOM node.
 */
function edgeDomNode(item: unknown, fromStart: boolean): Node | null {
  if (item === null || typeof item !== 'object') return null;
  if (typeof (item as Node).nodeType === 'number') return item as Node;
  const list = isArray(item)
    ? item
    : ((item as Record<PropertyKey, unknown>)[RENDERED_NODES_PROPERTY] as unknown[] | undefined);
  if (!isArray(list)) return null;
  const length = list.length;
  for (let i = 0; i < length; i++) {
    const found = edgeDomNode(list[fromStart ? i : length - 1 - i], fromStart);
    if (found !== null) return found;
  }
  return null;
}

export class IfCondition {
  isDestructorRunning = false;
  prevComponent: GenericReturnType | null = null;
  condition!: MergedCell | Cell<boolean>;
  destructors: Destructors = [];
  runNumber: number = 0;
  lastValue: boolean = false;
  target: DocumentFragment | HTMLElement;
  placeholder: Comment;
  throwedError: Error | null = null;
  destroyPromise: Promise<any> | null = null;
  [RENDERED_NODES_PROPERTY]: Array<Node> = [];
  [COMPONENT_ID_PROPERTY] = cId();
  // See BLOCK_WRAPPER_SYMBOL above: keeps a host renderer from re-stamping this
  // IfCondition's COMPONENT_ID, so its TREE entry survives branch teardown.
  [BLOCK_WRAPPER_SYMBOL] = true;
  // Snapshot of DOM nodes inserted by the most recent branch render. We track
  // these so we can clean them up even when the branch's `prevComponent` is
  // empty (e.g. when the true branch is just `{{yield}}` and the slot runtime
  // inserts nodes directly into the parent without threading them back into
  // the IfCondition's component tree).
  branchDomNodes: Array<Node> = [];
  // Ember compat: the components a branch that threw while it rendered created
  // before the error (see `renderKeepingPartialBranch`). They are torn down
  // with the branch, synchronously, like the elements it kept.
  partialComponents: Array<ComponentLike> | null = null;
  // Per-branch destructor-owner ctx for the CURRENTLY-rendered branch, created
  // in `renderState` ONLY when a host installed `HOST_HOOKS.onConditionBranchSwap`
  // (otherwise stays `null` for the instance's whole life — zero allocation).
  // Its destructors are fired (via `destroySync`) at the START of the outgoing
  // branch's teardown (`destroyBranchSync`/`destroyBranch`), before that branch's
  // DOM is removed. See `teardownBranchCtx`.
  currentBranchCtx: object | null = null;
  trueBranch: (ifContext: IfCondition) => GenericReturnType;
  falseBranch: (ifContext: IfCondition) => GenericReturnType;
  // Tree parent captured at construction (see the re-parent logic in the
  // constructor). Retained so the async destroy registers on the same node used
  // for the tree parent.
  _treeParent: Component<any> | null = null;
  declare api: DOMApi;
  // EMBER_NATIVE (Glimmer block bounds, see `settleNativeBounds` below): the live
  // rendered nodes of the current branch (`[placeholder]` while it is empty),
  // and whether the parent has inserted this block's first nodes — until then
  // RENDERED_NODES lists them flat, for the parent's insertion.
  declare nativeNodes: unknown[] | undefined;
  declare nativeMounted: boolean | undefined;
  declare [MOUNT_REPARSE_HOOK]: (() => void) | undefined;

  constructor(
    parentContext: Component<any>,
    maybeCondition: Cell<boolean> | IfFunction | MergedCell,
    target: DocumentFragment | HTMLElement,
    placeholder: Comment,
    trueBranch: (ifContext: IfCondition) => GenericReturnType,
    falseBranch: (ifContext: IfCondition) => GenericReturnType,
  ) {
    this.target = target;
    this.placeholder = placeholder;
    this.setupCondition(maybeCondition);
    this.trueBranch = trueBranch;
    this.falseBranch = falseBranch;
    // Propagate $_eval from parent context for deferred rendering.
    // Use an `in` check before reading: under Ember integration the
    // parent can be a tracked-property proxy that throws on unknown
    // property access. A throw here aborts the constructor before
    // `addToTree` runs, leaving the if half-registered.
    if (
      WITH_DYNAMIC_EVAL &&
      parentContext != null &&
      typeof parentContext === 'object' &&
      '$_eval' in parentContext
    ) {
      // @ts-expect-error $_eval is host-extension state, untyped on the parent.
      this.$_eval = parentContext.$_eval;
    }
    // Under Ember integration, prefer the ACTIVE render parent-context as the
    // GXT tree parent when it differs from the passed `parentContext`.
    //
    // The gxt-backend's compiled `$_if(cond, t, f, ctx)` passes the user
    // component (often the gxt-root) as `ctx`, so a nested {{#if}} inside an
    // outer {{#if}}'s branch would otherwise register as a SIBLING of the outer
    // if under the root — not as a descendant of the outer branch's wrapper. That
    // breaks cascade teardown: when the outer branch collapses,
    // `destroyElementSync(branchWrapper)` walks only the wrapper's TREE subtree,
    // so the orphaned inner if (registered under root) is never reached and its
    // rendered content (e.g. `F-inner`) is stranded in the DOM. `getParentContext()`
    // correctly reports the enclosing branch wrapper here (it is on the active
    // parent-context stack pushed by the outer's renderState / $_ucw), so we use
    // it as the tree parent.
    //
    // This re-parent is gated on `WITH_EMBER_INTEGRATION` because it is needed
    // ONLY under Ember (where `$_if` passes the gxt-root as `ctx`). STANDALONE
    // glimmer-next passes the correct immediate parent, so the re-parent is
    // unnecessary there — and HARMFUL with custom renderers: a sibling renderer
    // (e.g. PdfViewer) whose active parent-context is still on the stack would be
    // adopted as this {{#if}}'s tree parent, so `initDOM(this)` resolves that
    // FOREIGN DOMApi while `target`/`placeholder` are DOM nodes → `pdfApi.insert`
    // gets a DocumentFragment → "parentNode.children.includes is not a function"
    // and a blank render (renderers.spec.ts). Ember renders DOM-only, so the
    // re-parent never crosses a renderer boundary. The flag is a build-time
    // constant (folded by the gxt compiler plugin: `false` standalone → this whole
    // block DCEs away; `true` in the Ember build), so there is no runtime cost.
    let treeParent: Component<any> = parentContext;
    if (WITH_EMBER_INTEGRATION) {
      const activeParent = getParentContext();
      if (
        activeParent &&
        activeParent !== parentContext &&
        activeParent[COMPONENT_ID_PROPERTY] !== undefined &&
        activeParent[COMPONENT_ID_PROPERTY] !==
          (parentContext as any)?.[COMPONENT_ID_PROPERTY]
      ) {
        treeParent = EMBER_NATIVE
          ? (nativeTreeParent(activeParent as any, parentContext as any) as any)
          : activeParent;
      }
    }
    // Remember the resolved tree parent so the async destroy below registers on
    // the same node we register against in the TREE.
    this._treeParent = treeParent;
    // @ts-expect-error typings error
    addToTree(treeParent, this, 'from if constructor');
    // Announce this IfCondition (the branch render scope) to the host so it can
    // attach pre-destroy work via `registerDestructor(this, …)`, mirroring the
    // per-row `onRowContextCreated` seam in list.ts. Fired ONCE here at
    // construction (before the first branch renders) rather than per branch
    // swap, so a host destructor isn't accumulated on every toggle. No-op when
    // no host hook is installed.
    if (HOST_HOOKS.onRowContextCreated) {
      HOST_HOOKS.onRowContextCreated(this as unknown as object);
    }
    // @ts-expect-error
    this.api = initDOM(this);
    if (EMBER_NATIVE) {
      // `renderElement` runs this once the parent has inserted the block's
      // first nodes (listed flat): from then on RENDERED_NODES are the live
      // branch (see `settleNativeBounds` below).
      this[MOUNT_REPARSE_HOOK] = () => {
        this[MOUNT_REPARSE_HOOK] = undefined;
        this.nativeMounted = true;
        if (this.nativeNodes !== undefined) {
          this[RENDERED_NODES_PROPERTY] = this.nativeNodes as Node[];
        }
      };
    }
    this.destructors.push(opcodeFor(this.condition, this.syncState.bind(this)));
    // Ensure initial branch renders synchronously even if opcodeFor deferred.
    // If opcodeFor already fired syncState, checkStatement will short-circuit
    // because lastValue matches and runNumber > 1.
    if (this.runNumber === 0) {
      this.syncState(this.condition.value);
    }
    // Register the async destroy on the SAME node we used as the tree parent so
    // the parent's teardown reaches this if in both the sync-cascade and the
    // async-destructor paths (the re-parent above may move it to the enclosing
    // branch wrapper).
    registerDestructor(treeParent, this.destroy.bind(this));
    // When this IfCondition is torn down as part of a PARENT cascade (e.g. an
    // outer {{#if}} collapsing to its inverse via destroyBranchSync →
    // destroyElementSync → runDestructorsSync), the walker only removes nodes
    // reachable from this instance's RENDERED_NODES (just the placeholder) and
    // recurses into TREE children. The current branch's content lives in
    // `prevComponent`/`branchDomNodes`, which the sync walker never touches — so
    // an inner {{#if}}'s rendered text (e.g. `F-inner`) would be orphaned and
    // left in the DOM after the outer branch swap. Registering a SELF sync
    // destructor here makes destroySync(this) tear down the live branch content.
    registerDestructor(this, this.destroyBranchSync.bind(this));
    if (IS_DEV_MODE) {
      const instance = () => {
        return {
          item: this.prevComponent,
          set: (value: GenericReturnType) => {
            this.prevComponent = value;
          },
        };
      };
      IFS_FOR_HMR.add(instance);
      this.destructors.push(() => {
        IFS_FOR_HMR.delete(instance);
      });

      Object.defineProperty(this, $_debug_args, {
        get() {
          return {
            if: this.lastValue,
          };
        },
      });
    }
  }

  checkStatement(value: boolean) {
    // `runNumber` is the epoch `validateEpoch` uses to detect concurrent
    // re-entry between an in-flight `renderBranch`'s synchronous destroy and its
    // render. Always bump it, then no-op when the value is unchanged: this
    // increment-then-compare handles re-entrant same-value `syncState` correctly
    // without a special-case early-return.
    this.runNumber++;
    if (this.runNumber > 1) {
      if (this.lastValue === !!value) {
        return;
      }
    }
    if (this.isDestructorRunning) {
      return;
    }
    this.lastValue = !!value as boolean;
    return true;
  }

  async reInit() {
    // here we assume we have concurrency error, related to async destructors
    // updating opcode should be already executed and removed by vm
    // we need to re-init it
    this.destructors.shift(); // removing updating opcode
    this.throwedError = null;
    this.runNumber = 0;
    this.destructors.unshift(
      opcodeFor(this.condition, this.syncState.bind(this)),
    );
  }

  syncState(value: unknown) {
    if (this.throwedError) {
      Promise.resolve().then(async () => {
        await this.reInit();
      });
      throw this.throwedError;
    }
    if (!this.checkStatement(value as boolean)) {
      return;
    }
    const nextBranch = value ? this.trueBranch : this.falseBranch;
    this.renderBranch(nextBranch, this.runNumber);
  }

  renderBranch(
    nextBranch: (ifContext: IfCondition) => GenericReturnType,
    runNumber: number,
  ) {
    if (this.destroyPromise) {
      this.destroyPromise.then(() => {
        this.destroyPromise = null;
        if (!this.validateEpoch(runNumber)) {
          return;
        }
        this.renderBranch(nextBranch, runNumber);
      }).catch(() => {
        this.destroyPromise = null;
      });
      return;
    } else if (
      this.prevComponent ||
      this.branchDomNodes.length > 0 ||
      this.partialComponents !== null
    ) {
      const isEmptyArray = Array.isArray(this.prevComponent) && this.prevComponent.length === 0;
      // Under Ember integration, destroy the previous branch synchronously for
      // immediate DOM updates. Gated on `WITH_EMBER_INTEGRATION` (a build-time
      // constant folded by the gxt compiler plugin: `true` in the Ember build,
      // `false` standalone → this branch DCEs away). The sync path lives in
      // `renderBranchSyncHost` so its epoch-recheck can be unit-tested directly.
      if (WITH_EMBER_INTEGRATION) {
        this.renderBranchSyncHost(nextBranch, runNumber);
        return;
      }
      // Fast path: nothing meaningful to async-destroy and no orphan DOM —
      // just render the next branch synchronously.
      if (
        isEmptyArray &&
        this.branchDomNodes.length === 0 &&
        this.partialComponents === null
      ) {
        this.prevComponent = null;
        if (!this.validateEpoch(runNumber)) {
          return;
        }
        this.renderState(nextBranch);
        return;
      }
      if (EMBER_NATIVE) {
        parkPlaceholder(this);
      }
      this.destroyPromise = this.destroyBranch();
      this.destroyPromise.then(() => {
        this.destroyPromise = null;
        if (!this.validateEpoch(runNumber)) {
          return;
        }
        this.renderBranch(nextBranch, runNumber);
      }).catch(() => {
        this.destroyPromise = null;
      });
      return;
    }
    if (!this.validateEpoch(runNumber)) {
      return;
    }
    this.renderState(nextBranch);
  }

  /**
   * Synchronous-destroy branch swap used under Ember integration (the
   * `WITH_EMBER_INTEGRATION` branch of `renderBranch`). Extracted into its own
   * method so the epoch recheck can be unit-tested directly — `renderBranch`'s
   * gate folds to `false` in the standalone test build, making the inline path
   * unreachable from `syncState` there.
   *
   * Re-check the epoch between destroy and render: a destructor (or any side
   * effect of `destroyBranchSync`) can synchronously flip the condition again and
   * re-enter `syncState`, advancing `runNumber`. Without the recheck the outer
   * (now-stale) call would still proceed to render its branch, clobbering the
   * inner (newer) render. The async sibling path uses the same guard.
   */
  renderBranchSyncHost(
    nextBranch: (ifContext: IfCondition) => GenericReturnType,
    runNumber: number,
  ) {
    if (EMBER_NATIVE) {
      parkPlaceholder(this);
    }
    this.destroyBranchSync();
    if (!this.validateEpoch(runNumber)) {
      return;
    }
    this.renderState(nextBranch);
  }

  validateEpoch(runNumber: number) {
    if (this.isDestructorRunning) {
      return false;
    }
    if (this.runNumber !== runNumber) {
      if (IS_DEV_MODE) {
        this.throwedError = new Error(`
            Woops, error in ifCondition, managed by ${this.condition._debugName}:
              Run number mismatch, looks like some modifier is removed longer than re-rendering takes.
              It may be a bug in your code. We can't sync DOM because it's always outdated.
              Removing opcode to not break whole app.
          `);
      } else {
        this.throwedError = new Error(`ERROR_0`);
      }
      return false;
    }
    return true;
  }

  /**
   * Remove any DOM nodes that the previous branch render inserted between
   * its first node and the IfCondition placeholder. Used as a fallback for
   * branches whose render function does not thread results back through
   * `prevComponent` (e.g. yield-only true branches in slot mode).
   */
  removeOrphanBranchDom() {
    const nodes = this.branchDomNodes;
    if (nodes.length === 0) {
      return;
    }
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      // Skip nodes that were already torn down (e.g. they were owned by
      // prevComponent and destroyElementSync already removed them) or that
      // are no longer attached anywhere.
      if (node && (node as Node).parentNode) {
        try {
          (node as Node).parentNode!.removeChild(node as Node);
        } catch {
          // Defensive: a parent may have been removed in the same tick.
          // Re-throw any unexpected error so it surfaces in dev.
          if (IS_DEV_MODE) {
            throw new Error('IfCondition: failed to remove orphan branch node');
          }
        }
      }
    }
    this.branchDomNodes = [];
  }

  /**
   * Fire the OUTGOING branch's per-branch ctx destructors (those the host
   * registered from the `onConditionBranchSwap` hook) and clear the slot. Called
   * at the START of `destroyBranchSync`/`destroyBranch`, i.e. BEFORE the outgoing
   * branch's DOM is removed, so a host destructor runs while the element is
   * still connected — mirroring `list.ts`'s `destroyRowCtx` ordering.
   *
   * Zero-cost when no host hook is installed: `currentBranchCtx` is only ever
   * assigned in `renderState` under the `onConditionBranchSwap` presence gate, so
   * it stays `null` and this is a single null-check. Idempotent (nulls the slot;
   * `destroySync` itself guards against double-destroy).
   */
  teardownBranchCtx() {
    const branchCtx = this.currentBranchCtx;
    if (branchCtx !== null) {
      this.currentBranchCtx = null;
      destroySync(branchCtx);
    }
  }

  /**
   * Ember compat: destroy the components a branch that threw created before
   * the error, synchronously. Both teardown paths call it before anything
   * they await, so a block whose render threw is gone, its components and its
   * kept elements, when its destroy returns, as Glimmer's is.
   */
  destroyPartialBranch() {
    const partial = this.partialComponents;
    if (partial !== null) {
      this.partialComponents = null;
      destroyElementSync(partial, false, this.api);
    }
  }

  destroyBranchSync() {
    this.teardownBranchCtx();
    this.destroyPartialBranch();
    const branch = this.prevComponent;
    this.prevComponent = null;
    if (branch !== null) {
      destroyElementSync(branch as ComponentLike, false, this.api);
    }
    this.removeOrphanBranchDom();
  }

  async destroyBranch() {
    this.teardownBranchCtx();
    this.destroyPartialBranch();
    const branch = this.prevComponent;
    this.prevComponent = null;
    if (branch !== null) {
      await destroyElement(branch as ComponentLike, false, this.api);
    }
    this.removeOrphanBranchDom();
  }

  renderState(nextBranch: (ifContext: IfCondition) => GenericReturnType) {
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.push(`if:${String(this.lastValue)}`);
    }
    // Create + announce a fresh per-branch render ctx so a host can attach this
    // branch's pre-swap teardown via `registerDestructor(branchCtx, …)`. Fired
    // BEFORE the branch body renders (mirroring `onRowContextCreated`). Gated on
    // hook presence — standalone GXT allocates nothing here. The defensive
    // `teardownBranchCtx()` handles the `renderBranch` empty-branch fast path,
    // which swaps WITHOUT routing through `destroyBranch` (no-op after a normal
    // swap, where `destroyBranch(Sync)` already nulled the slot).
    if (HOST_HOOKS.onConditionBranchSwap) {
      this.teardownBranchCtx();
      const branchCtx = { [COMPONENT_ID_PROPERTY]: cId() };
      this.currentBranchCtx = branchCtx;
      HOST_HOOKS.onConditionBranchSwap(branchCtx, {
        if: this,
        value: this.lastValue,
      });
    }
    // Capture the sibling immediately before the placeholder so that, after
    // the branch renders, we can identify which DOM nodes are "owned" by
    // this branch — including nodes inserted by sub-runtimes (slots, dynamic
    // components) that don't thread their roots through `prevComponent`.
    const placeholderParent = this.api.parent(this.placeholder) as Node | null;
    const anchorBefore: Node | null = placeholderParent
      ? (this.placeholder as Node).previousSibling
      : null;
    // Push THIS IfCondition onto the parent-context stack while the branch
    // renders. `setParentContext(this)` makes `getParentContext()` resolve back
    // to this if, so children created during the branch render (e.g. a {{#each}}
    // row component) attach to it as their tree parent rather than to whatever
    // context happened to be active before.
    try {
      setParentContext(this as unknown as ComponentLike);
      this.prevComponent =
        WITH_EMBER_INTEGRATION && !EMBER_NATIVE
          ? renderKeepingPartialBranch(this, nextBranch)
          : EMBER_NATIVE
            ? renderDestroyingPartialBranch(this, nextBranch)
            : nextBranch(this);
    } finally {
      setParentContext(null);
    }
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.pop();
    }
    renderElement(this.api, this as unknown as ComponentLike,
      (this.api.parent(this.placeholder)) || this.target,
      this.prevComponent,
      this.placeholder,
    );
    // Snapshot all nodes between the pre-render anchor and the placeholder.
    // These are the DOM nodes the branch ended up inserting into the parent.
    const livingParent = this.api.parent(this.placeholder) as Node | null;
    if (livingParent) {
      const captured: Node[] = [];
      let cursor: Node | null = anchorBefore
        ? anchorBefore.nextSibling
        : livingParent.firstChild;
      while (cursor && cursor !== this.placeholder) {
        captured.push(cursor);
        cursor = cursor.nextSibling;
      }
      this.branchDomNodes = captured;
    } else {
      this.branchDomNodes = [];
    }
    if (EMBER_NATIVE) {
      settleNativeBounds(this);
    } else if (IS_DEV_MODE) {
      // HMR logic
      if (this.runNumber === 1) {
        this[RENDERED_NODES_PROPERTY] = [this.placeholder];
      }
    }
    if (this.prevComponent !== null) {
      unregisterFromParent(this.prevComponent as ComponentLike);
    }
    return;
  }

  async destroy() {
    if (this.isDestructorRunning) {
      throw new Error('Already destroying');
    }
    this.isDestructorRunning = true;
    // Mark as destroyed early (before await) to prevent double-destruction
    markAsDestroyed(this);
    if (this.placeholder.isConnected) {
      // should be handled on the top level
    }
    await this.destroyBranch();
    // Run destructors registered via registerDestructor(ifCondition, ...)
    const promises: Promise<void>[] = [];
    destroy(this, promises);
    if (promises.length) {
      await Promise.all(promises);
    }
    // Run local destructors (condition opcode, HMR cleanup)
    await Promise.all(this.destructors.map((destroyFn) => destroyFn()));
  }

  setupCondition(maybeCondition: Cell<boolean> | IfFunction | MergedCell) {
    if (isFn(maybeCondition)) {
      this.condition = formula(() => {
        const v = maybeCondition();
        // Allow external truthiness override (e.g., Ember's special rules)
        const externalToBool =
          HOST_HOOKS.toBool ?? (globalThis as any).__gxtToBool;
        if (externalToBool) {
          return externalToBool(v);
        }
        if (isPrimitive(v) || isEmpty(v)) {
          return !!v;
        } else if (isTagLike(v)) {
          return !!v.value;
        } else {
          return !!v;
        }
      }, 'if-condition-wrapper-fn');
    } else if (isPrimitive(maybeCondition) || isEmpty(maybeCondition)) {
      // A literal condition, `null` and `undefined` included
      // (`{{#if null}}…{{else}}…{{/if}}`): a constant.
      this.condition = formula(
        () => maybeCondition,
        'if-condition-primitive-wrapper',
      );
    } else {
      this.condition = maybeCondition;
    }
  }
}

/**
 * Ember compat (WITH_EMBER_INTEGRATION without EMBER_NATIVE): render `block`'s
 * branch; when it throws, the elements it built before the error are inserted
 * in front of the placeholder and become the block's branch nodes (removed
 * with the branch), then the error propagates. Glimmer appends a block's nodes
 * as it renders them, so they stay when a later component of the branch
 * throws in its constructor. Elements only: text and nested blocks rendered
 * before the error are not kept.
 *
 * The components the branch created before the error are torn down with it
 * (`partialComponents`), as Glimmer destroys what a block rendered with the
 * block. A component joins the tree of the block it renders in as it starts,
 * so they are the block's tree children the render added. The block's
 * teardown destroys its branch, not its tree children: left there, they would
 * live on. They are not `prevComponent`: the block's async `destroy` awaits
 * the destruction of `prevComponent` before it removes the kept elements, and
 * those must be gone when the destroy returns.
 */
function renderKeepingPartialBranch(
  block: IfCondition,
  nextBranch: (ifContext: IfCondition) => GenericReturnType,
): GenericReturnType {
  const mark = openBranchJournal();
  const id = block[COMPONENT_ID_PROPERTY];
  const before = CHILD.get(id);
  const childrenBefore = before === undefined || before.size === 0 ? null : new Set(before);
  try {
    return nextBranch(block);
  } catch (error) {
    const { api, placeholder } = block;
    const kept = detachedSince(mark, (node) => api.parent(node));
    const parent = api.parent(placeholder) || block.target;
    for (let i = 0; i < kept.length; i++) {
      api.insert(parent, kept[i], placeholder);
    }
    block.branchDomNodes = kept;
    const created: ComponentLike[] = [];
    const children = CHILD.get(id);
    if (children !== undefined) {
      for (const childId of children) {
        if (childrenBefore !== null && childrenBefore.has(childId)) continue;
        const child = TREE.get(childId);
        if (child !== undefined) created.push(child);
      }
    }
    if (created.length > 0) {
      block.partialComponents = created;
      unregisterFromParent(created);
    }
    throw error;
  } finally {
    closeBranchJournal(mark);
  }
}

/**
 * EMBER_NATIVE: render a branch of `block`. When it throws, the components it
 * created before the error are destroyed with it, as Glimmer destroys what a
 * block rendered when the block's render fails. A component joins the tree of
 * the block it renders in as it starts, so they are the block's tree children
 * the render added. Nothing remembers them otherwise: the block has no branch
 * to tear down, and they would live until the render the block is in is
 * destroyed, with their destructors. (None of the branch's nodes is in the
 * document: they are inserted once the branch has rendered.)
 */
function renderDestroyingPartialBranch(
  block: IfCondition,
  nextBranch: (ifContext: IfCondition) => GenericReturnType,
): GenericReturnType {
  const id = block[COMPONENT_ID_PROPERTY];
  const before = CHILD.get(id);
  const childrenBefore = before === undefined || before.size === 0 ? null : new Set(before);
  try {
    return nextBranch(block);
  } catch (error) {
    const children = CHILD.get(id);
    if (children !== undefined) {
      const created: ComponentLike[] = [];
      for (const childId of children) {
        if (childrenBefore !== null && childrenBefore.has(childId)) continue;
        const child = TREE.get(childId);
        if (child !== undefined) created.push(child);
      }
      if (created.length > 0) {
        unregisterFromParent(created);
        destroyElementSync(created, false, block.api);
      }
    }
    throw error;
  }
}

/**
 * EMBER_NATIVE: put the placeholder where `block`'s current branch ends (after
 * its last node), before that branch is torn down, so the next branch renders
 * in its place — Glimmer's `TryOpcode` re-renders at the cleared block's next
 * sibling. A no-op while the branch is empty: the placeholder already holds the
 * block's place. The block's nodes are `[placeholder]` until the next branch
 * settles. (Module-level, like `settleNativeBounds`: only EMBER_NATIVE call
 * sites reach it, so a build without the native layer drops it.)
 */
function parkPlaceholder(block: IfCondition): void {
  const { api, placeholder } = block;
  if (api.parent(placeholder) === null) {
    const last = edgeDomNode(block[RENDERED_NODES_PROPERTY], false);
    const parent = last === null ? null : api.parent(last);
    if (parent !== null) {
      api.insert(parent, placeholder, last!.nextSibling);
    } else {
      // No live node to follow (the branch was removed with an ancestor):
      // render off-document, into the block's own fragment.
      api.insert(block.target, placeholder);
    }
  }
  block.nativeNodes = [placeholder];
  block[RENDERED_NODES_PROPERTY] = [placeholder];
}

/**
 * EMBER_NATIVE: Glimmer's block bounds once `block`'s branch has rendered. An
 * empty branch keeps the placeholder in the DOM — Glimmer's empty block renders
 * `<!---->` (`AppendingBlock#finalize`). A branch with content owns exactly its
 * nodes: the placeholder leaves the DOM, and the block's rendered nodes are the
 * branch itself, so its first / last node are read live through the nested
 * blocks at its edges (a nested `{{#if}}`, an `{{#each}}`, content) — a parent,
 * a row move or the Inspector never sees a stale anchor. A branch result whose
 * edges are not its rendered DOM (raw values, nodes a sub-runtime inserted on
 * the side) is listed as the nodes it rendered.
 */
function settleNativeBounds(block: IfCondition): void {
  const { api, placeholder } = block;
  const captured = block.branchDomNodes;
  let nodes: unknown[];
  let flat: Node[];
  if (captured.length === 0) {
    nodes = [placeholder];
    flat = [placeholder];
  } else {
    if (api.parent(placeholder) !== null) {
      api.destroy(placeholder);
    }
    const branch = block.prevComponent as unknown;
    const roots = isArray(branch)
      ? branch
      : branch !== null && typeof branch === 'object'
        ? [branch]
        : null;
    nodes =
      roots !== null &&
      edgeDomNode(roots, true) === captured[0] &&
      edgeDomNode(roots, false) === captured[captured.length - 1]
        ? roots
        : captured.slice();
    flat = captured.slice();
  }
  block.nativeNodes = nodes;
  block[RENDERED_NODES_PROPERTY] = (block.nativeMounted === true ? nodes : flat) as Node[];
}
