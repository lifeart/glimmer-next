/**
 * A component invoked by name is not the root of a static block.
 *
 * In an Ember loose-mode template, `<Row />` is the component the host
 * registers as `row`: the element visitor lowers the tag to that name and
 * marks the node `byName`. The static-block fast path of `{{#each}}` takes a
 * row that is a single plain element and emits its markup for `cloneNode`
 * (`$_blk`). It told an element by its tag alone, so a component whose
 * registry name has no dash (`row`, `line`, `card`) was taken for one: the
 * runtime built `<row @item="[object Object]"></row>` for each item and never
 * invoked the component. Outside an `{{#each}}`, and with a name that has a
 * dash (`x-row`), the invocation was right.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../compile';

const LOOSE = {
  IS_GLIMMER_COMPAT_MODE: true,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  EMBER_NATIVE: true,
  EMBER_LOOSE_COMPONENTS: true,
} as const;

function loose(tpl: string) {
  const result = compile(tpl, { flags: LOOSE as never, strictMode: false });
  expect(result.errors).toHaveLength(0);
  return result.code;
}

describe('a by-name component in an {{#each}} row is no static block', () => {
  test('a name without a dash is invoked, not cloned as an element', () => {
    for (const [tag, name] of [
      ['Row', 'row'],
      ['Line', 'line'],
    ] as const) {
      const code = loose(`{{#each this.items as |item|}}<${tag} @item={{item}} />{{/each}}`);
      expect(code).toMatch(new RegExp(`\\$_c\\(['"]${name}['"]`));
      expect(code).not.toContain('$_blk(');
      expect(code).not.toContain(`<${name}`);
    }
  });

  test('nor when it is inside the element that is the row', () => {
    const code = loose('{{#each this.items as |item|}}<li><Row @item={{item}} /></li>{{/each}}');
    expect(code).toMatch(/\$_c\(['"]row['"]/);
    expect(code).not.toContain('$_blk(');
  });

  test('a name with a dash is invoked, as before', () => {
    const code = loose('{{#each this.items as |item|}}<XRow @item={{item}} />{{/each}}');
    expect(code).toMatch(/\$_c\(['"]x-row['"]/);
    expect(code).not.toContain('$_blk(');
  });

  test('an element written with that tag is still a static block', () => {
    const code = loose('{{#each this.items as |item|}}<row></row>{{/each}}');
    expect(code).toContain('$_blk("<row></row>"');
    expect(code).not.toMatch(/\$_c\(['"]row['"]/);
  });
});
