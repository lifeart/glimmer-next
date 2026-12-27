/**
 * Ember's keyword helpers `mut`, `readonly` and `unbound` (EMBER_KEYWORDS).
 *
 * With the flag a free keyword is a call of a helper of the HOST, through
 * `$_maybeHelper` like any helper call: `$_readonly`, `$_unbound`, and for
 * `(mut path)` one of four, by the form of the path (`$_mut` with a getter of
 * the path, `$_mutGet` with an object and a key) and by where it stands (the
 * first argument of `fn` gets `$_set` / `$_setGet`, whose value is a function
 * that sets the path). `CompileResult.usedKeywords` names the helpers a
 * template calls, so the module assembler imports them from the host's
 * keyword module. A binding of the keyword's name shadows it.
 *
 * Without the flag nothing changes: the names `"mut"`, `"__mutGet"`,
 * `"readonly"` and `"unbound"`, and the compat build's wrapper of `unbound`.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../compile';
import { KEYWORD_HELPERS, SYMBOLS } from '../serializers/symbols';

const NATIVE = {
  IS_GLIMMER_COMPAT_MODE: true,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  EMBER_NATIVE: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
  EMBER_OUTLET: true,
  EMBER_LOOSE_COMPONENTS: true,
} as const;
const KEYWORDS = { ...NATIVE, EMBER_KEYWORDS: true } as const;

function ok(
  tpl: string,
  flags: Record<string, unknown> = KEYWORDS,
  options: { bindings?: string[]; strictMode?: boolean } = {},
) {
  const result = compile(tpl, {
    flags: flags as never,
    bindings: new Set(options.bindings ?? ['Foo']),
    strictMode: options.strictMode,
  });
  expect(result.errors.map((e) => e.message), tpl).toEqual([]);
  return result;
}

describe('mut, readonly and unbound under EMBER_KEYWORDS', () => {
  test('the helpers are names of the host, not runtime symbols of gxt', () => {
    expect(KEYWORD_HELPERS).toEqual({
      MUT: '$_mut',
      SET: '$_set',
      MUT_GET: '$_mutGet',
      SET_GET: '$_setGet',
      READONLY: '$_readonly',
      UNBOUND: '$_unbound',
    });
    const symbols = Object.values(SYMBOLS) as string[];
    for (const name of Object.values(KEYWORD_HELPERS)) {
      expect(symbols).not.toContain(name);
    }
  });

  test('(mut this.path) as a value: $_mut with a getter of the path and its text', () => {
    const r = ok('<Foo @value={{mut this.person.name}} />');
    expect(r.code).toContain('$_maybeHelper($_mut, [');
    expect(r.code).toContain('"this.person.name"]');
    expect(r.code).not.toContain('"mut"');
    expect(r.usedKeywords).toEqual(['$_mut']);

    const arg = ok('<Foo @value={{mut @value}} @other={{foo (mut @person.name)}} />', KEYWORDS, {
      bindings: ['Foo', 'foo'],
    });
    expect(arg.code).toContain('"@value"]');
    expect(arg.code).toContain('"@person.name"]');
    expect(arg.code.match(/\$_maybeHelper\(\$_mut, \[/g)).toHaveLength(2);
    expect(arg.usedKeywords).toEqual(['$_mut']);
  });

  test('(mut path) as the first argument of the keyword fn: $_set', () => {
    const r = ok('<button {{on "click" (fn (mut this.isOpen) true)}}></button>');
    expect(r.code).toContain('$__fn($_maybeHelper($_set, [');
    expect(r.code).toContain('"this.isOpen"]');
    expect(r.code).not.toContain('$_mut');
    expect(r.usedKeywords).toEqual(['$_set']);

    const mustache = ok('<Foo @onChange={{fn (mut this.value)}} />');
    expect(mustache.code).toContain('$_maybeHelper($_set, [');
    expect(mustache.usedKeywords).toEqual(['$_set']);
  });

  test('a binding named fn takes the function as the keyword does', () => {
    const r = ok('<button {{on "click" (fn (mut this.count) 5)}}></button>', KEYWORDS, {
      bindings: ['on', 'fn'],
    });
    expect(r.code).toContain('$_maybeHelper(fn, [');
    expect(r.code).toContain('$_maybeHelper($_set, [');
    expect(r.usedKeywords).toEqual(['$_set']);
  });

  test('only the first argument of fn, written there, is the function', () => {
    const second = ok('<Foo @go={{fn this.go (mut this.value)}} />');
    expect(second.usedKeywords).toEqual(['$_mut']);

    const nested = ok('<Foo @go={{fn (foo (mut this.value)) 1}} />', KEYWORDS, {
      bindings: ['Foo', 'foo'],
    });
    expect(nested.usedKeywords).toEqual(['$_mut']);

    const other = ok('<Foo @go={{foo (mut this.value)}} />', KEYWORDS, { bindings: ['Foo', 'foo'] });
    expect(other.usedKeywords).toEqual(['$_mut']);

    const both = ok('<Foo @go={{fn (mut this.a) (mut this.b)}} />');
    expect(both.usedKeywords).toEqual(['$_mut', '$_set']);
  });

  test('a path that starts at a variable: $_mutGet / $_setGet with the variable and the rest of the path', () => {
    const row = ok(
      '{{#each this.items as |item|}}<Foo @done={{mut item.done}} @set={{fn (mut item.done) true}} />{{/each}}',
    );
    expect(row.code).toContain('$_maybeHelper($_mutGet, [');
    expect(row.code).toContain('$_maybeHelper($_setGet, [');
    expect(row.code).toMatch(/=>\s*item\b/);
    expect(row.code).toContain('"done"]');
    expect(row.code).not.toContain('__mutGet');
    expect(row.usedKeywords).toEqual(['$_mutGet', '$_setGet']);

    const lexical = ok('<Foo @set={{fn (mut state.a.b) 1}} />', KEYWORDS, {
      bindings: ['Foo', 'state'],
    });
    expect(lexical.code).toMatch(/=>\s*state\b/);
    expect(lexical.code).toContain('"a.b"]');
    expect(lexical.usedKeywords).toEqual(['$_setGet']);
  });

  test('(mut (get object key)): the object and the key', () => {
    const r = ok('<Foo @value={{mut (get this.source this.key)}} />', KEYWORDS, {
      bindings: ['Foo', 'get'],
    });
    expect(r.code).toContain('$_maybeHelper($_mutGet, [');
    expect(r.code).not.toContain('$_maybeHelper(get,');
    expect(r.usedKeywords).toEqual(['$_mutGet']);
  });

  test('what is no path is passed to $_mut as it is: the host refuses it', () => {
    const literal = ok('<Foo @value={{mut "text"}} />');
    expect(literal.code).toContain('$_maybeHelper($_mut, ["text"]');

    const param = ok('{{#each this.items as |item|}}<Foo @value={{mut item}} />{{/each}}');
    expect(param.code).toContain('$_maybeHelper($_mut, [');
    expect(param.usedKeywords).toEqual(['$_mut']);

    const call = ok('<Foo @value={{mut (foo this.a)}} />', KEYWORDS, { bindings: ['Foo', 'foo'] });
    expect(call.code).toContain('$_maybeHelper($_mut, [');
    expect(call.code).toContain('$_maybeHelper(foo, [');
  });

  test('readonly and unbound are calls of $_readonly and $_unbound', () => {
    const r = ok(
      '<Foo @a={{readonly this.name}} @b={{unbound this.name}} />{{unbound this.name}}{{if (unbound this.c) "y" "n"}}',
    );
    expect(r.code.match(/\$_maybeHelper\(\$_readonly, \[/g)).toHaveLength(1);
    expect(r.code.match(/\$_maybeHelper\(\$_unbound, \[/g)).toHaveLength(3);
    expect(r.code).not.toContain('__gxtUnboundEval');
    expect(r.code).not.toContain('__ubCache');
    expect(r.code).not.toContain('"readonly"');
    expect(r.code).not.toContain('"unbound"');
    expect(r.usedKeywords).toEqual(['$_readonly', '$_unbound']);
  });

  test('a binding of the name shadows the keyword', () => {
    const letBound = ok('{{#let this.f as |mut|}}<Foo @value={{mut this.name}} />{{/let}}');
    expect(letBound.usedKeywords).toEqual([]);
    expect(letBound.code).not.toContain('$_mut');

    const lexical = ok('<Foo @a={{readonly this.name}} @b={{unbound this.name}} />', KEYWORDS, {
      bindings: ['Foo', 'readonly', 'unbound'],
    });
    expect(lexical.usedKeywords).toEqual([]);
    expect(lexical.code).toContain('$_maybeHelper(readonly, [');
    expect(lexical.code).toContain('$_maybeHelper(unbound, [');
    expect(lexical.code).not.toContain('__gxtUnboundEval');
  });

  test('the keywords are in scope in a strict-mode template, and are no append by name in a loose one', () => {
    const tpl =
      '{{mut this.a}}{{readonly this.b}}{{unbound this.c}}<button {{on "click" (fn (mut this.a) 1)}}></button>';
    const strict = ok(tpl, KEYWORDS, { bindings: ['on'], strictMode: true });
    expect(strict.usedKeywords).toEqual(['$_mut', '$_set', '$_readonly', '$_unbound']);

    const loose = ok(tpl, KEYWORDS, { bindings: [], strictMode: false });
    expect(loose.usedKeywords).toEqual(['$_mut', '$_set', '$_readonly', '$_unbound']);
    expect(loose.code).not.toContain('$_looseAppend');

    const withoutFlag = compile(tpl, {
      flags: NATIVE as never,
      bindings: new Set(['on']),
      strictMode: true,
    });
    expect(withoutFlag.errors.map((e) => e.message)).toContain(
      'Attempted to resolve a helper in a strict mode template, but that value was not in scope: mut',
    );
  });

  test('without the flag the output is the one before it', () => {
    const tpl =
      '<Foo @a={{mut this.name}} @b={{mut state.name}} @c={{readonly this.name}} @d={{unbound this.name}} @e={{fn (mut this.name) 1}} />';
    const off = ok(tpl, NATIVE, { bindings: ['Foo', 'state'] });
    expect(off.usedKeywords).toEqual([]);
    expect(off.code).toContain('$_maybeHelper("mut", [');
    expect(off.code).toContain('$_maybeHelper("__mutGet", [');
    expect(off.code).toContain('$_maybeHelper("readonly", [');
    expect(off.code).toContain('globalThis.__gxtUnboundEval(__ubCache,');
    expect(off.code).not.toContain('$_mut');
    expect(off.code).not.toContain('$_set');
    expect(off.code).toBe(ok(tpl, { ...NATIVE, EMBER_KEYWORDS: false }, { bindings: ['Foo', 'state'] }).code);
  });
});
