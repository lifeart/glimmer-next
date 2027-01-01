import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult } from './test';
import { compile } from './compiler/index';
import { defaultFlags } from './flags';
import { FOREIGN_DOM_IMPORT } from './symbols';

/**
 * Foreign content: a template with an element of the SVG or MathML namespace,
 * or with an element that exists in SVG or MathML only, which is the child of
 * an SVG or MathML element outside the template. The compiler reports it
 * (`CompileResult.usedForeignDom`).
 *
 * AOT under EMBER_NATIVE: a module with such a template imports
 * '@lifeart/gxt/foreign-dom' for its side effect, which registers the SVG and
 * MathML dom api for an element outside a template; no other module does, so
 * that api is in no build whose templates have no foreign content. Outside
 * EMBER_NATIVE the runtime reads it directly and nothing is imported.
 */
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
const standaloneFlags = { ...defaultFlags(), ASYNC_COMPILE_TRANSFORMS: false };

function compileGjs(gjs: string, flags: typeof standaloneFlags = nativeFlags): string {
  const pre = preprocessor.process(gjs, { filename: 'app.gjs' }).code;
  return (transform(pre, 'app.gjs', 'production', false, flags, gjs, {}) as TransformResult).code;
}

// The modules `code` imports for their side effect, in order.
function sideEffectImports(code: string): string[] {
  return Array.from(code.matchAll(/^import "([^"]+)";$/gm), (match) => match[1]!);
}

function foreign(template: string, flags: typeof standaloneFlags = nativeFlags): boolean {
  const result = compile(template, { flags: flags as never, strictMode: true });
  expect(result.errors, template).toHaveLength(0);
  return result.usedForeignDom;
}

describe('CompileResult.usedForeignDom', () => {
  test('an <svg> or a <math> and what they contain', () => {
    expect(foreign('<svg></svg>')).toBe(true);
    expect(foreign('<p><svg><a></a></svg></p>')).toBe(true);
    expect(foreign('<math></math>')).toBe(true);
    expect(foreign('{{#if @show}}<div><math><mi>x</mi></math></div>{{/if}}')).toBe(true);
  });

  test('an element that exists in SVG only, outside an <svg>', () => {
    for (const tag of ['circle', 'g', 'path', 'foreignObject', 'desc', 'linearGradient', 'use']) {
      expect(foreign(`<${tag}></${tag}>`), tag).toBe(true);
    }
    expect(foreign('{{#each @points as |point|}}<circle r={{point}} />{{/each}}')).toBe(true);
    expect(foreign('<foreignObject><div></div></foreignObject>')).toBe(true);
  });

  test('an element that exists in MathML only, outside a <math>', () => {
    for (const tag of ['mrow', 'mi', 'mfrac', 'semantics', 'annotation-xml']) {
      expect(foreign(`<${tag}></${tag}>`), tag).toBe(true);
    }
  });

  test('HTML elements are none, also those SVG has too', () => {
    expect(foreign('<div><p>{{@title}}</p><img src={{@src}} /></div>')).toBe(false);
    for (const tag of ['a', 'title', 'script', 'style', 'font']) {
      expect(foreign(`<${tag}></${tag}>`), tag).toBe(false);
    }
    expect(foreign('<my-element></my-element>')).toBe(false);
    expect(foreign('{{#in-element @destination}}<a></a>{{/in-element}}')).toBe(false);
  });

  test('a component or a binding with the name of an SVG element is none', () => {
    expect(
      foreign('{{#let @tag @component as |g Circle|}}<g /><Circle />{{/let}}<@path />'),
    ).toBe(false);
  });

  test('it does not depend on the flags', () => {
    expect(foreign('<svg></svg>', standaloneFlags)).toBe(true);
    expect(foreign('<circle />', standaloneFlags)).toBe(true);
    expect(foreign('<div></div>', standaloneFlags)).toBe(false);
  });
});

describe('AOT import of the foreign dom api', () => {
  test('a module with foreign content imports it under EMBER_NATIVE', () => {
    for (const tpl of [
      `export default <template><svg><circle /></svg></template>;`,
      `export default <template><p><math><mi>x</mi></math></p></template>;`,
      `export default <template><circle r={{@r}} /></template>;`,
      `export default <template>{{#in-element @svg}}<g></g>{{/in-element}}</template>;`,
    ]) {
      expect(sideEffectImports(compileGjs(tpl)), tpl).toEqual([FOREIGN_DOM_IMPORT]);
    }
  });

  test('one import for a module with several such templates', () => {
    const code = compileGjs(
      `const A = <template><svg></svg></template>;
const B = <template><path /></template>;
const C = <template><p></p></template>;
export { A, B, C };`,
    );
    expect(sideEffectImports(code)).toEqual([FOREIGN_DOM_IMPORT]);
  });

  test('a module with no foreign content imports none', () => {
    for (const tpl of [
      `export default <template><h1>{{@title}}</h1>{{outlet}}</template>;`,
      `export default <template><a href={{@href}}>{{yield}}</a><title>{{@title}}</title></template>;`,
      `export default <template>{{#in-element @destination}}<a></a>{{/in-element}}</template>;`,
      `const Circle = <template><i></i></template>;
export default <template><Circle /></template>;`,
    ]) {
      const code = compileGjs(tpl);
      expect(sideEffectImports(code), tpl).toEqual([]);
      expect(code, tpl).not.toContain(FOREIGN_DOM_IMPORT);
    }
  });

  test('outside EMBER_NATIVE nothing is imported', () => {
    const code = compileGjs(
      `export default <template><svg><circle /></svg><path /></template>;`,
      standaloneFlags,
    );
    expect(sideEffectImports(code)).toEqual([]);
    expect(code).not.toContain(FOREIGN_DOM_IMPORT);
  });
});
