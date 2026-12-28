import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult, type TransformOptions } from './test';
import { compileTemplateSource } from './runtime-compiler';
import { defaultFlags } from './flags';

/**
 * AOT: under EMBER_KEYWORDS a module whose templates call `mut`, `readonly`
 * or `unbound` imports the host's helpers from the host's keyword module (the
 * `keywordRuntime` option; the compiler's ground truth
 * `CompileResult.usedKeywords`). No other module imports them, and they are
 * no exports of gxt, so the host's keyword code is in no build that writes
 * none of the keywords.
 */
const HOST = '@host/keywords';
const preprocessor = new Preprocessor();
const flags = {
  ...defaultFlags(),
  ASYNC_COMPILE_TRANSFORMS: false,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  FORCE_SYNC_LIST: true,
  EMBER_NATIVE: true,
  EMBER_OUTLET: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
  EMBER_LOOSE_COMPONENTS: true,
  EMBER_KEYWORDS: true,
};

function compileGjs(
  gjs: string,
  options: TransformOptions = { keywordRuntime: { import: HOST } },
  mode: 'development' | 'production' = 'production',
  compileFlags: typeof flags = flags,
): string {
  const pre = preprocessor.process(gjs, { filename: 'app.gjs' }).code;
  return (transform(pre, 'app.gjs', mode, false, compileFlags, gjs, options) as TransformResult).code;
}

const mainImports = (code: string): string =>
  (code.match(/import\s*\{[^}]*\}\s*from\s*['"]@lifeart\/gxt['"]/g) ?? []).join('\n');

describe('AOT keyword helper import (EMBER_KEYWORDS)', () => {
  test('a module that calls a keyword imports the helpers it calls from the host module', () => {
    for (const mode of ['production', 'development'] as const) {
      const code = compileGjs(
        `import { on } from '@ember/modifier';
export default <template><button {{on "click" (fn (mut this.isOpen) true)}}>{{readonly @label}}</button></template>;`,
        { keywordRuntime: { import: HOST } },
        mode,
      );
      expect(code.split(`import { $_readonly, $_set } from "${HOST}";`)).toHaveLength(2);
      expect(code).toContain('$_maybeHelper($_set, [');
      expect(code).toContain('$_maybeHelper($_readonly, [');
      expect(mainImports(code)).not.toContain('$_set');
      expect(mainImports(code)).not.toContain('$_readonly');
    }
  });

  test('one import for a module with several templates, with each helper once', () => {
    const code = compileGjs(
      `const A = <template>{{unbound @a}}{{readonly @b}}</template>;
const B = <template>{{readonly @c}}<i title={{mut @d}}></i></template>;
export { A, B };`,
    );
    expect(code.split(`import { $_mut, $_readonly, $_unbound } from "${HOST}";`)).toHaveLength(2);
    expect(code.split(`from "${HOST}"`)).toHaveLength(2);
  });

  test('a module that calls none of the keywords, or shadows them, does not import the module', () => {
    for (const tpl of [
      `export default <template><h1>{{@title}}</h1></template>;`,
      `export default <template>{{#let @x as |readonly|}}{{readonly}}{{/let}}</template>;`,
      `const unbound = (value) => value;
export default <template>{{unbound @title}}</template>;`,
    ]) {
      const code = compileGjs(tpl);
      expect(code, tpl).not.toContain(HOST);
      expect(code).not.toContain('__gxtUnboundEval');
    }
  });

  test('a precompileTemplate call that calls a keyword imports the helper too, strict or loose', () => {
    const source = `import { precompileTemplate } from '@ember/template-compilation';
export const Loose = precompileTemplate('{{x-child value=(mut this.name)}}');
export const Strict = precompileTemplate('<Child @value={{unbound @name}} />', {
  strictMode: true,
  scope: () => ({ Child }),
});
`;
    const code = (
      transform(source, '/app/t.js', 'production', false, flags, source, {
        precompileOnly: true,
        keywordRuntime: { import: HOST },
      }) as TransformResult
    ).code;
    expect(code.split(`import { $_mut, $_unbound } from "${HOST}";`)).toHaveLength(2);
    expect(code).toContain('$_maybeHelper($_mut, [');
    expect(code).toContain('$_maybeHelper($_unbound, [');
  });

  test('without the option a module that calls a keyword is a compile error', () => {
    expect(() => compileGjs(`export default <template>{{readonly @a}}</template>;`, {})).toThrow(
      /keywordRuntime: \{ import: '<module>' \}/,
    );
    expect(() => compileGjs(`export default <template>{{@a}}</template>;`, {})).not.toThrow();
  });

  test('without the flag a module imports nothing and keeps the names', () => {
    const code = compileGjs(
      `export default <template>{{readonly @a}}</template>;`,
      { keywordRuntime: { import: HOST } },
      'production',
      { ...flags, EMBER_KEYWORDS: false },
    );
    expect(code).not.toContain(HOST);
    expect(code).toContain('$_maybeHelper("readonly", [');
  });

  test('a runtime host gets the helpers a template calls in hostNames', () => {
    const used = compileTemplateSource('{{readonly this.a}}<Foo @set={{fn (mut this.b) 1}} />', {
      flags,
      bindings: new Set(['Foo']),
    });
    expect(used.errors).toEqual([]);
    expect(used.hostNames).toEqual(['$_set', '$_readonly']);
    expect(used.scopeNames).not.toContain('$_readonly');
    expect(used.scopeNames).not.toContain('$_set');

    const none = compileTemplateSource('{{this.a}}', { flags });
    expect(none.hostNames).toEqual([]);
  });
});
