/**
 * Ember template order (EMBER_TEMPLATE_ORDER): the content of a list is
 * evaluated in template order.
 *
 * gxt builds a list of content — a template's top level, an element's
 * children, a block — by calling its elements, components and blocks where the
 * list is built; a content mustache is a getter the list's consumer reads
 * afterwards. So `{{this.title}}<Child />` created `Child` before it read
 * `this.title`, where Glimmer reads `this.title` first (a child that writes
 * what its parent rendered is Ember's backtracking assertion).
 *
 * With the flag the compiler emits a content mustache that an item running
 * code follows as `$_eager(() => …)`: the runtime reads it in place, once, and
 * the consumer binds the getter it returns. Without the flag the output is
 * unchanged.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../../plugins/compiler/compile';
import { templateScopeNames } from '../../plugins/template-wrapper';
// Before any other runtime module: the harness binds a template's names to
// the main entry's exports.
import { COMPAT_FLAGS, compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { GXT_RUNTIME_SYMBOLS } from './runtime-scope';
import { $_eager } from './helpers/eager';
import { cell, getTracker, setTracker, type Cell } from './reactive';
import { syncDom } from './runtime';
import { COMPONENT_ID_PROPERTY, $template } from './shared';
import { cId } from './tree';

const COMPAT = { IS_GLIMMER_COMPAT_MODE: true, ...COMPAT_FLAGS };
const ORDERED = { ...COMPAT, EMBER_TEMPLATE_ORDER: true };
const NATIVE = { ...ORDERED, EMBER_NATIVE: true, EMBER_SELF: true, EMBER_PROPERTY_TAGS: true };

function code(tpl: string, flags: object, bindings: string[] = []) {
  const result = compile(tpl, { flags: flags as never, bindings: new Set(bindings) });
  expect(result.errors).toHaveLength(0);
  return result.code.split('/*#__PURE__*/').join('');
}

describe('EMBER_TEMPLATE_ORDER: emission', () => {
  test('a content mustache before a component is read in place', () => {
    expect(code('{{this.a}}<Child />', ORDERED, ['Child'])).toMatch(
      /^\[\$_eager\(\(\) => this\.a\), \$_c\(Child, /,
    );
  });

  test('a component a host resolves by its name is a component', () => {
    expect(code('{{this.a}}<Child />', ORDERED)).toContain(
      "[$_eager(() => this.a), $_tag('Child'",
    );
  });

  test('a mustache after the component stays a getter', () => {
    const out = code('<Child />{{this.a}}', ORDERED, ['Child']);
    expect(out).not.toContain('$_eager');
    expect(out).toMatch(/, \(\) => this\.a\]$/);
  });

  test('only the mustaches before the last item that runs code are read in place', () => {
    const out = code('{{this.a}}<Child />{{this.b}}', ORDERED, ['Child']);
    expect(out).toContain('$_eager(() => this.a)');
    expect(out).toMatch(/, \(\) => this\.b\]$/);
  });

  test('an element that only reads paths is no such item', () => {
    const out = code('{{this.a}}<p class={{this.c}}>{{this.b}}</p>', ORDERED);
    expect(out).not.toContain('$_eager');
  });

  test('an element holding a component is', () => {
    expect(code('{{this.a}}<p><Child /></p>', ORDERED, ['Child'])).toContain(
      "[$_eager(() => this.a), $_tag('p'",
    );
  });

  test('an element whose content calls a helper is', () => {
    expect(code('{{this.a}}<p>{{(hello)}}</p>', ORDERED, ['hello'])).toContain(
      '$_eager(() => this.a)',
    );
  });

  test('an element with a modifier is', () => {
    expect(code('{{this.a}}<p {{mod}}></p>', ORDERED, ['mod'])).toContain(
      '$_eager(() => this.a)',
    );
  });

  test("an element's children", () => {
    expect(code('<div>{{this.a}}<Child /></div>', ORDERED, ['Child'])).toMatch(
      /\[\$_eager\(\(\) => this\.a\), \$_c\(Child, /,
    );
  });

  test('a block is an item that runs code, and its content is a list', () => {
    expect(code('{{this.a}}{{#if this.c}}x{{/if}}', ORDERED)).toMatch(
      /^\[\$_eager\(\(\) => this\.a\), \$_if\(/,
    );
    expect(code('{{#if this.c}}{{this.a}}<Child />{{/if}}', ORDERED, ['Child'])).toMatch(
      /\[\$_eager\(\(\) => this\.a\), \$_c\(Child, /,
    );
    const row = code(
      '{{#each this.items as |item|}}{{item.name}}<Child />{{/each}}',
      ORDERED,
      ['Child'],
    );
    expect(row).toContain('$_eager(');
    expect(row.indexOf('$_eager(')).toBeLessThan(row.indexOf('$_c(Child'));
  });

  test('`{{yield}}` is an item that runs code', () => {
    expect(code('{{this.a}}{{yield}}', ORDERED)).toMatch(
      /^\[\$_eager\(\(\) => this\.a\), \$_slot\(/,
    );
  });

  test("a component's block", () => {
    expect(code('<Wrap>{{this.a}}<Child /></Wrap>', ORDERED, ['Wrap', 'Child'])).toMatch(
      /default: ctx\d+ => \[\$_eager\(\(\) => this\.a\), \$_c\(Child, /,
    );
  });

  test("a `{{#let}}` block's content is part of the list the block is in", () => {
    const inside = code('{{#let this.x as |y|}}{{y}}<Child />{{/let}}', ORDERED, ['Child']);
    expect(inside).toContain('$_eager(');
    expect(inside.indexOf('$_eager(')).toBeLessThan(inside.indexOf('$_c(Child'));

    const after = code('{{#let this.x as |y|}}{{y}}{{/let}}<Child />', ORDERED, ['Child']);
    expect(after).toContain('$_eager(');
    expect(after.indexOf('$_eager(')).toBeLessThan(after.indexOf('$_c(Child'));

    const before = code('{{this.a}}{{#let this.x as |y|}}<Child />{{/let}}', ORDERED, ['Child']);
    expect(before).toMatch(/^\[\$_eager\(\(\) => this\.a\), \.\.\./);

    expect(code('{{#let this.x as |y|}}{{y}}{{/let}}', ORDERED)).not.toContain('$_eager');
  });

  test('the block of a tag a host resolves is left to the host', () => {
    const block = code('<Parent>{{this.a}}<Child /></Parent>', ORDERED);
    expect(block).not.toContain('$_eager');
    expect(block).toContain("$_nt(() => $_tag('Child'");

    expect(code('<Parent><:head>{{this.a}}<Child /></:head></Parent>', ORDERED)).not.toContain(
      '$_eager',
    );
    expect(
      code('<Parent>{{#let this.x as |y|}}{{y}}<Child />{{/let}}</Parent>', ORDERED),
    ).not.toContain('$_eager');
  });

  test('the native dialect', () => {
    expect(code('{{this.a}}<Child />', NATIVE, ['Child'])).toMatch(
      /^\[\$_eager\(\(\) => \$__tag\(\$s, "a"\)\), /,
    );
  });

  test('flag off: the output is unchanged (guard)', () => {
    for (const tpl of [
      '{{this.a}}<Child />',
      '<div>{{this.a}}<Child /></div>',
      '{{#if this.c}}{{this.a}}<Child />{{/if}}',
      '{{this.a}}{{yield}}',
      '{{#let this.x as |y|}}{{y}}<Child />{{/let}}',
      '<Wrap>{{this.a}}<Child /></Wrap>',
    ]) {
      const off = code(tpl, COMPAT, ['Child', 'Wrap']);
      expect(off).not.toContain('$_eager');
      expect(code(tpl, { ...COMPAT, EMBER_TEMPLATE_ORDER: false }, ['Child', 'Wrap'])).toBe(off);
    }
    expect(code('{{this.a}}<Child />', COMPAT, ['Child'])).toMatch(
      /^\[\(\) => this\.a, \$_c\(Child, /,
    );
  });

  test('a template without a mustache before an item that runs code is unchanged', () => {
    // The table of the krausest benchmark: every mustache is the only content
    // of its element.
    const table =
      '<table class="table table-hover table-striped test-data"><tbody>' +
      '{{#each this.state.data as |row|}}' +
      '<tr class={{if (this.state.isSelected row) "danger"}}>' +
      '<td class="col-md-1">{{row.id}}</td>' +
      '<td class="col-md-4"><a data-test-select onclick={{fn this.state.select row}}>' +
      '{{row.label.current}}</a></td>' +
      '<td class="col-md-1"><a data-test-remove onclick={{fn this.state.remove row}}>' +
      '<span class="glyphicon glyphicon-remove" aria-hidden="true" /></a></td>' +
      '<td class="col-md-6" /></tr>' +
      '{{/each}}</tbody></table>';
    expect(code(table, ORDERED, ['fn'])).toBe(code(table, COMPAT, ['fn']));
    expect(code(table, NATIVE, ['fn'])).toBe(
      code(table, { ...NATIVE, EMBER_TEMPLATE_ORDER: false }, ['fn']),
    );
    expect(code('<h1>{{this.title}}</h1><Child @name={{this.name}} />', ORDERED, ['Child'])).toBe(
      code('<h1>{{this.title}}</h1><Child @name={{this.name}} />', COMPAT, ['Child']),
    );
  });

  test('`$_eager` is a name of the template scope only under the flag', () => {
    expect(templateScopeNames(ORDERED)).toContain('$_eager');
    expect(templateScopeNames(COMPAT)).not.toContain('$_eager');
    expect(typeof GXT_RUNTIME_SYMBOLS.$_eager).toBe('function');
  });
});

describe('$_eager', () => {
  function inFrame(read: () => unknown): Set<Cell> {
    const outer = getTracker();
    const frame = new Set<Cell>();
    setTracker(frame);
    try {
      read();
    } finally {
      setTracker(outer);
    }
    return frame;
  }

  test('reads its getter once, where it is called', () => {
    const state = cell('a');
    const calls: string[] = [];
    const read = $_eager(() => {
      calls.push(state.value);
      return state.value;
    });
    expect(calls).toEqual(['a']);
    expect(read()).toBe('a');
    expect(calls).toEqual(['a']);
  });

  test('later reads evaluate the getter', () => {
    let count = 0;
    const read = $_eager(() => ++count);
    expect(read()).toBe(1);
    expect(read()).toBe(2);
    expect(read()).toBe(3);
  });

  test('reads in a frame of its own', () => {
    const state = cell('a');
    let read!: () => string;
    const frame = inFrame(() => {
      read = $_eager(() => state.value);
    });
    expect(frame.has(state)).toBe(false);
    expect(read()).toBe('a');
  });

  test('the first read gives the reading frame the cells it read', () => {
    const state = cell('a');
    const read = $_eager(() => state.value);
    expect(inFrame(read).has(state)).toBe(true);
  });

  test('a cell it read that changed before the first read: the getter is evaluated', async () => {
    const state = cell('a');
    const other = cell(1);
    let count = 0;
    const kept = $_eager(() => {
      count++;
      return state.value;
    });
    other.update(2);
    expect(kept()).toBe('a');
    expect(count).toBe(1);

    const stale = $_eager(() => {
      count++;
      return state.value;
    });
    state.update('b');
    expect(inFrame(() => expect(stale()).toBe('b')).has(state)).toBe(true);
    expect(count).toBe(3);
    await syncDom();
  });

  test("its source is its getter's", () => {
    const getter = () => 'a';
    expect(String($_eager(getter))).toBe(String(getter));
  });

  test('what the getter throws is thrown where it is called', () => {
    const state = cell('a');
    const frame = inFrame(() => {
      expect(() =>
        $_eager(() => {
          void state.value;
          throw new Error('boom');
        }),
      ).toThrow('boom');
    });
    expect(frame.has(state)).toBe(false);
  });
});

describe('EMBER_TEMPLATE_ORDER: rendered order', () => {
  const compat = useEmberCompatRuntime();
  const order = { EMBER_TEMPLATE_ORDER: true };
  const text = () => compat.fixture.container.textContent;

  function component(template: string, created?: () => void) {
    const compiled = compileCompat(template, {}, order);
    return function TestComponent() {
      if (created) created();
      return { [COMPONENT_ID_PROPERTY]: cId(), [$template]: compiled };
    };
  }

  function parts() {
    const log: string[] = [];
    const mark = () => {
      log.push('text');
      return 'T';
    };
    const Child = component('C', () => log.push('child'));
    const Wrap = component('{{yield}}');
    return { log, bindings: { mark, Child, Wrap } };
  }

  for (const [label, tpl] of [
    ['at the top level of a template', '{{(mark)}}<Child />'],
    ['in an element', '<div>{{(mark)}}<Child /></div>'],
    ['in an element after the mustache', '{{(mark)}}<div><Child /></div>'],
    ['in a block', '{{#if this.yes}}{{(mark)}}<Child />{{/if}}'],
    ["in a component's block", '<Wrap>{{(mark)}}<Child /></Wrap>'],
    ['in a `{{#let}}` block', '{{#let this.yes as |yes|}}{{(mark)}}<Child />{{/let}}'],
  ] as const) {
    test(`a mustache is read before a later component is created: ${label}`, () => {
      const { log, bindings } = parts();
      compat.render(compileCompat(tpl, bindings, order), { yes: true });
      expect(log).toEqual(['text', 'child']);
      expect(text()).toBe('TC');
    });
  }

  test('a component before the mustache is created first', () => {
    const { log, bindings } = parts();
    compat.render(compileCompat('<Child />{{(mark)}}', bindings, order));
    expect(log).toEqual(['child', 'text']);
    expect(text()).toBe('CT');
  });

  test('flag off: the component is created first (guard)', () => {
    const { log, bindings } = parts();
    compat.render(compileCompat('{{(mark)}}<Child />', bindings));
    expect(log).toEqual(['child', 'text']);
    expect(text()).toBe('TC');
  });

  test('the mustache is evaluated once and follows its cells', async () => {
    const { bindings } = parts();
    const state = cell('a');
    const calls: string[] = [];
    const hello = (value: string) => {
      calls.push(value);
      return `[${value}]`;
    };
    compat.render(
      compileCompat('{{(hello state.value)}}<Child />', { ...bindings, hello, state }, order),
    );
    expect(text()).toBe('[a]C');
    expect(calls).toEqual(['a']);

    state.update('b');
    await syncDom();
    expect(text()).toBe('[b]C');
    expect(calls).toEqual(['a', 'b']);
  });

  test('a component that writes what the mustache read: the mustache shows what it wrote', async () => {
    const state = cell('a');
    const Writer = component('C', () => state.update('b'));
    compat.render(compileCompat('{{state.value}}<Writer />', { state, Writer }, order));
    await syncDom();
    expect(text()).toBe('bC');

    state.update('c');
    await syncDom();
    expect(text()).toBe('cC');
  });
});
