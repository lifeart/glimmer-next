/**
 * Ember dialect: `memoizeArgs(args)` makes an args object evaluate the getter
 * of an argument once per change of the cells the getter read, however often
 * the argument is read (core/args-memo.ts), as Glimmer captures a component's
 * arguments as references. An args object nobody asked to memoize, and every
 * args object of standalone gxt, calls the getter on every read.
 */
import { beforeEach, describe, test, expect } from 'vitest';
import { $_argThunk, $_args, $_edp, memoizeArgs } from './dom';
import { cell, getTracker, setTracker, type Cell } from './reactive';

type RuntimeConstants = {
  WITH_EMBER_INTEGRATION: boolean;
  IS_DEV_MODE: boolean;
};
const runtime = globalThis as unknown as RuntimeConstants;

// `$_args` builds an object with a getter per argument in development and a
// Proxy over the compiler's record in production: both memoize.
let devShape = true;

function ember(fn: () => void) {
  const saved = {
    ember: runtime.WITH_EMBER_INTEGRATION,
    dev: runtime.IS_DEV_MODE,
  };
  runtime.WITH_EMBER_INTEGRATION = true;
  runtime.IS_DEV_MODE = devShape;
  try {
    fn();
  } finally {
    runtime.WITH_EMBER_INTEGRATION = saved.ember;
    runtime.IS_DEV_MODE = saved.dev;
  }
}

function argsOf(record: Record<string, unknown>) {
  return $_args(record, false, $_edp as never) as unknown as Record<
    string,
    unknown
  >;
}

// The cells a read of `fn` adds to its reading frame.
function cellsReadBy(fn: () => unknown): Set<Cell> {
  const outer = getTracker();
  const frame = new Set<Cell>();
  setTracker(frame);
  try {
    fn();
  } finally {
    setTracker(outer);
  }
  return frame;
}

describe.each([
  ['the development args object', true],
  ['the production args proxy', false],
])('memoizeArgs (Ember dialect): %s', (_shape, dev) => {
  beforeEach(() => {
    devShape = dev;
  });

  test('a getter runs once across repeated reads, and once more when a cell it read changes', () => {
    ember(() => {
      const source = cell(1);
      let runs = 0;
      const args = argsOf({
        value: $_argThunk(() => {
          runs++;
          return source.value * 10;
        }),
      });
      expect(memoizeArgs(args)).toBe(true);
      expect(args.value).toBe(10);
      expect(args.value).toBe(10);
      expect(args.value).toBe(10);
      expect(runs).toBe(1);

      source.update(2);
      expect(args.value).toBe(20);
      expect(args.value).toBe(20);
      expect(runs).toBe(2);
    });
  });

  test('a cell the getter did not read does not run it again', () => {
    ember(() => {
      const source = cell('a');
      const other = cell(0);
      let runs = 0;
      const args = argsOf({
        value: $_argThunk(() => {
          runs++;
          return source.value;
        }),
      });
      memoizeArgs(args);
      expect(args.value).toBe('a');
      other.update(1);
      other.update(2);
      expect(args.value).toBe('a');
      expect(runs).toBe(1);
    });
  });

  test('an object result keeps its identity until a cell the getter read changes', () => {
    ember(() => {
      const source = cell(1);
      const args = argsOf({ value: $_argThunk(() => ({ n: source.value })) });
      memoizeArgs(args);
      const first = args.value;
      expect(args.value).toBe(first);
      source.update(2);
      const second = args.value as { n: number };
      expect(second).not.toBe(first);
      expect(second.n).toBe(2);
      expect(args.value).toBe(second);
    });
  });

  test('a getter that read no cell is constant', () => {
    ember(() => {
      let runs = 0;
      const unrelated = cell(0);
      const args = argsOf({
        value: $_argThunk(() => {
          runs++;
          return {};
        }),
      });
      memoizeArgs(args);
      const first = args.value;
      unrelated.update(1);
      expect(args.value).toBe(first);
      expect(runs).toBe(1);
    });
  });

  test('a reader depends on the cells the getter read, whether or not the getter ran', () => {
    ember(() => {
      const a = cell(1);
      const b = cell(2);
      let runs = 0;
      const args = argsOf({
        one: $_argThunk(() => a.value),
        sum: $_argThunk(() => {
          runs++;
          return a.value + b.value;
        }),
      });
      memoizeArgs(args);
      // the getter runs
      expect([...cellsReadBy(() => args.sum)]).toEqual([a, b]);
      // the kept value is returned
      expect([...cellsReadBy(() => args.sum)]).toEqual([a, b]);
      expect([...cellsReadBy(() => args.one)]).toEqual([a]);
      expect([...cellsReadBy(() => args.one)]).toEqual([a]);
      expect(runs).toBe(1);
      // and the getter's own frame does not leak into the reader's
      expect(getTracker()).toBe(null);
    });
  });

  test('each of many arguments keeps its own value', () => {
    ember(() => {
      const cells = [cell('a'), cell('b'), cell('c'), cell('d'), cell('e')];
      const runs = [0, 0, 0, 0, 0];
      const record: Record<string, unknown> = {};
      cells.forEach((source, i) => {
        record[`k${i}`] = $_argThunk(() => {
          runs[i]!++;
          return source.value;
        });
      });
      const args = argsOf(record);
      memoizeArgs(args);
      const read = () => [args.k0, args.k1, args.k2, args.k3, args.k4].join('');
      expect(read()).toBe('abcde');
      expect(read()).toBe('abcde');
      expect(runs).toEqual([1, 1, 1, 1, 1]);
      cells[3]!.update('D');
      expect(read()).toBe('abcDe');
      expect(runs).toEqual([1, 1, 1, 2, 1]);
    });
  });

  test('a getter that throws is thrown to the reader and runs again when its cells change', () => {
    ember(() => {
      const source = cell(0);
      const args = argsOf({
        value: $_argThunk(() => {
          if (source.value === 0) throw new Error('zero');
          return source.value;
        }),
      });
      memoizeArgs(args);
      expect(() => args.value).toThrow('zero');
      expect(getTracker()).toBe(null);
      source.update(5);
      expect(args.value).toBe(5);
    });
  });

  test('a literal and a plain function value are the argument itself', () => {
    ember(() => {
      const action = () => 'called';
      const args = argsOf({ n: 1, action });
      memoizeArgs(args);
      expect(args.n).toBe(1);
      expect(args.action).toBe(action);
      expect(args.missing).toBe(undefined);
      expect(Object.keys(args)).toEqual(['n', 'action']);
    });
  });

  test('an args object nobody asked to memoize calls the getter on every read', () => {
    ember(() => {
      let runs = 0;
      const args = argsOf({
        value: $_argThunk(() => {
          runs++;
          return 1;
        }),
      });
      expect(args.value).toBe(1);
      expect(args.value).toBe(1);
      expect(runs).toBe(2);
    });
  });

  test('an object $_args did not build is left as it is', () => {
    ember(() => {
      expect(memoizeArgs({ value: $_argThunk(() => 1) })).toBe(false);
    });
  });

  test('standalone gxt: nothing is memoized', () => {
    expect(runtime.WITH_EMBER_INTEGRATION).toBeFalsy();
    let runs = 0;
    const args = argsOf({
      value: () => {
        runs++;
        return 1;
      },
    });
    expect(memoizeArgs(args)).toBe(false);
    expect(args.value).toBe(1);
    expect(args.value).toBe(1);
    expect(runs).toBe(2);
  });
});
