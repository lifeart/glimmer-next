import {
  setIsRendering,
  isRendering,
  type MergedCell,
  executeTag,
  hasAsyncOpcodes,
  tagsToRevalidate,
  relatedTags,
  relatedTagsForCell,
  type Cell,
} from '@/core/reactive';
import { isRehydrationScheduled } from './ssr/rehydration-state';
import { HOST_HOOKS } from '@/core/host-hooks';

let revalidateScheduled = false;
let hasExternalUpdate = false;
type voidFn = () => void;
let resolveRender: undefined | voidFn = undefined;
let executionEpoch = 0;
let executedTagEpoch: WeakMap<MergedCell, number> = new WeakMap();

function nextExecutionEpoch() {
  executionEpoch++;
  if (executionEpoch === Number.MAX_SAFE_INTEGER) {
    executionEpoch = 1;
    executedTagEpoch = new WeakMap();
  }
  return executionEpoch;
}

function shouldExecuteSharedTag(tag: MergedCell, epoch: number) {
  if (executedTagEpoch.get(tag) === epoch) {
    return false;
  }
  executedTagEpoch.set(tag, epoch);
  return true;
}

export function setResolveRender(value: () => void) {
  resolveRender = value;
}
export function takeRenderingControl() {
  hasExternalUpdate = true;
  return () => {
    hasExternalUpdate = false;
  };
}

export function scheduleRevalidate() {
  // External sync hook: allows Ember integration to bypass async scheduling
  // When set, the hook is responsible for calling syncDom() at the right time
  const externalSchedule = HOST_HOOKS.scheduleRevalidate;
  if (externalSchedule) {
    externalSchedule();
    return;
  }
  if (hasExternalUpdate) {
    return;
  }
  if (!revalidateScheduled) {
    if (IS_DEV_MODE) {
      if (isRehydrationScheduled()) {
        throw new Error('You can not schedule revalidation during rehydration');
      }
    }
    revalidateScheduled = true;
    if (ASYNC_COMPILE_TRANSFORMS && hasAsyncOpcodes()) {
      queueMicrotask(async () => {
        try {
          await syncDomAsync();
          if (resolveRender !== undefined) {
            resolveRender();
            resolveRender = undefined;
          }
        } finally {
          revalidateScheduled = false;
        }
      });
    } else {
      queueMicrotask(() => {
        try {
          syncDomSync();
          if (resolveRender !== undefined) {
            resolveRender();
            resolveRender = undefined;
          }
        } finally {
          revalidateScheduled = false;
        }
      });
    }
  }
}

/**
 * Sort shared tags by creation order for deterministic evaluation.
 */
function sortSharedTags(sharedTags: MergedCell[]) {
  if (sharedTags.length > 1) {
    sharedTags.sort((a, b) => a.id - b.id);
  }
}

// P8: instance-of-the-module scratch buffer for the derived-tag fan-out, reused
// across flushes (like the LIS buffers in list.ts) instead of allocating a
// fresh array per flush. syncDomSync is non-reentrant (executeTag never calls
// back into syncDomSync synchronously — cell writes during a flush only set the
// external-schedule pending flag), so a single shared buffer is safe. Cleared
// (length = 0) before use; the entries are released at the end of the flush so
// the buffer doesn't retain MergedCell references between ticks.
const _sharedTagsScratch: MergedCell[] = [];

/**
 * A pass takes a changed cell's dependent formulas out of `relatedTags`; a
 * formula subscribes again when it re-evaluates. When a binding aborts the
 * pass, the formulas it took but did not reach would stay unsubscribed for
 * good: subscribe them to the cells they last read, so their next change
 * renders them.
 */
function resubscribeUnreachedTags(sharedTags: MergedCell[], from: number) {
  for (let i = from; i < sharedTags.length; i++) {
    const tag = sharedTags[i];
    if (tag.isDestroyed || tag.relatedCells === null) {
      continue;
    }
    for (const cell of tag.relatedCells) {
      relatedTagsForCell(cell).add(tag);
    }
  }
}

/**
 * Takes the formulas that depend on the changed `cell` and have to run again
 * into `sharedTags`, out of `relatedTags`: they subscribe again when they
 * re-evaluate. `written` is the id the next tag would have got when the cell
 * was written last (`tagsToRevalidate`). A formula with that id or a later one
 * was created after the write: what it evaluated, and what its opcodes
 * applied, already has the written value. It stays subscribed and is not run
 * again, as Glimmer does not compute a reference again for a tag that was
 * dirtied before the reference was created. A formula created before the
 * write runs, and so does any formula after a later write of the cell. A cell
 * that is no longer queued (flushed on its own during the pass) has no such
 * id: the caller passes `Infinity`, and every formula runs.
 */
function takeStaleTags(cell: Cell, written: number, sharedTags: MergedCell[]) {
  const subTags = relatedTags.get(cell.id);
  if (subTags === undefined) {
    return;
  }
  let fresh: MergedCell[] | null = null;
  for (const tag of subTags) {
    if (tag.id < written) {
      sharedTags.push(tag);
    } else {
      (fresh ??= []).push(tag);
    }
  }
  subTags.clear();
  if (fresh === null) {
    relatedTags.delete(cell.id);
  } else {
    for (let i = 0; i < fresh.length; i++) {
      subTags.add(fresh[i]);
    }
  }
}

/**
 * Fully synchronous DOM sync — no Promise allocation, no async/await overhead.
 *
 * The pass ends in a `finally`: a binding that throws aborts it, and the
 * aborted pass still empties the queue of changed cells and leaves rendering
 * state. Otherwise the failing binding would stay queued and run again in
 * every later sync. Like a failed Glimmer revalidation, the bindings the pass
 * did not reach render again only after a new change.
 */
function syncDomSync() {
  let sharedTags: MergedCell[] | null = null;
  // Shared tags this pass took from `relatedTags` and executed (or started).
  let sharedDone = 0;
  let completed = false;
  setIsRendering(true);
  try {
    // Process primary cells in creation (id) order so that parent opcodes
    // run before child opcodes. Without this, when two cells are dirtied
    // in the same batch (e.g., outer each source + inner each source),
    // iteration order follows insertion order, which can cause a child
    // effect (e.g., a nested {{#each}}'s syncList) to create items just
    // before its parent tears it down. Sorting by tag.id gives parent-first
    // ordering because parent cells are allocated first during render.
    const primaryCells =
      tagsToRevalidate.size > 1
        ? Array.from(tagsToRevalidate.keys()).sort((a, b) => a.id - b.id)
        : tagsToRevalidate.keys();
    for (const cell of primaryCells) {
      executeTag(cell, false);
      if (relatedTags.has(cell.id)) {
        if (IS_DEV_MODE && (globalThis as any).__gxtDebugSync) {
          const names: string[] = [];
          relatedTags.get(cell.id)!.forEach(t => names.push(t._debugName || '?'));
          console.log('[SYNC] cell.id=' + cell.id + ' relatedTags: [' + names.join(',') + ']');
        }
        // P8: reuse the module-level scratch buffer instead of allocating.
        if (sharedTags === null) { sharedTags = _sharedTagsScratch; sharedTags.length = 0; }
        takeStaleTags(cell, tagsToRevalidate.get(cell) ?? Infinity, sharedTags);
      } else if (IS_DEV_MODE && (globalThis as any).__gxtDebugSync) {
        console.log('[SYNC] cell.id=' + cell.id + ' no relatedTags');
      }
    }
    if (sharedTags !== null && sharedTags.length > 0) {
      sortSharedTags(sharedTags);
      const epoch = nextExecutionEpoch();
      for (; sharedDone < sharedTags.length; ) {
        const tag = sharedTags[sharedDone++];
        // A formula destroyed earlier in this pass (a list that removed its
        // rows) has nothing left to run.
        if (tag.isDestroyed) continue;
        if (shouldExecuteSharedTag(tag, epoch)) {
          if (IS_DEV_MODE && (globalThis as any).__gxtDebugSync) {
            console.log('[SYNC] executeTag formula.id=' + tag.id + ' name=' + tag._debugName);
          }
          executeTag(tag, false);
        }
      }
    }
    completed = true;
  } finally {
    if (!completed && sharedTags !== null) {
      resubscribeUnreachedTags(sharedTags, sharedDone);
    }
    // Release MergedCell refs so the scratch doesn't retain them across ticks.
    if (sharedTags !== null) sharedTags.length = 0;
    tagsToRevalidate.clear();
    setIsRendering(false);
  }
}

/**
 * Host-driven revalidation pass — for hosts that own scheduling through the
 * `scheduleRevalidate` host hook and re-run passes until the UI is valid
 * (Ember's native layer: backburner render queue + `_RERENDER_LOOP_LIMIT`).
 *
 * Same work as the synchronous `syncDom()`, with one difference: the queued
 * cells are taken (snapshot + clear) at the START of the pass, so a cell
 * dirtied DURING the pass — a re-executing formula, or a component created by
 * an `{{#if}}` swap, writing state another binding consumed in an earlier pass
 * — stays queued for the host's next pass. `syncDom()` clears the queue at the
 * END of the pass and silently drops such writes (its own microtask scheduler
 * never re-runs within a pass); hosts that loop must not lose them.
 *
 * The rendering flag is restored even when an opcode throws (e.g. a host
 * backtracking assertion), so the host can recover and re-throw; the formulas
 * the aborted pass took but did not reach stay subscribed to their cells.
 *
 * Synchronous only: hosts using it compile with ASYNC_COMPILE_TRANSFORMS off.
 *
 * @returns true when cells were dirtied during the pass (another pass needed).
 */
export function flushRevalidation(): boolean {
  if (tagsToRevalidate.size === 0) {
    return false;
  }
  // [cell, the id the next tag would have got when it was written last]
  const primaryCells = Array.from(tagsToRevalidate);
  tagsToRevalidate.clear();
  if (primaryCells.length > 1) {
    primaryCells.sort((a, b) => a[0].id - b[0].id);
  }
  let sharedTags: MergedCell[] | null = null;
  let sharedDone = 0;
  let completed = false;
  const wasRendering = isRendering();
  setIsRendering(true);
  try {
    for (let i = 0; i < primaryCells.length; i++) {
      const cell = primaryCells[i][0];
      executeTag(cell, false);
      if (relatedTags.has(cell.id)) {
        if (sharedTags === null) sharedTags = [];
        takeStaleTags(cell, primaryCells[i][1], sharedTags);
      }
    }
    if (sharedTags !== null && sharedTags.length > 0) {
      sortSharedTags(sharedTags);
      const epoch = nextExecutionEpoch();
      for (; sharedDone < sharedTags.length; ) {
        const tag = sharedTags[sharedDone++];
        if (tag.isDestroyed) continue;
        if (shouldExecuteSharedTag(tag, epoch)) {
          executeTag(tag, false);
        }
      }
    }
    completed = true;
  } finally {
    if (!completed && sharedTags !== null) {
      resubscribeUnreachedTags(sharedTags, sharedDone);
    }
    setIsRendering(wasRendering);
  }
  return tagsToRevalidate.size > 0;
}

/**
 * Async DOM sync — tree-shaken when ASYNC_COMPILE_TRANSFORMS is false
 * because the only call site is gated by the flag.
 *
 * Ends in a `finally` like `syncDomSync`, so a binding that throws does not
 * leave its cell queued or the rendering flag set.
 */
async function syncDomAsync() {
  let sharedTags: MergedCell[] | null = null;
  let sharedDone = 0;
  let completed = false;
  setIsRendering(true);
  try {
    // See syncDomSync for rationale: parent-first ordering by tag.id.
    const primaryCells =
      tagsToRevalidate.size > 1
        ? Array.from(tagsToRevalidate.keys()).sort((a, b) => a.id - b.id)
        : tagsToRevalidate.keys();
    for (const cell of primaryCells) {
      await executeTag(cell, true);
      if (relatedTags.has(cell.id)) {
        if (sharedTags === null) sharedTags = [];
        takeStaleTags(cell, tagsToRevalidate.get(cell) ?? Infinity, sharedTags);
      }
    }
    if (sharedTags !== null && sharedTags.length > 0) {
      sortSharedTags(sharedTags);
      const epoch = nextExecutionEpoch();
      for (; sharedDone < sharedTags.length; ) {
        const tag = sharedTags[sharedDone++];
        if (tag.isDestroyed) continue;
        if (shouldExecuteSharedTag(tag, epoch)) {
          await executeTag(tag, true);
        }
      }
    }
    completed = true;
  } finally {
    if (!completed && sharedTags !== null) {
      resubscribeUnreachedTags(sharedTags, sharedDone);
    }
    tagsToRevalidate.clear();
    setIsRendering(false);
  }
}

/**
 * Public API — dispatches to sync or async path.
 * When ASYNC_COMPILE_TRANSFORMS is false, the async branch and syncDomAsync
 * are dead code and tree-shaken by the bundler.
 */
export function syncDom(): Promise<void> | void {
  if (ASYNC_COMPILE_TRANSFORMS && hasAsyncOpcodes()) {
    return syncDomAsync();
  }
  syncDomSync();
}
