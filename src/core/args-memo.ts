/**
 * Ember dialect: an args object that evaluates the getter of an argument once
 * per change of the cells the getter read, however often the argument is read
 * (`memoizeArgs`, dom.ts) — as Glimmer captures a component's arguments as
 * references. Without it an args object calls the getter on every read.
 *
 * The record the compiler passed to `$_args` keeps, under `ARGS_MEMO`, what
 * was read of it: four slots per argument, in the order of the first reads —
 * its name, the value the getter gave, the cells the getter read (`null` for
 * none, the cell for one, an array for more) and the highest revision among
 * them then. A read returns the kept value while no cell has a later revision
 * and adds the cells to the reading frame, so a reader depends on what the
 * getter read whether or not it ran. A getter that read no cell is constant.
 *
 * Nothing subscribes to the cells (no formula per argument): the reader's own
 * frame does, so an args object costs one array and leaves nothing behind in
 * the cells it read.
 */
import { type Cell, getTracker, setTracker } from '@/core/reactive';

export const ARGS_MEMO = Symbol('args-memo');

/** What `memoizeArgs` stores before an argument is read. */
export const NO_ARGS_READ: unknown[] = [];

type Deps = Cell | Cell[] | null;
export type MemoRecord = Record<string | symbol, unknown> & {
  [ARGS_MEMO]?: unknown[];
};

const VALUE = 1;
const DEPS = 2;
const REVISION = 3;
const ENTRY = 4;

function isCurrent(deps: Cell | Cell[], revision: number): boolean {
  if (Array.isArray(deps)) {
    for (let i = 0; i < deps.length; i++) {
      if (deps[i]!._revision > revision) return false;
    }
    return true;
  }
  return deps._revision <= revision;
}

function grow(memo: unknown[]): unknown[] {
  const length = memo.length;
  const next = new Array<unknown>(length * 2);
  for (let i = 0; i < length; i++) next[i] = memo[i];
  return next.fill(undefined, length);
}

// The cells of the frame an evaluation just closed (`collect`, called for each
// by `Set.prototype.forEach`: no closure per evaluation, and not `for…of`,
// which the reactive-collections iterator patch would track).
let collected: Deps = null;
let collectedRevision = 0;
let reader: Set<Cell> | null = null;

function collect(cell: Cell): void {
  if (reader !== null) reader.add(cell);
  if (cell._revision > collectedRevision) collectedRevision = cell._revision;
  if (collected === null) collected = cell;
  else if (Array.isArray(collected)) collected.push(cell);
  else collected = [collected, cell];
}

function evaluate(
  record: MemoRecord,
  at: number,
  getter: () => unknown,
): unknown {
  const outer = getTracker();
  const frame = new Set<Cell>();
  setTracker(frame);
  let value: unknown;
  try {
    value = getter();
    // `record[ARGS_MEMO]` is read again from here on: a getter that reads
    // another argument of the same object for the first time can grow it.
    record[ARGS_MEMO]![at + VALUE] = value;
  } finally {
    setTracker(outer);
    collected = null;
    collectedRevision = 0;
    reader = outer;
    frame.forEach(collect);
    const memo = record[ARGS_MEMO]!;
    memo[at + DEPS] = collected;
    memo[at + REVISION] = collectedRevision;
    collected = null;
    reader = null;
  }
  return value;
}

/** Read the argument `key` of `record`, whose getter is `getter`. */
export function memoizedArg(
  record: MemoRecord,
  key: string,
  getter: () => unknown,
): unknown {
  let memo = record[ARGS_MEMO]!;
  let at = 0;
  for (const length = memo.length; at < length; at += ENTRY) {
    const name = memo[at];
    if (name === key) {
      const deps = memo[at + DEPS] as Deps | undefined;
      // A getter that read no cell never runs again.
      if (deps === null) return memo[at + VALUE];
      if (
        deps !== undefined &&
        isCurrent(deps, memo[at + REVISION] as number)
      ) {
        const tracker = getTracker();
        if (tracker !== null) {
          if (Array.isArray(deps)) {
            for (let i = 0; i < deps.length; i++) tracker.add(deps[i]!);
          } else {
            tracker.add(deps);
          }
        }
        return memo[at + VALUE];
      }
      return evaluate(record, at, getter);
    }
    if (name === undefined) break;
  }
  if (memo.length === 0) {
    // room for two arguments
    record[ARGS_MEMO] = [
      key,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
    ];
  } else {
    if (at === memo.length) record[ARGS_MEMO] = memo = grow(memo);
    memo[at] = key;
  }
  return evaluate(record, at, getter);
}
