import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult, type TransformOptions } from './test';
import { compile } from './compiler/index';
import { compileTemplateSource } from './runtime-compiler';
import { defaultFlags } from './flags';

/**
 * Host features: what a template needs when it renders that the gxt runtime
 * asks its host for through a host hook — resolution by name (a loose
 * template), the entries of an `{{#each-in}}` source, the `{{debugger}}`
 * statement. The compiler reports them (`CompileResult.usedHostFeatures`).
 *
 * AOT: a host that implements a feature in a module of its own names the
 * module (`byNameRuntime`, `eachInRuntime`, `debuggerRuntime`); a module whose
 * templates use the feature imports it for its side effect, and no other
 * module does, so the host's implementation is in no build that never uses
 * the feature. Without the option nothing is imported.
 */
const BY_NAME = '@host/by-name';
const EACH_IN = '@host/each-in';
const DEBUGGER = '@host/debugger';
const ALL: TransformOptions = {
  byNameRuntime: { import: BY_NAME },
  eachInRuntime: { import: EACH_IN },
  debuggerRuntime: { import: DEBUGGER },
};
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

function compileGjs(gjs: string, options: TransformOptions = ALL): string {
  const pre = preprocessor.process(gjs, { filename: 'app.gjs' }).code;
  return (
    transform(pre, 'app.gjs', 'production', false, nativeFlags, gjs, options) as TransformResult
  ).code;
}

function compilePrecompile(source: string, options: TransformOptions = ALL): string {
  return (
    transform(source, '/app/t.js', 'production', false, nativeFlags, source, {
      precompileOnly: true,
      ...options,
    }) as TransformResult
  ).code;
}

// The modules `code` imports for their side effect, in order.
function sideEffectImports(code: string): string[] {
  return Array.from(code.matchAll(/^import "([^"]+)";$/gm), (match) => match[1]!);
}

function features(template: string, strictMode: boolean): readonly string[] {
  const result = compile(template, { flags: nativeFlags as never, strictMode });
  expect(result.errors).toHaveLength(0);
  return result.usedHostFeatures;
}

describe('CompileResult.usedHostFeatures', () => {
  test('a strict template that uses none has none', () => {
    expect(features('<h1>{{@title}}</h1>{{#each @items as |item|}}{{item}}{{/each}}', true)).toEqual(
      [],
    );
  });

  test('{{#each-in}} is `eachIn`', () => {
    expect(features('{{#each-in @map as |key value|}}{{key}}={{value}}{{/each-in}}', true)).toEqual([
      'eachIn',
    ]);
  });

  test('{{debugger}} is `debugger`', () => {
    expect(features('<p>{{debugger}}</p>', true)).toEqual(['debugger']);
  });

  test('a loose template is `byName`, with or without a free name', () => {
    expect(features('<FooBar />', false)).toEqual(['byName']);
    expect(features('{{component this.name}}', false)).toEqual(['byName']);
    expect(features('<p>{{this.title}}</p>', false)).toEqual(['byName']);
  });

  test('all three, in a fixed order', () => {
    expect(
      features('{{debugger}}{{#each-in this.map as |key|}}{{foo-bar key}}{{/each-in}}', false),
    ).toEqual(['byName', 'eachIn', 'debugger']);
  });

  test('without EMBER_LOOSE_COMPONENTS a `strictMode: false` template is not `byName`', () => {
    const result = compile('<p>{{this.title}}</p>', {
      flags: { ...nativeFlags, EMBER_LOOSE_COMPONENTS: false } as never,
      strictMode: false,
    });
    expect(result.usedHostFeatures).toEqual([]);
  });
});

describe('AOT host feature imports', () => {
  test('a module imports the host module of each feature its templates use', () => {
    expect(
      sideEffectImports(
        compileGjs(
          `export default <template>{{#each-in @map as |key value|}}{{key}}={{value}}{{/each-in}}</template>;`,
        ),
      ),
    ).toEqual([EACH_IN]);
    expect(
      sideEffectImports(compileGjs(`export default <template><p>{{debugger}}</p></template>;`)),
    ).toEqual([DEBUGGER]);
    expect(
      sideEffectImports(
        compileGjs(
          `export default <template>{{debugger}}{{#each-in @map as |key|}}{{key}}{{/each-in}}</template>;`,
        ),
      ),
    ).toEqual([EACH_IN, DEBUGGER]);
  });

  test('one import for a module with several templates that use a feature', () => {
    const code = compileGjs(
      `const A = <template>{{#each-in @a as |key|}}{{key}}{{/each-in}}</template>;
const B = <template>{{#each-in @b as |key|}}{{key}}{{/each-in}}</template>;
export { A, B };`,
    );
    expect(sideEffectImports(code)).toEqual([EACH_IN]);
  });

  test('a strict module that uses none imports none', () => {
    for (const tpl of [
      `export default <template><h1>{{@title}}</h1>{{outlet}}</template>;`,
      `export default <template>{{#each @items as |item|}}<i>{{item}}</i>{{/each}}</template>;`,
      `const debug = (value) => value;
export default <template>{{debug @x}}</template>;`,
    ]) {
      const code = compileGjs(tpl);
      expect(sideEffectImports(code), tpl).toEqual([]);
      expect(code).not.toContain('@host/');
    }
  });

  test('a loose precompileTemplate call imports the by-name module, a strict one does not', () => {
    const loose = compilePrecompile(`import { precompileTemplate } from '@ember/template-compilation';
export const Loose = precompileTemplate('<FooBar />{{foo-bar this.x}}');
`);
    expect(sideEffectImports(loose)).toEqual([BY_NAME]);

    const strict = compilePrecompile(`import { precompileTemplate } from '@ember/template-compilation';
export const Strict = precompileTemplate('<p>{{@title}}</p>', { strictMode: true });
`);
    expect(sideEffectImports(strict)).toEqual([]);

    const both = compilePrecompile(`import { precompileTemplate } from '@ember/template-compilation';
export const Strict = precompileTemplate('<p>{{@title}}</p>', { strictMode: true });
export const Loose = precompileTemplate('{{#each-in this.map as |key|}}{{key}}{{/each-in}}');
`);
    expect(sideEffectImports(both)).toEqual([BY_NAME, EACH_IN]);
  });

  test('a feature the host names no module for imports nothing', () => {
    const gjs = `export default <template>{{debugger}}{{#each-in @map as |key|}}{{key}}{{/each-in}}</template>;`;
    expect(sideEffectImports(compileGjs(gjs, {}))).toEqual([]);
    expect(sideEffectImports(compileGjs(gjs, { eachInRuntime: { import: EACH_IN } }))).toEqual([
      EACH_IN,
    ]);
    expect(
      sideEffectImports(
        compilePrecompile(
          `import { precompileTemplate } from '@ember/template-compilation';
export const Loose = precompileTemplate('<FooBar />');
`,
          {},
        ),
      ),
    ).toEqual([]);
  });

  test('the template still calls the gxt runtime: the module only adds the host implementation', () => {
    const code = compileGjs(
      `export default <template>{{#each-in @map as |key|}}{{key}}{{/each-in}}</template>;`,
    );
    expect(code).toContain('$__eachIn(');
    const mainImports =
      code.match(/import\s*\{[^}]*\}\s*from\s*['"]@lifeart\/gxt['"]/g)?.join('\n') ?? '';
    expect(mainImports).toContain('$__eachIn');
  });
});

describe('runtime: TemplateSource.hostFeatures', () => {
  test('names the features of the template', () => {
    expect(
      compileTemplateSource('{{#each-in this.map as |key|}}{{key}}{{/each-in}}', {
        flags: nativeFlags,
        strictMode: true,
      }).hostFeatures,
    ).toEqual(['eachIn']);
    expect(
      compileTemplateSource('<FooBar />{{debugger}}', { flags: nativeFlags, strictMode: false })
        .hostFeatures,
    ).toEqual(['byName', 'debugger']);
    expect(
      compileTemplateSource('<p>{{@title}}</p>', { flags: nativeFlags, strictMode: true })
        .hostFeatures,
    ).toEqual([]);
  });
});
