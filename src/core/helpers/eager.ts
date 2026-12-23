import {
  type Cell,
  currentGlobalRevision,
  getTracker,
  setTracker,
} from '../reactive';

type EagerRead<T> = (() => T) & { $_fn: () => T };

// A read's `toString()` is its getter's: a consumer that finds the path of an
// initially absent `this.<path>` in a content getter's source reads the
// getter's.
function eagerSource(this: EagerRead<unknown>): string {
  return String(this.$_fn);
}

/**
 * `$_eager` — Ember template order (EMBER_TEMPLATE_ORDER): the content mustache
 * `fn` (`() => this.title`) of a list of content, read here, where the
 * template has it.
 *
 * A list is built by calling its elements, components and blocks in template
 * order, and its consumer reads the content getters afterwards, each in a
 * tracking frame of its own. The compiler passes a getter a later item of the
 * same list follows, one that runs code while the list is built, through
 * `$_eager`: it is read now, in a frame of its own, and the list gets a getter
 * in its place. That getter's first read returns the value read here to the
 * reading frame, with the cells the read consumed, so the consumer binds it as
 * it binds any content getter and the mustache is evaluated once. Every later
 * read evaluates `fn`. When a cell the read consumed changed before the
 * consumer's first read, that read evaluates `fn` too.
 */
export function $_eager<T>(fn: () => T): () => T {
  const outer = getTracker();
  let cells: Set<Cell> | null = new Set();
  setTracker(cells);
  let value: T | undefined;
  try {
    value = fn();
  } finally {
    setTracker(outer);
  }
  const revision = currentGlobalRevision();
  const read = function eagerRead(): T {
    const consumed = cells;
    if (consumed === null) return fn();
    const first = value as T;
    cells = null;
    value = undefined;
    let current = true;
    if (currentGlobalRevision() !== revision) {
      // forEach, not for…of: the reactive-collections iterator patch would
      // register this bookkeeping Set with the reading frame.
      consumed.forEach((cell) => {
        if (cell._revision > revision) current = false;
      });
    }
    if (!current) return fn();
    const reader = getTracker();
    if (reader !== null) consumed.forEach((cell) => reader.add(cell));
    return first;
  } as EagerRead<T>;
  read.$_fn = fn;
  read.toString = eagerSource;
  return read;
}
