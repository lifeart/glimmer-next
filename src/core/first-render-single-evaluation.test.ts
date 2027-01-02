/**
 * The first render evaluates an expression once.
 *
 * Glimmer computes a reference once when it creates it, and a revalidation
 * computes it again only when a tag it consumed was dirtied after that. Two
 * things made gxt evaluate a new binding more than once:
 *
 *   - Creating the binding read it twice. An attribute or property binding
 *     was read for its constness and again by its opcode (an Ember compat
 *     build; the native runtime already applied the value it read), and a
 *     list was read when it was created and again when it was bound (every
 *     build). Under the Ember dialect the binding is now read once, in the
 *     opcode's own frame, which is the read that subscribes it; a list is
 *     read by its opcode only.
 *
 *   - The pass after a render ran a new binding again. A cell written before
 *     the render was still queued, and the pass ran every formula that
 *     depended on it, including those created after the write. The queue now
 *     keeps, for each cell, the id the next tag would have got when the cell
 *     was written last; a formula with that id or a later one was created
 *     after the write and is left alone (and subscribed).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
// The compat test runtime (and with it the main entry) first: vite-node
// populates `export *` namespaces in import order.
import { compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { cell, formula, tagsToRevalidate, setIsRendering, getTracker, setTracker, type Cell } from './reactive';
import { opcodeFor } from './vm';
import { $attr, $prop, $ev, EVENT_TYPE } from './dom';
import { flushRevalidation, syncDom, takeRenderingControl } from './runtime';
import { tagFor, dirtyCell } from './tags';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { HOST_HOOKS, registerHostHooks } from './host-hooks';
import { Component } from './component';
import { RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { SyncListComponent } from './control-flow/list';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

// A formula over `read` with an opcode that records what it applied.
function binding<T>(read: () => T) {
  const state = { runs: 0, seen: [] as T[], unbind: () => {} };
  const f = formula(() => {
    state.runs++;
    return read();
  }, 'binding');
  state.unbind = opcodeFor(f, (value) => {
    state.seen.push(value as T);
  });
  return state;
}

describe('the pass after a write runs the formulas created before it', () => {
  let release: () => void;
  beforeEach(() => {
    // No microtask pass: the tests run the passes themselves.
    release = takeRenderingControl();
    tagsToRevalidate.clear();
  });
  afterEach(() => {
    release();
    tagsToRevalidate.clear();
    setIsRendering(false);
  });

  for (const [name, pass] of [
    ['syncDom', () => void syncDom()],
    ['flushRevalidation', () => void flushRevalidation()],
  ] as const) {
    describe(name, () => {
      test('a formula created after the write is not run again, and stays subscribed', () => {
        const c = cell(0, 'c');
        c.update(1);
        const b = binding(() => c.value);
        expect(b.runs).toBe(1);
        pass();
        expect(b.runs).toBe(1);
        expect(b.seen).toEqual([1]);

        c.update(2);
        pass();
        expect(b.runs).toBe(2);
        expect(b.seen).toEqual([1, 2]);
        b.unbind();
      });

      test('a formula created before the write runs', () => {
        const c = cell(0, 'c');
        const b = binding(() => c.value);
        c.update(1);
        pass();
        expect(b.runs).toBe(2);
        expect(b.seen).toEqual([0, 1]);
        b.unbind();
      });

      test('a write after the formula was evaluated runs it, whatever was written before', () => {
        const c = cell(0, 'c');
        c.update(1);
        const b = binding(() => c.value);
        c.update(2);
        pass();
        expect(b.runs).toBe(2);
        expect(b.seen).toEqual([1, 2]);
        b.unbind();
      });

      test('of two formulas on one cell, only the one created before the write runs', () => {
        const c = cell(0, 'c');
        const before = binding(() => c.value);
        c.update(1);
        const after = binding(() => c.value);
        pass();
        expect(before.seen).toEqual([0, 1]);
        expect(after.runs).toBe(1);
        expect(after.seen).toEqual([1]);

        c.update(2);
        pass();
        expect(before.seen).toEqual([0, 1, 2]);
        expect(after.seen).toEqual([1, 2]);
        before.unbind();
        after.unbind();
      });

      test('two cells: a formula runs for the one written after it was created', () => {
        const early = cell('a', 'early');
        const late = cell('x', 'late');
        early.update('b');
        const b = binding(() => `${early.value}${late.value}`);
        late.update('y');
        pass();
        expect(b.runs).toBe(2);
        expect(b.seen).toEqual(['bx', 'by']);
        b.unbind();
      });

      test('a write of the value the cell holds counts as a write', () => {
        const items = [1];
        const c = cell(items, 'c');
        // before the formula: it has read the list as it is
        c.update(items);
        const b = binding(() => c.value.length);
        pass();
        expect(b.runs).toBe(1);

        // after it: the list changed in place
        items.push(2);
        c.update(items);
        pass();
        expect(b.runs).toBe(2);
        expect(b.seen).toEqual([1, 2]);
        b.unbind();
      });

      test('a formula that reads another formula', () => {
        const c = cell(1, 'c');
        const inner = formula(() => c.value * 2, 'inner');
        const outer = binding(() => inner.value + 1);
        c.update(2);
        const later = binding(() => inner.value + 1);
        pass();
        expect(outer.seen).toEqual([3, 5]);
        expect(later.runs).toBe(1);
        expect(later.seen).toEqual([5]);

        c.update(3);
        pass();
        expect(outer.seen).toEqual([3, 5, 7]);
        expect(later.seen).toEqual([5, 7]);
        outer.unbind();
        later.unbind();
        inner.destroy();
      });

      test('a dependency read only by a later evaluation', () => {
        const flag = cell(false, 'flag');
        const other = cell('a', 'other');
        flag.update(false);
        other.update('a');
        const b = binding(() => (flag.value ? other.value : 'none'));
        pass();
        expect(b.runs).toBe(1);

        flag.update(true);
        pass();
        expect(b.seen).toEqual(['none', 'a']);
        other.update('b');
        pass();
        expect(b.seen).toEqual(['none', 'a', 'b']);
        b.unbind();
      });
    });
  }

  test('a tag dirtied before a formula consumed it does not run the formula', () => {
    const owner = {};
    const tag = tagFor(owner, 'key');
    const before = binding(() => {
      void tag.value;
      return 'before';
    });
    dirtyCell(tag);
    const after = binding(() => {
      void tag.value;
      return 'after';
    });
    flushRevalidation();
    expect(before.runs).toBe(2);
    expect(after.runs).toBe(1);

    dirtyCell(tag);
    flushRevalidation();
    expect(before.runs).toBe(3);
    expect(after.runs).toBe(2);
    before.unbind();
    after.unbind();
  });
});

describe('Ember compat: a new binding is evaluated once', () => {
  const compat = useEmberCompatRuntime();
  let release: () => void;
  let evaluations: number;
  const counted = <T>(value: T): T => {
    evaluations++;
    return value;
  };
  beforeEach(() => {
    release = takeRenderingControl();
    tagsToRevalidate.clear();
    evaluations = 0;
  });
  afterEach(() => {
    release();
    tagsToRevalidate.clear();
  });

  const text = () => compat.fixture.container.textContent;
  const paragraph = () => compat.fixture.container.querySelector('p')!;

  // Each template reads `state.value` through `counted`; `state` is written
  // before the render, as a test's setup or a route's model is.
  const CASES: Array<[string, string, unknown, unknown, () => unknown[]]> = [
    [
      'an attribute',
      '<p title={{counted state.value}}></p>',
      'a',
      'b',
      () => [paragraph().getAttribute('title')],
    ],
    [
      'a property',
      '<p id={{counted state.value}}></p>',
      'a',
      'b',
      () => [paragraph().id],
    ],
    [
      'the condition of an {{#if}}',
      '{{#if (counted state.value)}}yes{{else}}no{{/if}}',
      true,
      false,
      () => [text()],
    ],
    [
      'the list of an {{#each}}',
      '{{#each (counted state.value) as |item|}}<b>{{item}}</b>{{/each}}',
      ['x', 'y'],
      ['x', 'y', 'z'],
      () => [text()],
    ],
    ['content', '<p>{{counted state.value}}</p>', 'a', 'b', () => [text()]],
  ];

  for (const [name, template, first, second, shown] of CASES) {
    test(`${name}: once for the render, once more for a change`, async () => {
      const state = cell<unknown>(null, 'state');
      state.update(first);
      compat.render(compileCompat(template, { state, counted }));
      const atFirst = shown();
      expect(evaluations).toBe(1);

      await syncDom();
      expect(evaluations).toBe(1);
      expect(shown()).toEqual(atFirst);

      state.update(second);
      await syncDom();
      expect(evaluations).toBe(2);
      expect(shown()).not.toEqual(atFirst);

      // and again: the binding is still subscribed
      state.update(first);
      await syncDom();
      expect(evaluations).toBe(3);
      expect(shown()).toEqual(atFirst);
    });
  }

  test('a binding created inside a computation is read once, subscribes, and the computation depends on what it read', async () => {
    const state = cell('a', 'state');
    const element = compat.fixture.document.createElement('p') as unknown as HTMLElement;
    const outer = new Set<Cell>();
    const previous = getTracker();
    setTracker(outer);
    try {
      $attr(compat.fixture.api, element, 'data-a', () => counted(state.value), []);
      $prop(compat.fixture.api, element, 'title', () => counted(state.value), []);
    } finally {
      setTracker(previous);
    }
    expect(evaluations).toBe(2);
    expect(element.getAttribute('data-a')).toBe('a');
    expect(element.title).toBe('a');
    expect(outer.has(state)).toBe(true);

    state.update('b');
    await syncDom();
    expect(evaluations).toBe(4);
    expect(element.getAttribute('data-a')).toBe('b');
    expect(element.title).toBe('b');
  });

  test('a binding that reads a cell only on a later evaluation follows it', async () => {
    const flag = cell(false, 'flag');
    const other = cell('a', 'other');
    const element = compat.fixture.document.createElement('p') as unknown as HTMLElement;
    $attr(
      compat.fixture.api,
      element,
      'data-a',
      () => counted(flag.value ? other.value : 'none'),
      [],
    );
    expect(evaluations).toBe(1);
    expect(element.getAttribute('data-a')).toBe('none');

    flag.update(true);
    await syncDom();
    expect(element.getAttribute('data-a')).toBe('a');
    other.update('b');
    await syncDom();
    expect(element.getAttribute('data-a')).toBe('b');
    expect(evaluations).toBe(3);
  });

  test('a binding that reads no cell is a constant, read once', async () => {
    const element = compat.fixture.document.createElement('p') as unknown as HTMLElement;
    $attr(compat.fixture.api, element, 'data-a', () => counted('plain'), []);
    expect(evaluations).toBe(1);
    expect(element.getAttribute('data-a')).toBe('plain');
    await syncDom();
    expect(evaluations).toBe(1);
  });

  test('a binding whose first value looks constant follows a later change', async () => {
    // A path of the template's `this` that is absent reads no cell: the host
    // tells where `this` is, and the binding gets a cell for the path.
    const self: Record<string, unknown> = {};
    registerHostHooks({ getCurrentTemplateThis: () => self });
    try {
      const element = compat.fixture.document.createElement('p') as unknown as HTMLElement;
      const getter = Object.assign(() => counted(self.title), { __gxtPath: 'title' });
      $prop(compat.fixture.api, element, 'title', getter, []);
      expect(element.title).toBe('');

      self.title = 'now';
      await syncDom();
      expect(element.title).toBe('now');
      const afterFirstChange = evaluations;

      self.title = 'again';
      await syncDom();
      expect(element.title).toBe('again');
      expect(evaluations).toBe(afterFirstChange + 1);
    } finally {
      (HOST_HOOKS as Record<string, unknown>).getCurrentTemplateThis = undefined;
      registerHostHooks({});
    }
  });

  test('a write in a modifier, after the binding was read, renders', async () => {
    const state = cell('a', 'state');
    const element = compat.fixture.document.createElement('p') as unknown as HTMLElement;
    const destructors: Array<() => void> = [];
    $attr(compat.fixture.api, element, 'data-a', () => counted(state.value), destructors);
    // The modifier is installed after the element's attributes are bound.
    $ev(
      compat.fixture.api,
      element,
      EVENT_TYPE.ON_CREATED,
      () => {
        state.update('written');
      },
      destructors,
    );
    expect(element.getAttribute('data-a')).toBe('a');
    expect(evaluations).toBe(1);

    await syncDom();
    expect(element.getAttribute('data-a')).toBe('written');
    expect(evaluations).toBe(2);
    destructors.forEach((destroy) => destroy());
  });
});

describe('a list is read once when it is created', () => {
  let fixture: DOMFixture;
  let saved: RuntimeConstants;
  let release: () => void;
  beforeEach(() => {
    saved = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    release = takeRenderingControl();
    tagsToRevalidate.clear();
    fixture = createDOMFixture();
  });
  afterEach(() => {
    release();
    tagsToRevalidate.clear();
    fixture.cleanup();
    runtime.EMBER_NATIVE = saved.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = saved.WITH_EMBER_INTEGRATION;
  });

  test('standalone: the source of an each is read once, and again when it changes', async () => {
    const items = cell([{ id: 1 }, { id: 2 }], 'items');
    let reads = 0;
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const topMarker = fixture.document.createComment('list top');
    fixture.container.appendChild(topMarker as never);
    new SyncListComponent<{ id: number }>(
      {
        tag: (() => {
          reads++;
          return items.value;
        }) as never,
        key: 'id',
        ctx: parent,
        ItemComponent: (item: { id: number }) => {
          const element = fixture.document.createElement('b');
          element.textContent = String(item.id);
          return [element as never];
        },
      },
      fixture.container as never,
      topMarker as never,
    );
    expect(fixture.container.textContent).toBe('12');
    expect(reads).toBe(1);

    items.update([{ id: 1 }, { id: 2 }, { id: 3 }]);
    await syncDom();
    expect(fixture.container.textContent).toBe('123');
    expect(reads).toBe(2);
  });
});
