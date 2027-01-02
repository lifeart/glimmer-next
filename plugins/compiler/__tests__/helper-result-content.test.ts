/**
 * The mark of a helper call in content position in an Ember compat build
 * (`contentCall`): `{{helper arg}}` and `{{(helper arg)}}` pass `true` after
 * the argument labels of `$_maybeHelper`, so the host's helper dispatch can
 * give the result as Glimmer appends it (a returned component or function is
 * text). A call that is the value of an attribute, an argument or another
 * call is not marked. The Ember native build's call and standalone gxt's are
 * what they are without the mark.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../compile';

const COMPAT = {
  IS_GLIMMER_COMPAT_MODE: true,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
} as const;
const NATIVE = { ...COMPAT, EMBER_NATIVE: true } as const;

function code(tpl: string, flags: Record<string, unknown>, bindings: string[] = []) {
  const result = compile(tpl, { flags: flags as never, bindings: new Set(bindings) });
  expect(result.errors).toHaveLength(0);
  return result.code;
}

// The `$_maybeHelper(…)` calls of `name` in the code, each to its closing paren.
function calls(source: string, name: string): string[] {
  const found: string[] = [];
  const head = `$_maybeHelper(${name},`;
  let from = source.indexOf(head);
  while (from !== -1) {
    let depth = 0;
    let end = from + '$_maybeHelper'.length;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      if (source[end] === ')' && --depth === 0) break;
    }
    found.push(source.slice(from, end + 1));
    from = source.indexOf(head, end);
  }
  return found;
}

const MARKED = /, (?:undefined|void 0), true\)$/;

describe('the content mark of a helper call', () => {
  const CONTENT = ['<p>{{fmt this.a}}</p>', '<p>{{(fmt this.a)}}</p>', '{{fmt a=this.a}}'];
  const VALUES = [
    '<p title={{fmt this.a}}></p>',
    '<p class="a {{fmt this.a}}"></p>',
    '<Foo @value={{fmt this.a}} />',
    '{{#let (fmt this.a) as |value|}}{{value}}{{/let}}',
    '{{#if (fmt this.a)}}yes{{/if}}',
  ];

  test('compat: a call in content position is marked', () => {
    for (const tpl of CONTENT) {
      const found = calls(code(tpl, COMPAT, ['fmt']), 'fmt');
      expect(found, tpl).toHaveLength(1);
      expect(found[0], tpl).toMatch(/, this, 0, (?:undefined|void 0), true\)$/);
    }
  });

  test('compat: a call that is a value is not marked', () => {
    for (const tpl of VALUES) {
      const found = calls(code(tpl, COMPAT, ['fmt', 'Foo']), 'fmt');
      expect(found, tpl).toHaveLength(1);
      expect(found[0], tpl).not.toMatch(MARKED);
    }
  });

  test('compat: the argument of a marked call is not marked', () => {
    const source = code('{{fmt (inner this.a)}}', COMPAT, ['fmt', 'inner']);
    expect(calls(source, 'fmt')[0]).toMatch(MARKED);
    expect(calls(source, 'inner')[0]).not.toMatch(MARKED);
  });

  test('native: no call is marked', () => {
    for (const tpl of [...CONTENT, ...VALUES]) {
      const found = calls(code(tpl, NATIVE, ['fmt', 'Foo']), 'fmt');
      expect(found, tpl).toHaveLength(1);
      expect(found[0], tpl).not.toMatch(MARKED);
      expect(found[0], tpl).toMatch(/, this, 0\)$/);
    }
    expect(code('{{neq this.a this.b}}', NATIVE)).not.toMatch(/(?:undefined|void 0), true\)/);
  });

  test('compat: a call of a binding in content position is marked after its site', () => {
    const found = calls(code('<p>{{fmt this.a}}</p>', COMPAT, ['fmt']), 'fmt');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/, \{\}, this, 0, (?:undefined|void 0), true\)$/);
  });

  test('compat: a call of a name in content position is marked, without a site', () => {
    const found = calls(code('<p>{{format this.a b=1}}</p>', COMPAT), '"format"');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /, \{ b: 1 \}, this, (?:undefined|void 0), (?:undefined|void 0), true\)$/
    );
  });

  test('standalone gxt: the call is unchanged', () => {
    const flags = { WITH_HELPER_MANAGER: true };
    const found = calls(code('<p>{{fmt this.a}}</p>', flags, ['fmt']), 'fmt');
    expect(found).toHaveLength(1);
    expect(found[0]).not.toMatch(MARKED);
  });
});
