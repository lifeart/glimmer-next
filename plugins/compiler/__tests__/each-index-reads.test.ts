/**
 * The index of an `{{#each … as |item index|}}` row.
 *
 * A row gets its position as a plain number unless its list asks for an index
 * cell (the 6th `$_each` argument, `hasIndex`): only then does the runtime make
 * a per-row formula that follows the row when it moves. The compiler asks for
 * it when the emitted row body reads the index, and makes each of those reads a
 * read of the cell (`index` → `index.value`).
 *
 * The emitted code is what is searched, so a read counts wherever the template
 * makes it — as content, in an attribute or an argument, as a `{{yield}}`
 * param, as the value of a `{{#let}}` — and a name declared inside the row (a
 * nested `{{#each}}`'s index, a component's block param, a `{{#let}}` binding)
 * shadows the index for its own scope.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../compile';

const DIALECTS: Record<string, Record<string, boolean>> = {
  standalone: {
    IS_GLIMMER_COMPAT_MODE: false,
    WITH_EMBER_INTEGRATION: false,
    WITH_HELPER_MANAGER: false,
    WITH_MODIFIER_MANAGER: false,
  },
  'Ember compat': {
    IS_GLIMMER_COMPAT_MODE: true,
    WITH_EMBER_INTEGRATION: true,
    WITH_HELPER_MANAGER: true,
    WITH_MODIFIER_MANAGER: true,
  },
  'Ember native': {
    IS_GLIMMER_COMPAT_MODE: true,
    WITH_EMBER_INTEGRATION: true,
    WITH_HELPER_MANAGER: true,
    WITH_MODIFIER_MANAGER: true,
    FORCE_SYNC_LIST: true,
    EMBER_IN_ELEMENT: true,
    EMBER_NATIVE: true,
    EMBER_SELF: true,
    EMBER_PROPERTY_TAGS: true,
  },
};

// The `hasIndex` argument of a `$_each` call: `…, key, ctx, inverseFn, true)`.
const HAS_INDEX = /, null, true\)/g;
const asksForIndexCell = (code: string) => (code.match(HAS_INDEX) ?? []).length;

for (const [dialect, flags] of Object.entries(DIALECTS)) {
  describe(`the reads of an {{#each}} index (${dialect})`, () => {
    const emit = (template: string) => {
      const result = compile(template, {
        flags,
        bindings: new Set(['hash', 'List', 'Panel']),
      });
      expect(result.errors).toHaveLength(0);
      return result.code;
    };

    test('a yielded index is read from the index cell', () => {
      const code = emit('{{#each @items as |item index|}}{{yield item index}}{{/each}}');
      expect(code).toContain('$_slot("default", () => [item, index.value]');
      expect(asksForIndexCell(code)).toBe(1);
    });

    test('yielded to a named block, and from an {{#if}} of the row', () => {
      const named = emit('{{#each @items as |item index|}}{{yield item index to="row"}}{{/each}}');
      expect(named).toContain('$_slot("row", () => [item, index.value]');
      expect(asksForIndexCell(named)).toBe(1);

      const nested = emit(
        '{{#each @items as |item index|}}{{#if @shown}}{{yield item index}}{{/if}}{{/each}}',
      );
      expect(nested).toContain('() => [item, index.value]');
      expect(asksForIndexCell(nested)).toBe(1);
    });

    test('an index inside a yielded helper call', () => {
      const code = emit(
        '{{#each @items as |item index|}}{{yield (hash item=item index=index)}}{{/each}}',
      );
      expect(code).toContain('() => index.value');
      // the hash key is not a read
      expect(code).toContain('index: ');
      expect(asksForIndexCell(code)).toBe(1);
    });

    test('an index bound by {{#let}}', () => {
      const code = emit(
        '{{#each @items as |item index|}}{{#let index as |position|}}{{position}}{{/let}}{{/each}}',
      );
      expect(code).toContain('let position = () => index.value');
      expect(asksForIndexCell(code)).toBe(1);
    });

    test('a row that does not read its index gets a number', () => {
      for (const template of [
        '{{#each @items as |item index|}}{{yield item}}{{/each}}',
        '{{#each @items as |item index|}}<li>{{item.index}}</li>{{/each}}',
        '{{#each @items as |item index|}}<Panel @index="index" index={{item}} />{{/each}}',
        '{{#each @items as |item|}}{{yield item}}{{/each}}',
      ]) {
        const code = emit(template);
        expect(code).not.toContain('index.value');
        expect(asksForIndexCell(code)).toBe(0);
      }
    });

    test('a nested {{#each}} index of the same name is the inner row\'s', () => {
      const inner = emit(
        '{{#each @rows as |row index|}}{{#each row.cells as |cell index|}}{{index}}{{/each}}{{/each}}',
      );
      expect(inner).toContain('index.value');
      expect(inner).not.toContain('index.value.value');
      // only the inner list asks for an index cell
      expect(asksForIndexCell(inner)).toBe(1);

      const both = emit(
        '{{#each @rows as |row index|}}{{index}}{{#each row.cells as |cell index|}}{{index}}{{/each}}{{/each}}',
      );
      expect(both).not.toContain('index.value.value');
      expect(asksForIndexCell(both)).toBe(2);
    });

    test('a {{#let}} binding of the same name shadows the index', () => {
      const code = emit(
        '{{#each @items as |item index|}}{{#let item.name as |index|}}{{index}}{{/let}}{{/each}}',
      );
      expect(code).not.toContain('index.value');
      expect(asksForIndexCell(code)).toBe(0);
    });

    test('a block param of the same name shadows the index', () => {
      const code = emit(
        '{{#each @items as |item index|}}<List as |index|>{{index}}</List>{{/each}}',
      );
      expect(code).not.toContain('index.value');
      expect(asksForIndexCell(code)).toBe(0);

      const outside = emit(
        '{{#each @items as |item index|}}<List @at={{index}} as |index|>{{index}}</List>{{/each}}',
      );
      expect((outside.match(/index\.value/g) ?? []).length).toBe(1);
      expect(asksForIndexCell(outside)).toBe(1);
    });
  });
}
