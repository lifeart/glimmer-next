/**
 * The tag path of a dynamic component under the Ember native flags
 * (EMBER_PROPERTY_TAGS): its member segments are read through the
 * property-tag tap, as the paths of a template's values are.
 *
 * `{{component this.value}}` and `<this.value />` compiled to
 * `$_dc(() => $s.value, …)`: a plain member read. A property that is not
 * tracked consumes no tag when it is read that way, so the invocation rendered
 * the component of the first value for good: `set(this, 'value', Other)`
 * dirties the property's tag, which nothing had consumed. Glimmer's invocation
 * reads the path through a reference, which consumes the tag of each member.
 * The same holds for a path of a block param (`<item.component />` in an
 * `{{#each}}` row) and of a `{{#let}}` name.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../compile';

const COMPAT = {
  IS_GLIMMER_COMPAT_MODE: true,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
} as const;
const NATIVE = {
  ...COMPAT,
  EMBER_NATIVE: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
} as const;

function code(tpl: string, flags: Record<string, unknown>) {
  const result = compile(tpl, { flags: flags as never });
  expect(result.errors).toHaveLength(0);
  return result.code;
}

describe('EMBER_PROPERTY_TAGS: the tag path of a dynamic component is tapped', () => {
  test('{{component this.value}} and <this.value /> tap the property', () => {
    for (const tpl of ['{{component this.value name=this.name}}', '<this.value @name={{this.name}} />']) {
      const c = code(tpl, NATIVE);
      expect(c).toContain('$_dc(() => $__tag($s, "value"), ');
      expect(c).not.toContain('$s.value');
    }
  });

  test('the block form taps it too', () => {
    const c = code('{{#component this.value}}text{{/component}}', NATIVE);
    expect(c).toContain('$_dc(() => $__tag($s, "value"), ');
  });

  test('every member of a deeper path is tapped', () => {
    const c = code('<this.model.component />', NATIVE);
    expect(c).toContain('$_dc(() => $__tag($__tag($s, "model"), "component"), ');
  });

  test('an argument is read as it is, the members of its value are tapped', () => {
    expect(code('<@model.component />', NATIVE)).toContain(
      '$_dc(() => $__tag($a.model, "component"), '
    );
    expect(code('<@my-model.component />', NATIVE)).toContain(
      '$_dc(() => $__tag($a["my-model"], "component"), '
    );
    expect(code('<@component />', NATIVE)).toContain('$_dc(() => $a.component, ');
  });

  test('a path of a block param is tapped, in both forms', () => {
    const c = code(
      '{{#each this.items as |item|}}<item.component />{{component item.component}}{{/each}}',
      NATIVE
    );
    expect(c).not.toMatch(/\$_dc\(\(\) => item[^,]*\.component,/);
    expect(c.match(/\$_dc\(\(\) => \$__tag\([^,]*\bitem\b[^,]*, "component"\), /g)).toHaveLength(2);
  });

  test('a path of a {{#let}} name is tapped', () => {
    const c = code('{{#let this.model as |m|}}<m.component />{{/let}}', NATIVE);
    expect(c).not.toMatch(/\$_dc\(\(\) => m[^,]*\.component,/);
    expect(c).toMatch(/\$_dc\(\(\) => \$__tag\(m\(\), "component"\), /);
  });

  test('a path whose head is not in scope stays as it is written', () => {
    expect(code('<foo.bar />', NATIVE)).toContain('$_dc(() => foo.bar, ');
  });

  test('the tag path stays the debug label', () => {
    expect(code('<this.value />', NATIVE)).toMatch(
      /\$_dc\(\(\) => \$__tag\(\$s, "value"\), .*, this, undefined, "this\.value"\)/
    );
  });

  test('without the flag the path is a plain member read', () => {
    const c = code('<this.value /><@model.component />', COMPAT);
    expect(c).toContain('$_dc(() => this.value, ');
    expect(c).toContain('$_dc(() => $a.model.component, ');
    expect(c).not.toContain('$__tag');
  });
});
