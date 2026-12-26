import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult, type TransformOptions } from './test';
import { compileTemplateSource } from './runtime-compiler';
import { defaultFlags } from './flags';
import { SYMBOLS, MOUNT_SYMBOL } from './symbols';
import { templateScopeNames } from './template-wrapper';

/**
 * AOT: under EMBER_NATIVE a module whose templates use the Ember `{{mount}}`
 * keyword imports the host's `$_mount` from the host's mount module (the
 * `mountRuntime` option; the compiler's ground truth `CompileResult.usedMount`).
 * No other module imports it, and it is no export of gxt, so the host's mount
 * code is in no build that never writes the keyword.
 */
const HOST = '@host/engine/mount';
const HOST_IMPORT = `import { $_mount } from "${HOST}";`;
const preprocessor = new Preprocessor();
const nativeFlags = {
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
};
const compatFlags = {
  ...defaultFlags(),
  ASYNC_COMPILE_TRANSFORMS: false,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
};

function compileGjs(
  gjs: string,
  flags: typeof nativeFlags | typeof compatFlags = nativeFlags,
  options: TransformOptions = { mountRuntime: { import: HOST } },
  mode: 'development' | 'production' = 'production',
): string {
  const pre = preprocessor.process(gjs, { filename: 'app.gjs' }).code;
  return (transform(pre, 'app.gjs', mode, false, flags, gjs, options) as TransformResult).code;
}

describe('AOT {{mount}} import (EMBER_NATIVE)', () => {
  test('a module that uses the keyword imports $_mount from the host module and calls it', () => {
    for (const mode of ['production', 'development'] as const) {
      const code = compileGjs(
        `export default <template><div>{{mount "blog" model=@model}}</div></template>;`,
        nativeFlags,
        { mountRuntime: { import: HOST } },
        mode,
      );
      expect(code.split(HOST_IMPORT)).toHaveLength(2);
      expect(code).toMatch(/\$_mount\(\["blog"\], \{\s*model: /);
      const mainImports = code.match(/import\s*\{[^}]*\}\s*from\s*['"]@lifeart\/gxt['"]/g) ?? [];
      expect(mainImports.join('\n')).not.toContain('$_mount');
      expect(code).not.toContain('ember-mount');
    }
  });

  test('one import for a module with several templates that use it', () => {
    const code = compileGjs(
      `const A = <template>{{mount "a"}}</template>;
const B = <template>{{mount "b"}}</template>;
export { A, B };`,
    );
    expect(code.split(HOST_IMPORT)).toHaveLength(2);
    expect(code.match(/\$_mount\(\[/g)).toHaveLength(2);
  });

  test('a module that does not use the keyword does not import it', () => {
    for (const tpl of [
      `export default <template><h1>{{@title}}</h1>{{outlet}}</template>;`,
      `export default <template>{{#let @x as |mount|}}{{mount}}{{/let}}</template>;`,
      `const mount = (name) => name;
export default <template>{{mount "blog"}}</template>;`,
    ]) {
      const code = compileGjs(tpl);
      expect(code, tpl).not.toContain(HOST);
      expect(code).not.toContain('$_mount');
    }
  });

  test('a precompileTemplate call that uses the keyword imports it too', () => {
    const source = `import { precompileTemplate } from '@ember/template-compilation';
export const Loose = precompileTemplate('{{mount "blog"}}');
export const Strict = precompileTemplate('{{mount @name model=@model}}', { strictMode: true });
`;
    const code = (
      transform(source, '/app/t.js', 'production', false, nativeFlags, source, {
        precompileOnly: true,
        mountRuntime: { import: HOST },
      }) as TransformResult
    ).code;
    expect(code.split(HOST_IMPORT)).toHaveLength(2);
    expect(code.match(/\$_mount\(\[/g)).toHaveLength(2);
    const plain = (
      transform(
        `import { precompileTemplate } from '@ember/template-compilation';
export const T = precompileTemplate('<p>{{this.title}}</p>');
`,
        '/app/t.js',
        'production',
        false,
        nativeFlags,
        undefined,
        { precompileOnly: true, mountRuntime: { import: HOST } },
      ) as TransformResult
    ).code;
    expect(plain).not.toContain(HOST);
    expect(plain).not.toContain('$_mount');
  });

  test('without a mount module the keyword is a compile error that names the option', () => {
    expect(() => compileGjs(`export default <template>{{mount "blog"}}</template>;`, nativeFlags, {})).toThrow(
      /`\{\{mount\}\}` in app\.gjs: .*mountRuntime: \{ import: '<module>' \}/,
    );
    // a module that does not use it compiles without the option
    expect(compileGjs(`export default <template>{{@title}}</template>;`, nativeFlags, {})).not.toContain(
      '$_mount',
    );
  });

  test('$_mount is not in the main-entry import registry nor among the names a runtime host binds from gxt', () => {
    expect(MOUNT_SYMBOL).toBe('$_mount');
    expect(Object.values(SYMBOLS)).not.toContain('$_mount');
    expect(templateScopeNames(nativeFlags)).not.toContain('$_mount');
  });

  test('without EMBER_NATIVE: the <ember-mount> element, no import, the option is not read', () => {
    const tpl = `export default <template><div>{{mount "blog" model=@model}}</div></template>;`;
    const withOption = compileGjs(tpl, compatFlags, { mountRuntime: { import: HOST } });
    expect(withOption).toContain('ember-mount');
    expect(withOption).not.toContain(HOST);
    expect(withOption).not.toContain('$_mount');
    expect(compileGjs(tpl, compatFlags, {})).toBe(withOption);
  });
});

describe('runtime {{mount}}: the host binds $_mount itself', () => {
  test('hostNames lists $_mount for a template that uses the keyword, and only then', () => {
    const used = compileTemplateSource('{{mount "blog" model=this.post}}', { flags: nativeFlags });
    expect(used.errors).toHaveLength(0);
    expect(used.hostNames).toEqual(['$_mount']);
    expect(used.scopeNames).not.toContain('$_mount');
    expect(used.source).toMatch(/\$_mount\(\["blog"\], \{\s*model: /);

    const unused = compileTemplateSource('<p>{{this.title}}</p>{{outlet}}', { flags: nativeFlags });
    expect(unused.hostNames).toEqual([]);
    expect(unused.source).not.toContain('$_mount');

    const compat = compileTemplateSource('{{mount "blog"}}', { flags: compatFlags });
    expect(compat.hostNames).toEqual([]);
    expect(compat.source).toContain('ember-mount');
  });

  test('the runtime source is the AOT function, with $_mount a free name the host passes in', () => {
    const template = '<div>{{mount this.name model=this.post}}</div>';
    const runtime = compileTemplateSource(template, { flags: nativeFlags, templateName: 'Tpl' });
    const aot = compileGjs(`export const Tpl = <template>${template}</template>;\n`);
    const start = aot.indexOf('$_tpl(function Tpl() {');
    expect(start).toBeGreaterThan(-1);
    expect(aot.slice(start)).toContain(runtime.source);

    // `source` is an expression whose only free names are those two lists
    const names = [...runtime.scopeNames, ...runtime.hostNames];
    // eslint-disable-next-line no-new-func
    expect(() => new Function(...names, `"use strict"; return ${runtime.source};`)).not.toThrow();
  });
});
