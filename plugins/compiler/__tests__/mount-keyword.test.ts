/**
 * The Ember `{{mount}}` keyword.
 *
 * Under EMBER_NATIVE a content-position `{{mount name model=…}}` is a call of
 * the HOST's `$_mount([args], {named}, ctx)`, which renders the engine as a
 * child of `ctx` (the enclosing render context, like `{{outlet}}`). `$_mount`
 * is no export of gxt: `CompileResult.usedMount` tells the module assembler to
 * import it from the host's mount module, so a build that never writes the
 * keyword has none of the host's mount code. A binding named `mount` shadows
 * the keyword; in a value position the name is an ordinary helper name.
 *
 * Without EMBER_NATIVE nothing changes: compat lowers the keyword to an
 * `<ember-mount>` element, standalone gxt has no keyword.
 */
import { describe, test, expect } from 'vitest';
import { compile } from '../compile';
import { SYMBOLS, INTERNAL_HELPERS } from '../serializers/symbols';
import { isReportableRuntimeSymbol } from '../serializers';

const COMPAT = { IS_GLIMMER_COMPAT_MODE: true, WITH_EMBER_INTEGRATION: true, WITH_HELPER_MANAGER: true } as const;
const NATIVE = {
  ...COMPAT,
  WITH_MODIFIER_MANAGER: true,
  EMBER_NATIVE: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
  EMBER_OUTLET: true,
} as const;
const LOOSE = { ...NATIVE, EMBER_LOOSE_COMPONENTS: true } as const;

function ok(
  tpl: string,
  flags: Record<string, unknown>,
  options: { bindings?: string[]; strictMode?: boolean } = {},
) {
  const result = compile(tpl, {
    flags: flags as never,
    bindings: new Set(options.bindings ?? []),
    strictMode: options.strictMode,
  });
  expect(result.errors.map((e) => e.message), tpl).toEqual([]);
  return result;
}

describe('{{mount}} under EMBER_NATIVE', () => {
  test('symbol tables: $_mount is a reportable runtime symbol, $__mount a compile-time marker', () => {
    expect(SYMBOLS.MOUNT).toBe('$_mount');
    expect(INTERNAL_HELPERS.MOUNT).toBe('$__mount');
    expect(isReportableRuntimeSymbol('$_mount')).toBe(true);
  });

  test('a literal engine name: $_mount(["name"], {}, this)', () => {
    const r = ok('{{mount "blog"}}', NATIVE);
    expect(r.code).toContain('$_mount(["blog"], {}, this)');
    expect(r.usedMount).toBe(true);
    expect([...r.emittedSymbols]).toContain('$_mount');
    expect(r.code).not.toContain('ember-mount');
    expect(r.code).not.toContain('$__mount');
    expect(r.code).not.toContain('$_maybeHelper');
  });

  test('a bound name and a model are thunks, read by the host', () => {
    const r = ok('{{mount this.engineName model=this.post}}', NATIVE);
    expect(r.code).toMatch(/\$_mount\(\[\(\) => [^\]]*engineName[^\]]*\], \{ ?model: \(\) => [^}]*post[^}]* ?\}, this\)/);
    expect(r.usedMount).toBe(true);
    const literalModel = ok('{{mount "blog" model=(hash title="x")}}', NATIVE);
    expect(literalModel.code).toMatch(/\$_mount\(\["blog"\], \{ ?model: /);
  });

  test('every argument is passed as written (the host checks their number and names)', () => {
    expect(ok('{{mount}}', NATIVE).code).toContain('$_mount([], {}, this)');
    expect(ok('{{mount "a" "b"}}', NATIVE).code).toContain('$_mount(["a", "b"], {}, this)');
    expect(ok('{{mount "a" other=1}}', NATIVE).code).toMatch(/\$_mount\(\["a"\], \{ ?other: 1 ?\}, this\)/);
  });

  test('as the only child of an element it stays a child (no @textContent fold, no text binding)', () => {
    const r = ok('<div id="static">{{mount "blog"}}</div>', NATIVE);
    expect(r.code).toContain('$_mount(["blog"], {}, this)');
    expect(r.code).not.toContain('@textContent');
    expect(r.code).not.toMatch(/\(\) => \$_mount/);
  });

  test('inside a block the block context is the parent', () => {
    const inIf = ok('{{#if this.show}}{{mount "blog"}}{{/if}}', NATIVE);
    expect(inIf.code).toMatch(/\$_mount\(\["blog"\], \{\}, ctx\d+\)/);
    const inBlock = ok('<Layout>{{mount "blog"}}</Layout>', NATIVE, { bindings: ['Layout'] });
    expect(inBlock.code).toMatch(/\$_mount\(\["blog"\], \{\}, ctx\d+\)/);
  });

  test('a binding named mount shadows the keyword', () => {
    const viaLet = ok('{{#let this.x as |mount|}}{{mount}}{{/let}}', NATIVE);
    expect(viaLet.code).not.toContain('$_mount(');
    expect(viaLet.usedMount).toBe(false);
    const viaBinding = ok('{{mount "blog"}}', NATIVE, { bindings: ['mount'] });
    expect(viaBinding.code).not.toContain('$_mount(');
    expect(viaBinding.usedMount).toBe(false);
    const viaScope = compile('{{mount "blog"}}', {
      flags: NATIVE as never,
      lexicalScope: (name: string) => name === 'mount',
    });
    expect(viaScope.code).not.toContain('$_mount(');
    // the keyword applies again after the shadowing block closes
    const after = ok('{{#let this.x as |mount|}}{{mount}}{{/let}}{{mount "blog"}}', NATIVE);
    expect(after.code.match(/\$_mount\(/g)).toHaveLength(1);
  });

  test('strict and loose templates both take the keyword', () => {
    for (const strictMode of [true, false, undefined]) {
      const r = ok('{{mount "blog" model=this.post}}{{mount this.name}}', LOOSE, { strictMode });
      expect(r.code.match(/\$_mount\(/g), String(strictMode)).toHaveLength(2);
      expect(r.code).not.toContain('$_looseAppend');
      expect(r.code).not.toContain('$_maybeHelper');
      expect(r.usedMount).toBe(true);
    }
  });

  test('in a value position mount is a helper name, not the keyword', () => {
    for (const tpl of ['<p title={{mount "blog"}}></p>', '{{yield (mount "blog")}}']) {
      const loose = ok(tpl, LOOSE, { strictMode: false });
      expect(loose.code, tpl).toContain('$_maybeHelper("mount"');
      expect(loose.code).not.toContain('$_mount(');
      expect(loose.usedMount).toBe(false);
      const strict = compile(tpl, { flags: LOOSE as never, strictMode: true });
      expect(strict.errors.map((e) => e.message).join('\n'), tpl).toMatch(/not in scope: mount/);
    }
  });

  test('a template without the keyword does not use the host symbol', () => {
    const r = ok('<h1>{{this.title}}</h1>{{outlet}}', NATIVE);
    expect(r.usedMount).toBe(false);
    expect(r.code).not.toContain('$_mount');
  });
});

describe('{{mount}} without EMBER_NATIVE is unchanged', () => {
  const TEMPLATES = [
    '{{mount "blog"}}',
    '{{mount "blog" model=this.post}}',
    '<div>{{mount "blog"}}</div>',
    '{{#if this.show}}{{mount "blog"}}{{/if}}',
  ];
  // The output of each flag set, as the compiler emits it without the native
  // keyword (the 0.0.94 release).
  const EXPECTED: Record<string, readonly string[]> = {
    'gxt (default compat mode)': [
      '[/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], this)]',
      '[/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"], ["@model", () => this.post]], []], this)]',
      '[/*#__PURE__*/$_tag(\'div\', $_edp, this, [/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], this)])]',
      '[/*#__PURE__*/$_if(() => this.show, ctx0 => $_ucw(ctx1 => [$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], ctx1)], ctx0), ctx0 => [], this)]',
    ],
    'gxt (compat mode off)': [
      '[() => $_maybeHelper("mount", ["blog"], this)]',
      '[() => $_maybeHelper("mount", ["blog"], { model: this.post }, this)]',
      '[/*#__PURE__*/$_tag(\'div\', [[], [], [["1", () => $_maybeHelper("mount", ["blog"], this)]]], this)]',
      '[/*#__PURE__*/$_if(this.show, ctx0 => $_ucw(ctx1 => [() => $_maybeHelper("mount", ["blog"], ctx1)], ctx0), ctx0 => [], this)]',
    ],
    'ember compat': [
      '[/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], this)]',
      '[/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"], ["@model", $_argThunk(() => this.post, () => this, "post")]], []], this)]',
      '[/*#__PURE__*/$_tag(\'div\', $_edp, this, [/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], this)])]',
      '[/*#__PURE__*/$_if(((__r) => typeof __r === \'function\' ? __r : (() => this.show))(globalThis.__gxtGetCellOrFormula?.(this, "show")), ctx0 => $_ucw(ctx1 => [$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], ctx1)], ctx0), ctx0 => [], this)]',
    ],
    'ember compat + outlet': [
      '[/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], this)]',
      '[/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"], ["@model", $_argThunk(() => this.post, () => this, "post")]], []], this)]',
      '[/*#__PURE__*/$_tag(\'div\', $_edp, this, [/*#__PURE__*/$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], this)])]',
      '[/*#__PURE__*/$_if(((__r) => typeof __r === \'function\' ? __r : (() => this.show))(globalThis.__gxtGetCellOrFormula?.(this, "show")), ctx0 => $_ucw(ctx1 => [$_tag(\'ember-mount\', [[], [["data-engine", "blog"]], []], ctx1)], ctx0), ctx0 => [], this)]',
    ],
  };
  const FLAG_SETS: Record<string, Record<string, unknown>> = {
    'gxt (default compat mode)': { IS_GLIMMER_COMPAT_MODE: true },
    'gxt (compat mode off)': { IS_GLIMMER_COMPAT_MODE: false },
    'ember compat': COMPAT,
    'ember compat + outlet': { ...COMPAT, EMBER_OUTLET: true },
  };

  for (const [label, flags] of Object.entries(FLAG_SETS)) {
    test(`${label}: byte-identical output, no host symbol`, () => {
      const codes = TEMPLATES.map((tpl) => {
        const r = compile(tpl, { flags: flags as never });
        expect(r.usedMount).toBe(false);
        expect(r.code).not.toContain('$_mount');
        return r.code;
      });
      expect(codes).toEqual(EXPECTED[label]);
    });
  }

  test('compat lowers the keyword to an <ember-mount> element', () => {
    expect(compile('{{mount "blog"}}', { flags: COMPAT as never }).code).toContain('ember-mount');
  });
});
